/**
 * Admin Pro Live Broadcast Studio (Mode A Dual-Bus Mixer + Stereo Master)
 * - 2-channel interface split (Ch1 Vocals / Ch2 Instruments); raw stems recorded pre-FX to the SSD
 * - The broadcast MP3 is also saved to the SSD as the live stream copy; nothing raw is uploaded
 * - Independent channel HPF, 3-band EQ, Vocal Compressor & PFL Solo
 * - 5-band Master EQ + Mandir Hall Reverb + Brickwall Safety Limiter
 * - Real-time Earphone Monitor with output device selection (setSinkId)
 * - Dedicated AudioWorklet -> Web Worker Stereo MP3 Encoder (up to 320 kbps)
 */
(function (window, document) {
  "use strict";

  // The page's start-up data: a JSON data block (redesign R5), or window.__LIVE_STUDIO_BOOT__ where a test sets it.
  const boot = (function readBoot() {
    if (window.__LIVE_STUDIO_BOOT__) return window.__LIVE_STUDIO_BOOT__;
    try {
      const el = document.getElementById("lsStudioBoot");
      return el ? JSON.parse(el.textContent || "{}") : {};
    } catch (_) {
      return {};
    }
  })();
  const Graph = window.LiveStudioGraph;
  const BridgeProto = window.LiveStudioBridgeProtocol;
  const Meters = window.LiveStudioMeters;
  const UiKit = window.LiveStudioUiKit;
  // Observable studio state for the UI layer (live-stream-store.js) + one teardown for page timers.
  const studioStore = window.LiveStudioStore.createStore({
    broadcast: { status: "idle" },
    recording: { state: "idle", active: false },
    engine: { running: false },
    config: null
  });
  const pageLifecycle = window.LiveStudioStore.createLifecycle(window);
  const csrfToken =
    (document.querySelector('meta[name="csrf-token"]') &&
      document.querySelector('meta[name="csrf-token"]').getAttribute("content")) ||
    window.csrfToken ||
    "";

  let presets = Array.isArray(boot.presets) ? boot.presets.slice() : [];
  let streamState = boot.streamState || { isLive: false, listenerCount: 0 };
  let bhajansList = Array.isArray(boot.bhajans) ? boot.bhajans.slice() : [];
  let bhajansListDate = boot.sessionDate || "";
  let unexportedRecordingGuard = false;
  // The final mix's upload in progress: its Cancel (audit P7.12).
  let r2UploadAbort = null;
  let refreshGuardOpen = false;
  let bypassUnloadOnce = false;
  let pendingGuardAction = null;
  let historyGuardArmed = false;
  let frozenInertElements = [];

  // A stem in the bridge's recordings folder is a lazy file (live-stream-bridge-storage.js): it is copied
  // into a real Blob only when a download is asked for.
  async function realBlob(blob) {
    return blob && blob.lazy && typeof blob.toBlob === "function" ? blob.toBlob() : blob;
  }

  function triggerStemDownloads(items) {
    if (!Array.isArray(items) || items.length === 0) return false;
    const valid = items.filter((item) => item && item.blob);
    if (valid.length === 0) return false;
    valid.forEach((item, idx) => {
      setTimeout(async () => {
        try {
          const url = URL.createObjectURL(await realBlob(item.blob));
          const a = document.createElement("a");
          a.href = url;
          a.download = item.filename || `bhajan-stem-${idx + 1}`;
          a.style.display = "none";
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 15000);
        } catch (_) { }
      }, idx * 180);
    });
    return true;
  }

  const defaultConfig =
    (presets[0] && JSON.parse(JSON.stringify(presets[0].config))) || {
      mode: "split",
      swapChannels: false,
      inst: { gain: 100, mute: false, hpf: 45, low: 0, mid: 0, high: 0 },
      vocal: { gain: 100, mute: false, hpf: 85, low: 0, mid: 0, high: 0, comp: true },
      reverb: { wet: 14, decay: 1.4 },
      master: {
        b80: 0,
        b250: 0,
        b1k: 0,
        b3k5: 0,
        b10k: 0,
        limiter: true,
        gain: 100,
        bypass: false
      }
    };

  // Versioned + validated console settings (shared with the server, see live-stream-schema.js).
  function normalizeStudioConfig(raw) {
    return window.LiveStreamSchema.normalizeStudioConfig(raw);
  }

  let activeConfig = normalizeStudioConfig(defaultConfig);
  let soloChannel = null; // null | "inst" | "vocal"
  let broadcastMuted = false;
  let monitorEnabled = false;
  let monitorVolume = 0.8;
  let soundcheckSession = null;
  let activeHardwareCaptureFormat = null;
  let asioSocket = null;
  let bridgeInputOffThread = false;
  let bridgeMonitorSocket = null;
  // Reconnecting to the laptop's audio bridge (audit P3.5): each socket comes back by itself with growing
  // waits, and a banner says so meanwhile. "capture" keeps what a new live-input socket needs: the input
  // node its audio goes into, and the handlers.
  const bridgeReconnect = {
    capture: { timer: null, attempt: 0, node: null, channels: 2, onmessage: null, onclose: null },
    monitor: { timer: null, attempt: 0 },
    storage: { timer: null, attempt: 0 }
  };
  let lastBridgeInfoMeta = null;
  const reconnectDelayMs = (attempt, maxMs) => Math.min(maxMs, 1000 * Math.pow(2, Math.max(0, attempt)));
  // The laptop's recordings folder through the bridge's storage channel (live-stream-bridge-storage.js).
  let bridgeStorage = null;
  let bridgeStorageConnecting = false;
  let onBridgeStorageChanged = () => { };
  let asioXruns = 0;
  // Bridge ingest health from the bp-asio-ingest worklet (fill, measured clock drift, stalls).
  let ingestTelemetry = null;
  let warnedBridgeVersionKey = "";
  let activeBridgeDevices = [];
  let activeChannelCatalog = [];
  let activeDetectedChannelCount = 0;
  let activeDetectedDeviceName = "";
  let activeDetectedDriverName = "";
  let ch2AutoMutedBySingleCh = false;
  let preferredBridgeDeviceId = "";
  let bridgeStandbyMode = true;
  let lastSentBridgeRouting = "";
  let lastPassiveBridgeProbeAt = 0;
  let lastPinDomRenderAt = 0;
  // The chips of the detected-pins bar, built when the inputs change and patched in place after that.
  let pinChipParts = [];
  let inputLearnState = null; // { targetBus: "vocal"|"inst", startedAt: number, streakPin: -1, streakCount: 0, timer: number, callback?: Function }
  const pinNoiseFloorsDb = [];
  const rawMcSubscribers = new Set();
  const livePinLevels = {
    channels: 0,
    peaksDb: [],
    rmsDb: [],
    noiseFloorsDb: [],
    snrDb: [],
    activePins: [],
    corr01: 0,
    duplicatedMono: false,
    standby: true,
    updatedAt: 0
  };
  const pinFloatScratch = new Float32Array(256);
  const pinCh0Scratch = new Float32Array(256);

  let customReverbIrBuffer = null;
  let customReverbIrName = "";
  const activeChSubTabs = { vocal: "eq", inst: "eq" };
  let vocalDspMeters = { gateGainDb: 0, deesserGrDb: 0, compGrDb: 0, limiterGrDb: 0 };
  let instDspMeters = { gateGainDb: 0, deesserGrDb: 0, compGrDb: 0, limiterGrDb: 0 };
  let masterDspMeters = { limiterGrDb: 0 };
  let levelerMeters = { lufs: null, gainDb: 0 };
  // Peaks / true peak / short-term LUFS from the capture worklet (maths in live-stream-meters.js).
  const masterMeter = window.LiveStudioMeters.createMasterMeter();
  const masterTelem = masterMeter.state;

  // Web Audio & Worker instances
  let activeSourceMode = "device"; // "device" | "file"
  let testFileObj = null;
  let testFileUrl = null;
  let testFileAudioEl = null;
  let mediaStream = null;
  let audioCtx = null;
  let workletNode = null;
  let isLive = Boolean(streamState.isLive);
  // The broadcast controller's own status (live, reconnecting ...): the header says which (audit P3.3).
  let broadcastStatus = isLive ? "live" : "idle";
  let meterRaf = null;
  let backupDownloadUrl = null;
  let eventSource = null;

  // Milestone 1: Multitrack SSD Recording, Auto-Timestamps & Cloudflare R2 Publish
  let capturedTimestamps = [];
  let lastRecordedResult = null;
  let customPublishFile = null;
  let publishDurationSec = 0;
  let customPublishMeta = {}; // from the DAW render: quality gate, checksum, whether the file is in the session folder
  let recStatsTimer = null;
  // Stop Recording is running: the bridge reporting "idle" meanwhile is that stop, not one by itself.
  let stoppingRecording = false;
  // The start in progress ({ key, label }): one at a time, so a second click no longer started a second engine,
  // take or broadcast beside the first (audit P7.2).
  let startingAction = null;
  // Each of these restarts the audio engine (Restart / Switch Input, the driver, the input, the sample rate, the
  // buffer, the test file): 0.5 to 4 s of silence in the stream and the stems, and 44.1 kHz into the 48 kHz
  // encoder played about 9% fast. Locked while on air or recording (audit P7.1).
  const ENGINE_RESTART_CONTROL_IDS = [
    "lsSoundcheckBtn", "lsCaptureBackendSelect", "lsAudioInputSelect", "lsHwSampleRateSelect", "lsHwBufferSelect",
    "lsUseTestFileBtn"
  ];
  // How long the page waits for a bridge to answer. With no bridge the connection fails at once (about 10 ms);
  // a bridge busy listing its devices took longer than the 650 ms it had, and was missed at load (audit P7.2b).
  const BRIDGE_PROBE_TIMEOUT_MS = 2500;
  let bridgeAutoStopSeen = false;
  let lastSpaceCheckAt = 0;
  // Set by the recording controls below (the telemetry handler is outside their scope).
  let requestRecordingStop = null;
  // Declared inside wireStudioEvents but needed by top-level code: ending a broadcast stops the
  // recording, and loading settings refreshes the knobs. Calling them by name from there threw.
  let stopRecordingWorkflowImpl = null;
  let syncRotaryVisualsImpl = null;

  // DSP Nodes
  let nodes = null;
  let monitorAudioEl = null;

  function $(id) {
    return document.getElementById(id);
  }

  // Writes only when the value shown changes: in a quiet hall most meter frames change nothing (audit P7.4).
  const lastWritten = new WeakMap();
  function writeIfChanged(el, key, value, apply) {
    if (!el) return;
    let seen = lastWritten.get(el);
    if (!seen) {
      seen = {};
      lastWritten.set(el, seen);
    }
    if (seen[key] === value) return;
    seen[key] = value;
    apply(el, value);
  }
  function setText(el, text) {
    writeIfChanged(el, "#text", text, (e, v) => {
      e.textContent = v;
    });
  }
  function setStyle(el, prop, value) {
    writeIfChanged(el, prop, value, (e, v) => {
      e.style[prop] = v;
    });
  }

  let activeProcTab = "vocal";

  function colorWithAlpha(col, alpha) {
    return UiKit.colorWithAlpha(col, alpha);
  }

  // Read from the CSS once per theme: reading it every frame forced a style recalculation of the whole studio
  // right after the meters were written (audit P7.4).
  let studioPaletteCache = null;
  let studioPaletteKey = "";
  function getStudioPalette() {
    const html = document.documentElement;
    const body = document.body;
    const key = `${html.getAttribute("data-theme") || ""}|${html.className}|${body ? `${body.getAttribute("data-theme") || ""}|${body.className}` : ""}`;
    if (studioPaletteCache && key === studioPaletteKey) return studioPaletteCache;
    studioPaletteKey = key;
    studioPaletteCache = readStudioPaletteNow();
    return studioPaletteCache;
  }

  function readStudioPaletteNow() {
    return UiKit.readStudioPalette({
      panel: ["--studio-panel", "#10142a"],
      border: ["--studio-border", "rgba(145, 130, 224, 0.24)"],
      canvasBg: ["--studio-canvas-bg", "#070a18"],
      grid: ["--studio-grid", "rgba(186, 200, 255, 0.08)"],
      gridZero: ["--studio-grid-zero", "rgba(251, 191, 36, 0.25)"],
      text: ["--studio-text", "#f3f5f8"],
      textSecondary: ["--studio-text-secondary", "#b6c2da"],
      textMuted: ["--studio-text-muted", "#7885a6"],
      accent: ["--studio-accent", "#a855f7"],
      accentSecondary: ["--studio-accent-secondary", "#38bdf8"],
      cyan: ["--studio-cyan", "#38bdf8"],
      gold: ["--studio-gold", "#fbbf24"],
      instWave: ["--studio-inst-wave", "#a78bfa"],
      warn: ["--studio-warn", "#f59e0b"],
      danger: ["--studio-danger", "#f05252"],
      success: ["--studio-success", "#22c55e"]
    });
  }

  // Canvas sizes come from a ResizeObserver: reading clientWidth after the meters were written forced a layout
  // every frame (audit P7.4).
  const canvasSizes = new WeakMap();
  const canvasSizeObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver((entries) => {
      entries.forEach((e) => canvasSizes.set(e.target, { w: e.contentRect.width, h: e.contentRect.height }));
    })
    : null;
  function prepareHiDpiCanvas(canvas, fallbackW, fallbackH) {
    if (!canvasSizeObserver) return UiKit.prepareHiDpiCanvas(canvas, fallbackW, fallbackH);
    let size = canvasSizes.get(canvas);
    if (!size) {
      size = { w: canvas.clientWidth, h: canvas.clientHeight };
      canvasSizes.set(canvas, size);
      canvasSizeObserver.observe(canvas);
    }
    return UiKit.prepareHiDpiCanvas(canvas, fallbackW, fallbackH, size);
  }

  function apiHeaders(extra) {
    return Object.assign(
      {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken
      },
      extra || {}
    );
  }

  function showStudioMessage(text, isError) {
    const box = $("lsStudioNotice");
    if (!box) return;
    // An error the new message replaces stays listed under it until dismissed: the next message (often a
    // success a moment later) wiped it from the one notice line (audit P7.5).
    if (box.dataset.kind === "error" && box.textContent && box.textContent !== text) keepStudioError(box.textContent);
    if (!text) {
      box.style.display = "none";
      box.textContent = "";
      box.dataset.kind = "";
      box.removeAttribute("role");
      return;
    }
    box.style.display = "block";
    box.textContent = text;
    box.dataset.kind = isError ? "error" : "info";
    if (isError) box.setAttribute("role", "alert");
    else box.removeAttribute("role");
    box.style.borderColor = isError ? "var(--studio-danger)" : "var(--studio-accent-border)";
    box.style.color = isError ? "var(--studio-danger)" : "var(--studio-text)";
  }

  // The last three errors a newer message replaced, each with its time and a dismiss button.
  function keepStudioError(text) {
    const box = $("lsStudioNotice");
    if (!box || !box.parentElement) return;
    let list = $("lsStudioErrorList");
    if (!list) {
      list = document.createElement("div");
      list.id = "lsStudioErrorList";
      list.className = "ls-studio-error-list";
      box.insertAdjacentElement("afterend", list);
    }
    const item = document.createElement("div");
    item.className = "ls-studio-error-item";
    item.setAttribute("role", "alert");
    const when = document.createElement("span");
    when.className = "ls-studio-error-time";
    when.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const msg = document.createElement("span");
    msg.className = "ls-studio-error-text";
    msg.textContent = text;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "ls-btn-mini ls-studio-error-dismiss";
    close.setAttribute("aria-label", "Dismiss this error");
    close.textContent = "×";
    close.onclick = () => item.remove();
    item.appendChild(when);
    item.appendChild(msg);
    item.appendChild(close);
    list.insertBefore(item, list.firstChild);
    while (list.children.length > 3) list.lastChild.remove();
  }

  // The capture worklets send audio to the page only while it is used: the mix while a broadcast starts or runs
  // (for the encoder), the dry inputs while a recording runs or is saved. Otherwise about 40 messages a second,
  // each with new buffers made on the audio thread, were thrown away (audit P7.6). The worklets start on.
  let workletCapture = { pcm: null, dry: null };
  function syncWorkletCapture() {
    if (!nodes) return;
    const pcmOn = broadcastStatus === "starting" || broadcastStatus === "live" || broadcastStatus === "reconnecting";
    const dryOn = isRecordingNow() || stoppingRecording;
    if (workletNode && workletCapture.pcm !== pcmOn) {
      try {
        workletNode.port.postMessage({ type: "capture", on: pcmOn });
        workletCapture.pcm = pcmOn;
      } catch { }
    }
    if (nodes.dryWorkletNode && workletCapture.dry !== dryOn) {
      try {
        nodes.dryWorkletNode.port.postMessage({ type: "capture", on: dryOn });
        workletCapture.dry = dryOn;
      } catch { }
    }
  }

  // Opens a recording in the DAW; the button that asked waits (disabled) until it is open, and a failure is said
  // instead of lost (audit P7.2).
  async function openRecordingInDaw(recResult, btn) {
    const daw = window.LiveStudioDaw;
    if (!daw || typeof daw.openFromRecording !== "function") return false;
    if (btn) btn.disabled = true;
    try {
      return await daw.openFromRecording(recResult);
    } catch (err) {
      showStudioMessage("Could not open the recording in the DAW: " + (err && err.message ? err.message : err), true);
      return false;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function buildImpulseResponse(ctx, seconds) {
    return Graph.buildReverbImpulse(ctx, activeConfig.reverb || {}, seconds, customReverbIrBuffer);
  }

  function cleanHardwareDeviceLabel(rawLabel) {
    let txt = String(rawLabel || "").trim();
    if (!txt) return "Audio Input";
    // Strip Chromium USB VID:PID suffix e.g. "(08bb:2902)" before extracting interface name
    txt = txt.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)/ig, "").trim();
    const m = txt.match(/\(([^()]+)\)?\s*$/);
    if (m && m[1]) {
      const inner = m[1].replace(/^\d+\s*-\s*/, "").trim();
      if (inner && !/^\d+$/.test(inner)) return inner;
    }
    return txt.replace(/^\d+\s*-\s*/, "").trim();
  }

  function buildDetectedChannelCatalog(cleanName, detectedChannelCount, pinNames) {
    const total = Math.max(0, Math.floor(Number(detectedChannelCount) || 0));
    if (total <= 0) return [];
    const safeName = cleanHardwareDeviceLabel(cleanName || "Audio Input");
    const pins = Array.isArray(pinNames) ? pinNames : [];
    const catalog = [];
    for (let ch = 0; ch < total; ch++) {
      const code = `${String(ch + 1).padStart(2, "0")}M`;
      const rawPin = pins[ch] ? String(pins[ch]).trim() : "";
      const usablePin = rawPin && !/not connected/i.test(rawPin)
        ? (/\b\d+\s*$/.test(rawPin) ? rawPin : `${rawPin} ${ch + 1}`)
        : `${safeName} ${ch + 1}`;
      catalog.push({ id: String(ch), index: ch, code, label: `[${code}] ${usablePin}`, group: "Mono" });
    }
    const pairs = Math.floor(total / 2);
    for (let p = 0; p < pairs; p++) {
      const c1 = p * 2;
      const c2 = c1 + 1;
      const code = `${String(p + 1).padStart(2, "0")}S`;
      const id = p === 0 ? "stereo" : `stereo:${c1}:${c2}`;
      catalog.push({ id, indices: [c1, c2], code, label: `[${code}] ${safeName} ${c1 + 1}/${c2 + 1}`, group: "Stereo" });
    }
    return catalog;
  }

  function getActiveChannelCatalog() {
    return Array.isArray(activeChannelCatalog) ? activeChannelCatalog : [];
  }

  function emitHardwareCatalogChanged() {
    try {
      window.dispatchEvent(
        new CustomEvent("ls-hardware-catalog-changed", {
          detail: {
            catalog: getActiveChannelCatalog(),
            channelCount: activeDetectedChannelCount,
            deviceName: activeDetectedDeviceName,
            driverName: activeDetectedDriverName
          }
        })
      );
    } catch (_) { }
  }

  function reconcileRoutingWithCatalog(catalog) {
    const list = Array.isArray(catalog) ? catalog : [];
    const monos = list.filter((c) => c.group === "Mono");
    const validIds = new Set(list.map((c) => String(c.id)));
    validIds.add("none");
    if (list.length === 0) return;

    if (!validIds.has(String(activeConfig.ch1InputSource))) {
      activeConfig.ch1InputSource = monos[0] ? String(monos[0].id) : "none";
    }
    if (monos.length === 1) {
      if (String(activeConfig.ch1InputSource) === "1" || String(activeConfig.ch1InputSource).startsWith("stereo")) {
        activeConfig.ch1InputSource = String(monos[0].id);
      }
      if (String(activeConfig.ch2InputSource) !== "0" && String(activeConfig.ch2InputSource) !== "none") {
        activeConfig.ch2InputSource = "none";
        ch2AutoMutedBySingleCh = true;
      }
    } else if (monos.length >= 2) {
      if (ch2AutoMutedBySingleCh && String(activeConfig.ch2InputSource) === "none") {
        activeConfig.ch2InputSource = String(monos[1].id);
        ch2AutoMutedBySingleCh = false;
      } else if (!validIds.has(String(activeConfig.ch2InputSource))) {
        activeConfig.ch2InputSource = String(monos[1].id);
      }
    }
    activeConfig.swapChannels = activeConfig.ch1InputSource === "1" && activeConfig.ch2InputSource === "0";
  }

  function resolvePinIndicesForRoute(spec) {
    return Graph.resolvePinIndicesForRoute(spec);
  }

  // Raw per-pin audio (BPMC) from the bridge -> multichannel subscribers (pin meters, DAW input).
  function dispatchBpmcBinaryPacket(buf) {
    const pkt = BridgeProto.parseBridgePacket(buf);
    if (!pkt || pkt.kind !== "bpmc") return false;
    if (!pkt.valid) return true;
    const channels = pkt.channels;
    const nf = pkt.frames;
    rawMcSubscribers.forEach((fn) => {
      try {
        fn({
          channels,
          frames: nf,
          sampleRate: audioCtx ? audioCtx.sampleRate : 48000,
          catalog: getActiveChannelCatalog()
        });
      } catch (_) { }
    });
    return true;
  }

  function syncBridgeMultichannelTap() {
    const enabled = rawMcSubscribers.size > 0;
    const msg = JSON.stringify({ type: "set-multichannel-tap", enabled });
    if (asioSocket && asioSocket.readyState === 1) {
      try { asioSocket.send(msg); } catch (_) { }
    }
    if (bridgeMonitorSocket && bridgeMonitorSocket.readyState === 1) {
      try { bridgeMonitorSocket.send(msg); } catch (_) { }
    } else if (enabled) {
      connectPassiveBridgeMonitor();
    }
  }

  function updateSelectorLiveOptionLabels(sel, forceUpdate) {
    if (!sel) return;
    if (!forceUpdate && document.activeElement === sel) return;
    const peaks = Array.isArray(livePinLevels.peaksDb) ? livePinLevels.peaksDb : [];
    const activeSet = new Set(Array.isArray(livePinLevels.activePins) ? livePinLevels.activePins : []);
    const hasFreshLevels = (Date.now() - livePinLevels.updatedAt) < 2500 && peaks.length > 0;
    Array.from(sel.options).forEach((opt) => {
      const base = opt.dataset.baseLabel || opt.textContent;
      if (!opt.dataset.baseLabel) opt.dataset.baseLabel = base;
      if (!hasFreshLevels || opt.value === "none") {
        if (opt.textContent !== base) opt.textContent = base;
        return;
      }
      const idxs = resolvePinIndicesForRoute(opt.value);
      let maxDb = -96;
      let anyActive = false;
      idxs.forEach((i) => {
        if (i >= 0 && i < peaks.length && peaks[i] > maxDb) maxDb = peaks[i];
        if (activeSet.has(i)) anyActive = true;
      });
      const nextText = anyActive
        ? `${base}  ● LIVE (${maxDb.toFixed(0)} dB)`
        : base;
      if (opt.textContent !== nextText) opt.textContent = nextText;
    });
  }

  function populateSingleInputSelector(sel, catalog, selectedVal) {
    if (!sel) return;
    const valStr = selectedVal != null ? String(selectedVal) : "none";
    const sig = catalog.map((c) => `${c.group}:${c.id}:${c.label}`).join("|");
    if (sel.dataset.catalogSig === sig) {
      if (Array.from(sel.options).some((o) => o.value === valStr) && sel.value !== valStr) {
        sel.value = valStr;
      }
      updateSelectorLiveOptionLabels(sel, false);
      return;
    }

    sel.dataset.catalogSig = sig;
    sel.innerHTML = "";
    const noneOpt = document.createElement("option");
    noneOpt.value = "none";
    noneOpt.textContent = catalog.length === 0 ? "None (Not detected — click Detect)" : "None";
    noneOpt.dataset.baseLabel = noneOpt.textContent;
    sel.appendChild(noneOpt);

    const monos = catalog.filter((item) => item.group === "Mono");
    const stereos = catalog.filter((item) => item.group === "Stereo");
    if (monos.length > 0) {
      const grpM = document.createElement("optgroup");
      grpM.label = `Mono (${monos.length} Detected)`;
      monos.forEach((item) => {
        const opt = document.createElement("option");
        opt.value = item.id;
        opt.textContent = item.label;
        opt.dataset.baseLabel = item.label;
        grpM.appendChild(opt);
      });
      sel.appendChild(grpM);
    }
    if (stereos.length > 0) {
      const grpS = document.createElement("optgroup");
      grpS.label = "Stereo";
      stereos.forEach((item) => {
        const opt = document.createElement("option");
        opt.value = item.id;
        opt.textContent = item.label;
        opt.dataset.baseLabel = item.label;
        grpS.appendChild(opt);
      });
      sel.appendChild(grpS);
    }
    if (Array.from(sel.options).some((o) => o.value === valStr)) {
      sel.value = valStr;
    } else if (sel.options.length > 1) {
      sel.selectedIndex = 1;
    } else {
      sel.value = "none";
    }
    updateSelectorLiveOptionLabels(sel, true);
  }

  function renderInputChannelSelectors() {
    const catalog = getActiveChannelCatalog();
    populateSingleInputSelector($("lsVocalInputChannelSelect"), catalog, activeConfig.ch1InputSource);
    populateSingleInputSelector($("lsInstInputChannelSelect"), catalog, activeConfig.ch2InputSource);
  }

  function formatStripCodeLabel(spec, fallbackTag) {
    const s = String(spec == null ? "none" : spec).trim().toLowerCase();
    if (activeDetectedChannelCount <= 0) return fallbackTag;
    if (s === "none" || !s) return "NONE";
    if (s === "stereo") return "01S";
    if (s.startsWith("stereo:")) {
      const p = s.split(":");
      return `${Number(p[1] || 0) + 1}/${Number(p[2] || 1) + 1}S`;
    }
    const idx = Number(s);
    return Number.isInteger(idx) && idx >= 0 ? `${String(idx + 1).padStart(2, "0")}M` : fallbackTag;
  }

  function updateStripLiveRouteBadge(badgeEl, routeSpec) {
    if (!badgeEl) return;
    if (bridgeStandbyMode || activeDetectedChannelCount <= 0) {
      setText(badgeEl, bridgeStandbyMode ? "○ Standby" : "○ Not probed");
      badgeEl.classList.remove("is-live-signal", "is-unassigned");
      return;
    }
    const idxs = resolvePinIndicesForRoute(routeSpec);
    if (idxs.length === 0) {
      setText(badgeEl, "× Unassigned");
      badgeEl.classList.remove("is-live-signal");
      badgeEl.classList.add("is-unassigned");
      return;
    }
    const peaks = Array.isArray(livePinLevels.peaksDb) ? livePinLevels.peaksDb : [];
    const activeSet = new Set(Array.isArray(livePinLevels.activePins) ? livePinLevels.activePins : []);
    const fresh = (Date.now() - livePinLevels.updatedAt) < 2500 && peaks.length > 0;
    if (!fresh) {
      const pinTxt = idxs.map((i) => `In ${i + 1}`).join("+");
      setText(badgeEl, `○ ${pinTxt} Ready`);
      badgeEl.classList.remove("is-live-signal", "is-unassigned");
      return;
    }
    let bestDb = -96;
    let isActive = false;
    idxs.forEach((i) => {
      if (i >= 0 && i < peaks.length && peaks[i] > bestDb) bestDb = peaks[i];
      if (activeSet.has(i)) isActive = true;
    });
    const pinLbl = idxs.map((i) => `In ${i + 1}`).join("+");
    if (isActive) {
      setText(badgeEl, `● ${pinLbl} ${bestDb.toFixed(1)} dB`);
      badgeEl.classList.add("is-live-signal");
      badgeEl.classList.remove("is-unassigned");
    } else {
      setText(badgeEl, `○ ${pinLbl} Idle`);
      badgeEl.classList.remove("is-live-signal", "is-unassigned");
    }
  }

  function renderLivePinDetectionUi(forceNow) {
    const now = Date.now();
    if (!forceNow && now - lastPinDomRenderAt < 90) return;
    lastPinDomRenderAt = now;

    if ($("lsVocalStripPinTag")) {
      setText($("lsVocalStripPinTag"), activeDetectedChannelCount > 0
        ? `${formatStripCodeLabel(activeConfig.ch1InputSource, "01M")} · CH 1`
        : "CH 1 · STANDBY");
    }
    if ($("lsInstStripPinTag")) {
      setText($("lsInstStripPinTag"), activeDetectedChannelCount > 0
        ? `${formatStripCodeLabel(activeConfig.ch2InputSource, "02M")} · CH 2`
        : "CH 2 · STANDBY");
    }
    updateStripLiveRouteBadge($("lsVocalRouteLiveBadge"), activeConfig.ch1InputSource);
    updateStripLiveRouteBadge($("lsInstRouteLiveBadge"), activeConfig.ch2InputSource);

    if ($("lsVocalDetectInputBtn")) {
      const learningV = Boolean(inputLearnState && inputLearnState.targetBus === "vocal");
      $("lsVocalDetectInputBtn").classList.toggle("is-learning", learningV);
      setText($("lsVocalDetectInputBtn"), learningV ? "Speak..." : "Detect");
    }
    if ($("lsInstDetectInputBtn")) {
      const learningI = Boolean(inputLearnState && inputLearnState.targetBus === "inst");
      $("lsInstDetectInputBtn").classList.toggle("is-learning", learningI);
      setText($("lsInstDetectInputBtn"), learningI ? "Play..." : "Detect");
    }

    updateSelectorLiveOptionLabels($("lsVocalInputChannelSelect"), false);
    updateSelectorLiveOptionLabels($("lsInstInputChannelSelect"), false);

    const bar = $("lsLiveDetectedPinsBar");
    if (!bar) return;
    const monos = getActiveChannelCatalog().filter((c) => c.group === "Mono");
    if (monos.length === 0) {
      const emptyText = bridgeStandbyMode
        ? "Audio Bridge Standby — connect an external USB/ASIO interface or choose a Built-in input manually"
        : "Live Hardware Inputs: Not probed yet — click Start Audio Soundcheck, Refresh, or Detect";
      if (bar.dataset.pinLayout !== `empty:${emptyText}`) {
        bar.innerHTML = "";
        const empty = document.createElement("span");
        empty.className = "ls-live-pins-empty";
        empty.textContent = emptyText;
        bar.appendChild(empty);
        bar.dataset.pinLayout = `empty:${emptyText}`;
        pinChipParts = [];
      }
      return;
    }

    const peaks = Array.isArray(livePinLevels.peaksDb) ? livePinLevels.peaksDb : [];
    const floors = Array.isArray(livePinLevels.noiseFloorsDb) ? livePinLevels.noiseFloorsDb : [];
    const activeSet = new Set(Array.isArray(livePinLevels.activePins) ? livePinLevels.activePins : []);
    const fresh = (now - livePinLevels.updatedAt) < 2500 && peaks.length > 0;
    const ch1Pins = new Set(resolvePinIndicesForRoute(activeConfig.ch1InputSource));
    const ch2Pins = new Set(resolvePinIndicesForRoute(activeConfig.ch2InputSource));
    let noteText = "";
    if (monos.length === 1) {
      noteText = activeSourceMode === "asio"
        ? "1 physical input reported by driver."
        : "Browser WASAPI only exposes 1 ch — run Audio Bridge (17940) for discrete Ch 1 & Ch 2.";
    } else if (livePinLevels.duplicatedMono) {
      noteText = "⚠ Correlated Mono: Ch 1 & Ch 2 are identical — set USB/OS device to 2-Channel Split.";
    }

    // The chips are built when the inputs change and patched in place after that: they were all rebuilt 11 times
    // a second (audit P7.4).
    const layout = `chips:${monos.map((m) => `${m.index}|${m.code}|${m.label}`).join(";")}#${noteText}`;
    if (bar.dataset.pinLayout !== layout) {
      bar.innerHTML = "";
      pinChipParts = monos.map((m) => {
        const chip = document.createElement("div");
        chip.className = "ls-live-pin-chip";
        const codeSpan = document.createElement("span");
        codeSpan.className = "ls-live-pin-code";
        codeSpan.textContent = `[${m.code}]`;
        const nameSpan = document.createElement("span");
        nameSpan.className = "ls-live-pin-name";
        nameSpan.textContent = m.label.replace(/^\[[^\]]+\]\s*/, "");
        nameSpan.title = m.label;
        const meter = document.createElement("div");
        meter.className = "ls-live-pin-meter";
        const fill = document.createElement("div");
        fill.className = "ls-live-pin-meter-fill";
        meter.appendChild(fill);
        const dbSpan = document.createElement("span");
        dbSpan.className = "ls-live-pin-db";
        const destSpan = document.createElement("span");
        destSpan.className = "ls-live-pin-dest";
        chip.appendChild(codeSpan);
        chip.appendChild(nameSpan);
        chip.appendChild(meter);
        chip.appendChild(dbSpan);
        chip.appendChild(destSpan);
        bar.appendChild(chip);
        return { pinIdx: Number(m.index), chip, fill, dbSpan, destSpan };
      });
      if (noteText) {
        const note = document.createElement("span");
        note.className = "ls-live-pins-empty";
        note.textContent = noteText;
        bar.appendChild(note);
      }
      bar.dataset.pinLayout = layout;
    }

    pinChipParts.forEach((part) => {
      const pinIdx = part.pinIdx;
      const db = pinIdx < peaks.length ? Number(peaks[pinIdx]) : -96;
      const floorDb = pinIdx < floors.length ? Number(floors[pinIdx]) : null;
      const isLivePin = fresh && activeSet.has(pinIdx);
      const feedsVocals = ch1Pins.has(pinIdx);
      const feedsInst = ch2Pins.has(pinIdx);
      const isShared = feedsVocals && feedsInst;
      const isDupMono = Boolean(livePinLevels.duplicatedMono) && pinIdx < 2;
      const cls = "ls-live-pin-chip"
        + (isLivePin ? " is-active-pin" : "")
        + (isShared ? " is-shared-route" : "")
        + (isDupMono ? " is-duplicated-mono" : "");
      if (part.chip.className !== cls) part.chip.className = cls;
      const title = isDupMono ? "Correlated Dual-Mono (corr > 0.97): both pins carry the same signal" : "";
      if (part.chip.title !== title) part.chip.title = title;
      const pct = fresh ? Math.max(0, Math.min(100, ((db + 60) / 60) * 100)) : 0;
      setStyle(part.fill, "width", `${pct.toFixed(0)}%`);
      setText(part.dbSpan, !fresh
        ? "○ Probe"
        : (isLivePin ? `● ${db.toFixed(1)} dB` : (floorDb != null ? `○ Idle (${floorDb.toFixed(0)} dB)` : "○ Idle")));
      let dest = "→ Unrouted";
      if (feedsVocals && feedsInst) dest = "→ Vocals + Inst";
      else if (feedsVocals) dest = "→ CH 1 Vocals";
      else if (feedsInst) dest = "→ CH 2 Inst";
      setText(part.destSpan, dest);
    });
  }

  function stopInputAutoDetect(silent) {
    if (!inputLearnState) return;
    if (inputLearnState.timer) clearTimeout(inputLearnState.timer);
    inputLearnState = null;
    renderLivePinDetectionUi(true);
    try {
      window.dispatchEvent(new CustomEvent("ls-input-detect-ended", { detail: { silent: Boolean(silent) } }));
    } catch (_) { }
    if (!silent) showStudioMessage("Auto-Detect cancelled.", false);
  }

  function evaluateInputLearnSample() {
    if (!inputLearnState) return;
    const peaks = Array.isArray(livePinLevels.peaksDb) ? livePinLevels.peaksDb : [];
    const activeSet = new Set(Array.isArray(livePinLevels.activePins) ? livePinLevels.activePins : []);
    if (peaks.length === 0) return;

    let bestPin = -1;
    let bestDb = -96;
    let secondDb = -96;
    for (let i = 0; i < peaks.length; i++) {
      const v = Number(peaks[i]);
      if (v > bestDb) {
        secondDb = bestDb;
        bestDb = v;
        bestPin = i;
      } else if (v > secondDb) {
        secondDb = v;
      }
    }

    const dominantMarginOk = peaks.length < 2 || (bestDb - secondDb) >= 4.0;
    const isSignalActive = bestPin >= 0 && bestDb > -45.0 && (activeSet.has(bestPin) || bestDb >= -24.0);
    if (isSignalActive && dominantMarginOk) {
      if (inputLearnState.streakPin === bestPin) {
        inputLearnState.streakCount += 1;
      } else {
        inputLearnState.streakPin = bestPin;
        inputLearnState.streakCount = 1;
      }
      if (inputLearnState.streakCount >= 2) {
        const targetBus = inputLearnState.targetBus;
        const onDetected = inputLearnState.onDetected;
        stopInputAutoDetect(true);
        const valStr = String(bestPin);
        const item = getActiveChannelCatalog().find((c) => String(c.id) === valStr);
        const label = item ? item.label : `In ${bestPin + 1}`;
        if (typeof onDetected === "function") {
          onDetected(valStr, label, bestDb);
          return;
        }
        if (targetBus === "vocal") {
          activeConfig.ch1InputSource = valStr;
        } else {
          ch2AutoMutedBySingleCh = false;
          activeConfig.ch2InputSource = valStr;
        }
        activeConfig.swapChannels = activeConfig.ch1InputSource === "1" && activeConfig.ch2InputSource === "0";
        syncUiFromConfig();
        showStudioMessage(
          `Auto-detected ${label} (${bestDb.toFixed(1)} dB) → ${targetBus === "vocal" ? "CH 1 Vocals" : "CH 2 Instruments"}`,
          false
        );
      }
    } else {
      inputLearnState.streakCount = 0;
    }
  }

  function handleLivePinLevelsMessage(msg) {
    if (!msg || msg.type !== "input-levels") return;
    // Capture health from protocol-2 bridges: drops, queue depth, measured interface clock.
    if (msg.stats && typeof msg.stats === "object") {
      if (msg.stats.xruns !== undefined) asioXruns = (Number(msg.stats.xruns) || 0) + (Number(msg.stats.droppedBlocks) || 0);
      studioStore.set({ bridgeStats: msg.stats });
      // Progress of stems the bridge is writing for this page's recording (protocol 3).
      const recStat = msg.stats.recording;
      const R = window.LiveStudioRecorder;
      if (recStat && R && typeof R.updateExternalStemProgress === "function") {
        const rs = R.getState();
        if (rs.externalStems && rs.projectUid === recStat.sessionUid) {
          R.updateExternalStemProgress(recStat);
          // The bridge ended this take by itself (the drive nearly full, a writer error): finish it here too.
          if (recStat.state === "idle" && R.isRecording() && !stoppingRecording && !bridgeAutoStopSeen && requestRecordingStop) {
            bridgeAutoStopSeen = true;
            const why = recStat.stopReason === "disk_full"
              ? "the recordings drive is nearly full"
              : recStat.stopReason === "error"
                ? `the stem writer failed (${recStat.lastError || "unknown error"})`
                : "it was stopped outside this page";
            showStudioMessage(`The audio bridge stopped the recording: ${why}. Both stems are closed and kept.`, true);
            requestRecordingStop();
          }
        }
      }
    }
    if (typeof msg.standby === "boolean") bridgeStandbyMode = msg.standby;
    const peaks = Array.isArray(msg.peaksDb) ? msg.peaksDb.map(Number) : [];
    const rms = Array.isArray(msg.rmsDb) ? msg.rmsDb.map(Number) : [];
    const nCh = Number(msg.channels) || peaks.length;
    livePinLevels.channels = nCh;
    livePinLevels.peaksDb = peaks;
    livePinLevels.rmsDb = rms;
    livePinLevels.noiseFloorsDb = Array.isArray(msg.noiseFloorsDb) ? msg.noiseFloorsDb.map(Number) : [];
    livePinLevels.snrDb = Array.isArray(msg.snrDb) ? msg.snrDb.map(Number) : [];
    livePinLevels.activePins = Array.isArray(msg.activePins) ? msg.activePins : [];
    livePinLevels.corr01 = Number(msg.corr01) || 0;
    livePinLevels.duplicatedMono = Boolean(msg.duplicatedMono);
    livePinLevels.standby = Boolean(msg.standby);
    livePinLevels.updatedAt = Date.now();
    // (Bridge levels describe the interface; while a test file feeds the engine, its channels stand.)
    if (nCh > 0 && activeDetectedChannelCount !== nCh && msg.cleanName && !(audioCtx && activeSourceMode === "file")) {
      activeDetectedChannelCount = nCh;
      activeDetectedDeviceName = cleanHardwareDeviceLabel(msg.cleanName);
      activeDetectedDriverName = msg.hostApi || activeDetectedDriverName;
      activeChannelCatalog = buildDetectedChannelCatalog(activeDetectedDeviceName, nCh);
      reconcileRoutingWithCatalog(activeChannelCatalog);
      renderInputChannelSelectors();
      emitHardwareCatalogChanged();
    }
    evaluateInputLearnSample();
    renderLivePinDetectionUi(false);
  }

  function populateBridgeDevicesDropdown(devices, activeDeviceId) {
    const inSel = $("lsAudioInputSelect");
    if (!inSel || !Array.isArray(devices)) return;
    const prevVal = inSel.value;
    inSel.innerHTML = "";

    const standbyOpt = document.createElement("option");
    standbyOpt.value = "none";
    standbyOpt.textContent = "None — Standby (External Interface Only)";
    inSel.appendChild(standbyOpt);

    const extDevs = devices.filter((d) => d.deviceCategory === "external_interface");
    const sysDevs = devices.filter((d) => d.deviceCategory !== "external_interface");

    function appendDeviceOption(parent, d) {
      const opt = document.createElement("option");
      opt.value = String(d.id || d.name || "");
      const srK = d.defaultSampleRate ? `${Math.round(d.defaultSampleRate / 1000)}k` : "48k";
      opt.textContent = `[${d.hostApi}] ${d.name} (${d.maxInputChannels} ch @ ${srK})`;
      parent.appendChild(opt);
    }

    if (extDevs.length > 0) {
      const grp = document.createElement("optgroup");
      grp.label = "External Audio Interfaces (USB / ASIO)";
      extDevs.forEach((d) => appendDeviceOption(grp, d));
      inSel.appendChild(grp);
    }
    if (sysDevs.length > 0) {
      const grp = document.createElement("optgroup");
      grp.label = "Built-in / System Inputs (Manual Only)";
      sysDevs.forEach((d) => appendDeviceOption(grp, d));
      inSel.appendChild(grp);
    }

    if (activeDeviceId && devices.some((d) => String(d.id) === String(activeDeviceId))) {
      inSel.value = String(activeDeviceId);
    } else if (!activeDeviceId) {
      inSel.value = "none";
    } else if (prevVal && (prevVal === "none" || devices.some((d) => String(d.id) === prevVal))) {
      inSel.value = prevVal;
    } else {
      inSel.value = "none";
    }
  }

  // Protocol-3 bridges keep sessions in a visible folder on the SSD and record stems there bit-exact.
  // Connect once per page; the same storage object (and the folder handles a session holds) survives
  // reconnects. Older bridges, or a bridge that refused this site, leave the browser vault as the default.
  async function ensureBridgeStorage(meta) {
    const Storage = window.LiveStudioBridgeStorage;
    const caps = Array.isArray(meta && meta.capabilities) ? meta.capabilities : [];
    if (!Storage || !window.LiveStudioRecorder || !caps.includes("storage")) return;
    if (bridgeStorageConnecting || (bridgeStorage && bridgeStorage.isOpen())) return;
    bridgeStorageConnecting = true;
    try {
      if (!bridgeStorage) {
        bridgeStorage = Storage.createBridgeStorage();
        bridgeStorage.onClose(() => {
          window.LiveStudioRecorder.setBridgeStorageRoot(null);
          onBridgeStorageChanged({ connected: false });
          scheduleStorageReconnect();
          updateBridgeBanner();
        });
      }
      const info = await bridgeStorage.connect();
      window.LiveStudioRecorder.setBridgeStorageRoot(bridgeStorage.rootHandle(), (info && info.storage) || {});
      onBridgeStorageChanged({ connected: true, info });
      bridgeReconnect.storage.attempt = 0;
      updateBridgeBanner();
    } catch (_) {
      // not available: keep the current default storage
    } finally {
      bridgeStorageConnecting = false;
    }
  }

  // The DAW reaches the bridge through this (VST3 hosting): the open storage connection, or null.
  window.LiveStudioBridgeLink = {
    storage: () => (bridgeStorage && bridgeStorage.isOpen() ? bridgeStorage : null),
    // True while the live input's audio bypasses this page's main thread (see openBridgeInputSocket).
    inputOffThread: () => bridgeInputOffThread
  };

  /**
   * The bridge's live-input socket. It runs in a worker (live-stream-bridge-socket-worker.js), which hands
   * the audio straight to the input worklet, so a long task on this page (a DAW render, loading a session,
   * a background tab) cannot starve the live stream or the monitor. The object returned behaves like a
   * WebSocket for the rest of this file, plus attachPcmPort(node, channels). Without workers it is a plain
   * WebSocket, and the page forwards the audio itself as before.
   */
  function openBridgeInputSocket(url) {
    let worker = null;
    if (typeof Worker === "function" && typeof MessageChannel === "function" && window.localStorage.getItem("bpBridgeInputOnPage") !== "1") {
      try {
        worker = new Worker("/js/live-stream-bridge-socket-worker.js?v=1.0");
      } catch (_) {
        worker = null;
      }
    }
    if (!worker) {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      return ws;
    }
    const sock = {
      readyState: 0,
      binaryType: "arraybuffer",
      offThread: true,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data) {
        if (sock.readyState === 1) worker.postMessage({ type: "send", data });
      },
      close() {
        if (sock.readyState >= 2) return;
        sock.readyState = 2;
        worker.postMessage({ type: "close" });
      },
      attachPcmPort(node, channels) {
        const ch = new MessageChannel();
        node.port.postMessage({ type: "pcm-port", port: ch.port1 }, [ch.port1]);
        worker.postMessage({ type: "pcm-port", port: ch.port2, channels }, [ch.port2]);
        return true;
      }
    };
    const finish = (code, reason) => {
      if (sock.readyState === 3) return;
      sock.readyState = 3;
      worker.terminate();
      if (sock.onclose) sock.onclose({ code, reason });
    };
    worker.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.type === "open") {
        sock.readyState = 1;
        if (sock.onopen) sock.onopen({});
      } else if (m.type === "message") {
        if (sock.onmessage) sock.onmessage({ data: m.data });
      } else if (m.type === "error") {
        if (sock.onerror) sock.onerror({});
      } else if (m.type === "close") {
        finish(m.code, m.reason);
      }
    };
    worker.onerror = () => {
      if (sock.readyState < 2 && sock.onerror) sock.onerror({});
      finish(1006, "worker failed");
    };
    worker.postMessage({ type: "open", url });
    return sock;
  }

  // While the studio needs the bridge and a connection to it is down: what the operator should know.
  function updateBridgeBanner() {
    const banner = $("lsBridgeBanner");
    if (!banner) return;
    const captureDown = activeSourceMode === "asio" && Boolean(audioCtx) && !(asioSocket && asioSocket.readyState === 1);
    const caps = (lastBridgeInfoMeta && lastBridgeInfoMeta.capabilities) || [];
    const storageDown = Boolean(bridgeStorage) && caps.includes("storage") && !bridgeStorage.isOpen();
    const recording = Boolean(window.LiveStudioRecorder && window.LiveStudioRecorder.isRecording && window.LiveStudioRecorder.isRecording());
    const show = captureDown || (storageDown && (recording || activeSourceMode === "asio"));
    banner.classList.toggle("ls-is-hidden", !show);
    if (show) {
      banner.textContent = recording
        ? "The audio bridge on this laptop is not connected. Reconnecting… The bridge goes on recording the stems meanwhile."
        : "The audio bridge on this laptop is not connected. Reconnecting…";
    }
  }

  function scheduleStorageReconnect() {
    const r = bridgeReconnect.storage;
    if (r.timer || !lastBridgeInfoMeta) return;
    r.timer = setTimeout(async () => {
      r.timer = null;
      await ensureBridgeStorage(lastBridgeInfoMeta);
      if (bridgeStorage && bridgeStorage.isOpen()) r.attempt = 0;
      else scheduleStorageReconnect();
      updateBridgeBanner();
    }, reconnectDelayMs(r.attempt++, 8000));
  }

  // Waits (up to ms) for the bridge's storage connection, connecting it again if it dropped: a short drop
  // must neither turn a bridge recording into a browser one nor leave the bridge recording after Stop.
  async function waitForBridgeStorage(ms) {
    if (bridgeStorage && bridgeStorage.isOpen()) return true;
    if (!lastBridgeInfoMeta) return false;
    const until = Date.now() + ms;
    while (Date.now() < until) {
      await ensureBridgeStorage(lastBridgeInfoMeta);
      if (bridgeStorage && bridgeStorage.isOpen()) return true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return Boolean(bridgeStorage && bridgeStorage.isOpen());
  }

  function bridgeStemsAvailable() {
    const caps = ((studioStore.get().bridge || {}).capabilities) || [];
    return Boolean(bridgeStorage && bridgeStorage.isOpen() && caps.includes("record-stems"));
  }

  function handleBridgeInfoMeta(meta) {
    if (!meta || meta.type !== "bridge-info") return;
    lastBridgeInfoMeta = meta;
    // Version handshake: warn once per bridge version if the laptop bridge and this page differ.
    const versionCheck = BridgeProto.checkBridgeVersion(meta);
    const versionKey = `${versionCheck.version}|${versionCheck.bridgeVersion || ""}`;
    if (!versionCheck.ok && warnedBridgeVersionKey !== versionKey) {
      warnedBridgeVersionKey = versionKey;
      showStudioMessage(versionCheck.message, true);
    }
    ensureBridgeStorage(meta);
    studioStore.set({
      bridge: {
        protocolVersion: versionCheck.version,
        bridgeVersion: versionCheck.bridgeVersion,
        versionStatus: versionCheck.level,
        capabilities: Array.isArray(meta.capabilities) ? meta.capabilities : [],
        standby: Boolean(meta.standby),
        deviceName: meta.cleanName || meta.deviceName || "",
        hostApi: meta.hostApi || "",
        channels: Number(meta.channels) || 0,
        sampleRate: Number(meta.sampleRate) || 0,
        storage: meta.storage || null
      }
    });
    if (Array.isArray(meta.devices)) {
      activeBridgeDevices = meta.devices;
    }
    const isStandby = Boolean(meta.standby) || Number(meta.channels) === 0;
    bridgeStandbyMode = isStandby;
    const chCount = isStandby ? 0 : Math.max(0, Number(meta.channels) || 0);
    const clean = isStandby
      ? "No External Interface (Standby)"
      : cleanHardwareDeviceLabel(meta.cleanName || meta.deviceName || "Audio Bridge");
    activeDetectedChannelCount = chCount;
    activeDetectedDeviceName = clean;
    activeDetectedDriverName = meta.hostApi || "Audio Bridge";
    if (isStandby) {
      activeChannelCatalog = [];
      livePinLevels.channels = 0;
      livePinLevels.peaksDb = [];
      livePinLevels.rmsDb = [];
      livePinLevels.noiseFloorsDb = [];
      livePinLevels.activePins = [];
      livePinLevels.standby = true;
    } else if (Array.isArray(meta.inputChannels) && meta.inputChannels.length > 0) {
      activeChannelCatalog = meta.inputChannels;
    } else if (meta.deviceName && chCount > 0) {
      activeChannelCatalog = buildDetectedChannelCatalog(clean, chCount);
    } else {
      activeChannelCatalog = [];
    }
    reconcileRoutingWithCatalog(activeChannelCatalog);
    const backendSel = $("lsCaptureBackendSelect");
    if (backendSel && backendSel.value === "asio") {
      populateBridgeDevicesDropdown(activeBridgeDevices, isStandby ? "" : meta.deviceId);
    }
    const asioPanelBtn = $("lsOpenAsioPanelBtn");
    if (asioPanelBtn) {
      asioPanelBtn.classList.toggle("ls-is-hidden", isStandby || !meta.isAsio);
    }
    renderInputChannelSelectors();
    emitHardwareCatalogChanged();
    renderLivePinDetectionUi(true);
    if (meta.warning) {
      showStudioMessage(meta.warning, true);
    }
  }

  function applyConfigToGraph() {
    if (!nodes || !audioCtx) return;
    const res = Graph.applyConfigToGraph(audioCtx, nodes, activeConfig, {
      bridgeRoutingActive: Boolean(activeSourceMode === "asio" && asioSocket && asioSocket.readyState === 1),
      lastBridgeRoutingSig: lastSentBridgeRouting,
      sendBridgeCommand: (msg) => {
        try {
          asioSocket.send(JSON.stringify(msg));
        } catch (_) { }
      },
      broadcastMuted,
      monitorEnabled,
      soloChannel,
      monitorVolume
    });
    if (res && res.bridgeRoutingSig) lastSentBridgeRouting = res.bridgeRoutingSig;
    studioStore.set({ config: Object.assign({}, activeConfig) });
  }

  function bindVal(sliderId, labelId, suffix, getter, setter, formatFn) {
    const el = $(sliderId);
    const lbl = $(labelId);
    if (!el) return;
    const fmt = formatFn || ((v) => `${v}${suffix}`);
    el.value = String(getter());
    if (lbl) lbl.textContent = fmt(getter());
    el.oninput = function () {
      const val = Number(el.value);
      setter(val);
      if (lbl) lbl.textContent = fmt(val);
      applyConfigToGraph();
      drawEqAndSpectrum();
      drawChannelProcCanvas();
    };
  }

  function formatPanLabel(v) {
    return UiKit.formatPanLabel(v);
  }

  function formatTrimLabel(v) {
    const n = Number(v) || 0;
    return `${n >= 0 ? "+" : ""}${n.toFixed(1)} dB`;
  }

  function formatFaderDbLabel(pct) {
    const g = Number(pct) / 100;
    if (!(g > 0.001)) return "-∞ dB";
    const db = 20 * Math.log10(g);
    const rounded = Math.abs(db) < 0.05 ? 0 : db;
    return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)} dB`;
  }

  function formatHzShort(hz) {
    const f = Number(hz) || 0;
    return f >= 1000 ? `${(f / 1000).toFixed(f % 1000 === 0 ? 0 : 1)}k Hz` : `${Math.round(f)} Hz`;
  }

  function rebuildHallConvolverBuffer() {
    if (nodes && audioCtx && nodes.convolver) {
      nodes.convolver.buffer = buildImpulseResponse(audioCtx, activeConfig.reverb.decay || 1.4);
    }
  }

  // Live loudness target: button state, chosen target and what the leveler is doing right now.
  function syncLevelerReadout() {
    const btn = $("lsLevelerBtn");
    if (!btn || !activeConfig || !activeConfig.master) return;
    const on = activeConfig.master.loudnessLeveler !== false;
    const target = Number(activeConfig.master.loudnessTargetLufs ?? -16);
    const sel = $("lsLevelerTargetSelect");
    if (sel && Number(sel.value) !== target) sel.value = String(target);
    btn.classList.toggle("is-toggled", on);
    if (!on) {
      btn.textContent = "Loudness Target: OFF";
      return;
    }
    const g = Number(levelerMeters.gainDb) || 0;
    const riding = isLive || audioCtx ? ` · ${g >= 0 ? "+" : ""}${g.toFixed(1)} dB` : "";
    btn.textContent = `Loudness Target: ${target} LUFS${riding}`;
    btn.title = levelerMeters.lufs == null
      ? "Rides the stream level slowly towards the target loudness. Raw stems are not affected."
      : `Programme is at ${Number(levelerMeters.lufs).toFixed(1)} LUFS before levelling; the stream is being brought to ${target} LUFS. Raw stems are not affected.`;
  }

  function syncUiFromConfig() {
    activeConfig = normalizeStudioConfig(activeConfig);
    const c = activeConfig;
    const modeSelect = $("lsInputMode");
    if (modeSelect) modeSelect.value = c.mode === "stereo" ? "stereo" : "split";

    const swapBtn = $("lsSwapBtn");
    if (swapBtn) swapBtn.classList.toggle("is-toggled", Boolean(c.swapChannels));

    const compBtn = $("lsVocalCompBtn");
    if (compBtn) {
      compBtn.classList.toggle("is-toggled", Boolean(c.vocal.comp));
      compBtn.textContent = c.vocal.comp ? "Comp: ON" : "Comp: OFF";
    }

    const instCompBtn = $("lsInstCompBtn");
    if (instCompBtn) {
      instCompBtn.classList.toggle("is-toggled", Boolean(c.inst.comp));
      instCompBtn.textContent = c.inst.comp ? "Comp: ON" : "Comp: OFF";
    }

    if ($("lsVocalGateBtn")) $("lsVocalGateBtn").classList.toggle("is-toggled", Boolean(c.vocal.gate));
    if ($("lsInstGateBtn")) $("lsInstGateBtn").classList.toggle("is-toggled", Boolean(c.inst.gate));
    if ($("lsVocalPolarityBtn")) $("lsVocalPolarityBtn").classList.toggle("is-toggled", Boolean(c.vocal.polarity));
    if ($("lsInstPolarityBtn")) $("lsInstPolarityBtn").classList.toggle("is-toggled", Boolean(c.inst.polarity));

    if ($("lsVocalEqBypassBtn")) {
      $("lsVocalEqBypassBtn").classList.toggle("is-toggled", Boolean(c.vocal.eqBypass));
      $("lsVocalEqBypassBtn").textContent = c.vocal.eqBypass ? "EQ Bypassed" : "EQ Active";
    }
    if ($("lsInstEqBypassBtn")) {
      $("lsInstEqBypassBtn").classList.toggle("is-toggled", Boolean(c.inst.eqBypass));
      $("lsInstEqBypassBtn").textContent = c.inst.eqBypass ? "EQ Bypassed" : "EQ Active";
    }

    const eqBypassBtn = $("lsMasterBypassBtn");
    if (eqBypassBtn) {
      eqBypassBtn.classList.toggle("is-toggled", Boolean(c.master.bypass));
      eqBypassBtn.textContent = c.master.bypass ? "EQ Bypassed" : "EQ Active";
    }

    const glueBtn = $("lsGlueCompBtn");
    if (glueBtn) {
      const glueOn = c.master.glueComp !== false;
      glueBtn.classList.toggle("is-toggled", glueOn);
      glueBtn.textContent = glueOn ? "Glue Comp: ON" : "Glue Comp: OFF";
    }

    const limBtn = $("lsLimiterBtn");
    if (limBtn) {
      const limOn = c.master.limiter !== false;
      limBtn.classList.toggle("is-toggled", limOn);
      limBtn.textContent = limOn ? "Limiter: ON (-1.0 dBTP)" : "Limiter: OFF";
    }

    syncLevelerReadout();

    const instMuteBtn = $("lsInstMuteBtn");
    if (instMuteBtn) instMuteBtn.classList.toggle("is-muted-active", Boolean(c.inst.mute));
    const vocalMuteBtn = $("lsVocalMuteBtn");
    if (vocalMuteBtn) vocalMuteBtn.classList.toggle("is-muted-active", Boolean(c.vocal.mute));

    // Instruments Channel Bindings
    bindVal("lsInstGain", "lsInstGainVal", "", () => c.inst.gain, (v) => (c.inst.gain = v), formatFaderDbLabel);
    bindVal("lsInstTrim", "lsInstTrimVal", " dB", () => c.inst.trimDb, (v) => (c.inst.trimDb = v), formatTrimLabel);
    bindVal("lsInstPan", "lsInstPanVal", "", () => c.inst.pan, (v) => (c.inst.pan = v), formatPanLabel);
    bindVal("lsInstHpf", "lsInstHpfVal", " Hz", () => c.inst.hpf, (v) => (c.inst.hpf = v));
    bindVal("lsInstLpf", "lsInstLpfVal", "", () => c.inst.lpf, (v) => (c.inst.lpf = v), formatHzShort);
    bindVal("lsInstLow", "lsInstLowVal", " dB", () => c.inst.low, (v) => (c.inst.low = v));
    bindVal("lsInstMid", "lsInstMidVal", " dB", () => c.inst.mid, (v) => (c.inst.mid = v));
    bindVal("lsInstHigh", "lsInstHighVal", " dB", () => c.inst.high, (v) => (c.inst.high = v));
    const updateInstMidLbl = () => {
      if ($("lsInstMidFreqVal")) {
        const f = Number(c.inst.midFreq) || 450;
        const fStr = f >= 1000 ? `${(f / 1000).toFixed(1)}k` : `${Math.round(f)}`;
        $("lsInstMidFreqVal").textContent = `${fStr} Q${Number(c.inst.midQ || 1.0).toFixed(1)}`;
      }
    };
    bindVal("lsInstMidFreq", null, "", () => c.inst.midFreq, (v) => { c.inst.midFreq = v; updateInstMidLbl(); });
    bindVal("lsInstMidQ", null, "", () => c.inst.midQ, (v) => { c.inst.midQ = v; updateInstMidLbl(); });
    updateInstMidLbl();
    if ($("lsInstHpfSlope")) {
      $("lsInstHpfSlope").value = String(c.inst.hpfSlope === 24 ? 24 : 12);
    }
    bindVal("lsInstCompThresh", "lsInstCompThreshVal", " dB", () => c.inst.compThreshDb, (v) => (c.inst.compThreshDb = v));
    bindVal("lsInstCompRatio", "lsInstCompRatioVal", ":1", () => c.inst.compRatio, (v) => (c.inst.compRatio = v));
    const updateInstCompTimesLbl = () => {
      if ($("lsInstCompTimesVal")) $("lsInstCompTimesVal").textContent = `${Math.round(c.inst.compAttackMs)} / ${Math.round(c.inst.compReleaseMs)}`;
    };
    bindVal("lsInstCompAttack", null, "", () => c.inst.compAttackMs, (v) => { c.inst.compAttackMs = v; updateInstCompTimesLbl(); });
    bindVal("lsInstCompRelease", null, "", () => c.inst.compReleaseMs, (v) => { c.inst.compReleaseMs = v; updateInstCompTimesLbl(); });
    updateInstCompTimesLbl();
    bindVal("lsInstCompMakeup", "lsInstCompMakeupVal", " dB", () => c.inst.compMakeupDb, (v) => (c.inst.compMakeupDb = v), formatTrimLabel);
    if ($("lsInstCompMode")) $("lsInstCompMode").value = c.inst.compPeakMode ? "peak" : "rms";
    bindVal("lsInstGateThresh", "lsInstGateThreshVal", " dB", () => c.inst.gateThreshDb, (v) => (c.inst.gateThreshDb = v));
    bindVal("lsInstGateRange", null, "", () => c.inst.gateRangeDb, (v) => (c.inst.gateRangeDb = v));
    bindVal("lsInstGateHold", null, "", () => c.inst.gateHoldMs, (v) => (c.inst.gateHoldMs = v));
    bindVal("lsInstRevSend", "lsInstRevSendVal", "%", () => c.inst.reverbSend, (v) => (c.inst.reverbSend = v));
    if ($("lsInstSendMode")) $("lsInstSendMode").value = c.inst.preFaderSend ? "pre" : "post";
    if ($("lsInstSendModeVal")) $("lsInstSendModeVal").textContent = c.inst.preFaderSend ? "PRE" : "POST";

    // Vocals Channel Bindings
    bindVal("lsVocalGain", "lsVocalGainVal", "", () => c.vocal.gain, (v) => (c.vocal.gain = v), formatFaderDbLabel);
    bindVal("lsVocalTrim", "lsVocalTrimVal", " dB", () => c.vocal.trimDb, (v) => (c.vocal.trimDb = v), formatTrimLabel);
    bindVal("lsVocalPan", "lsVocalPanVal", "", () => c.vocal.pan, (v) => (c.vocal.pan = v), formatPanLabel);
    bindVal("lsVocalHpf", "lsVocalHpfVal", " Hz", () => c.vocal.hpf, (v) => (c.vocal.hpf = v));
    bindVal("lsVocalLpf", "lsVocalLpfVal", "", () => c.vocal.lpf, (v) => (c.vocal.lpf = v), formatHzShort);
    bindVal("lsVocalLow", "lsVocalLowVal", " dB", () => c.vocal.low, (v) => (c.vocal.low = v));
    bindVal("lsVocalMid", "lsVocalMidVal", " dB", () => c.vocal.mid, (v) => (c.vocal.mid = v));
    bindVal("lsVocalHigh", "lsVocalHighVal", " dB", () => c.vocal.high, (v) => (c.vocal.high = v));
    const updateVocalMidLbl = () => {
      if ($("lsVocalMidFreqVal")) {
        const f = Number(c.vocal.midFreq) || 3200;
        const fStr = f >= 1000 ? `${(f / 1000).toFixed(1)}k` : `${Math.round(f)}`;
        $("lsVocalMidFreqVal").textContent = `${fStr} Q${Number(c.vocal.midQ || 1.1).toFixed(1)}`;
      }
    };
    bindVal("lsVocalMidFreq", null, "", () => c.vocal.midFreq, (v) => { c.vocal.midFreq = v; updateVocalMidLbl(); });
    bindVal("lsVocalMidQ", null, "", () => c.vocal.midQ, (v) => { c.vocal.midQ = v; updateVocalMidLbl(); });
    updateVocalMidLbl();
    if ($("lsVocalHpfSlope")) {
      $("lsVocalHpfSlope").value = String(c.vocal.hpfSlope === 24 ? 24 : 12);
    }
    bindVal(
      "lsVocalDeesser",
      "lsVocalDeesserVal",
      " dB",
      () => c.vocal.deesser,
      (v) => (c.vocal.deesser = v),
      (v) => (Number(v) > 0 ? `-${Number(v)} dB` : "0 dB")
    );
    bindVal("lsVocalDeessFreq", "lsVocalDeessFreqVal", "", () => c.vocal.deessFreq, (v) => (c.vocal.deessFreq = v), formatHzShort);
    bindVal("lsVocalDeessThresh", "lsVocalDeessThreshVal", " dB", () => c.vocal.deessThreshDb, (v) => (c.vocal.deessThreshDb = v));
    if ($("lsVocalDeessMode")) $("lsVocalDeessMode").value = c.vocal.deessWideband ? "wide" : "split";
    bindVal("lsVocalCompThresh", "lsVocalCompThreshVal", " dB", () => c.vocal.compThreshDb, (v) => (c.vocal.compThreshDb = v));
    bindVal("lsVocalCompRatio", "lsVocalCompRatioVal", ":1", () => c.vocal.compRatio, (v) => (c.vocal.compRatio = v));
    const updateVocalCompTimesLbl = () => {
      if ($("lsVocalCompTimesVal")) $("lsVocalCompTimesVal").textContent = `${Math.round(c.vocal.compAttackMs)} / ${Math.round(c.vocal.compReleaseMs)}`;
    };
    bindVal("lsVocalCompAttack", null, "", () => c.vocal.compAttackMs, (v) => { c.vocal.compAttackMs = v; updateVocalCompTimesLbl(); });
    bindVal("lsVocalCompRelease", null, "", () => c.vocal.compReleaseMs, (v) => { c.vocal.compReleaseMs = v; updateVocalCompTimesLbl(); });
    updateVocalCompTimesLbl();
    bindVal("lsVocalCompMakeup", "lsVocalCompMakeupVal", " dB", () => c.vocal.compMakeupDb, (v) => (c.vocal.compMakeupDb = v), formatTrimLabel);
    if ($("lsVocalCompMode")) $("lsVocalCompMode").value = c.vocal.compPeakMode ? "peak" : "rms";
    bindVal("lsVocalGateThresh", "lsVocalGateThreshVal", " dB", () => c.vocal.gateThreshDb, (v) => (c.vocal.gateThreshDb = v));
    bindVal("lsVocalGateRange", null, "", () => c.vocal.gateRangeDb, (v) => (c.vocal.gateRangeDb = v));
    bindVal("lsVocalGateHold", null, "", () => c.vocal.gateHoldMs, (v) => (c.vocal.gateHoldMs = v));
    bindVal("lsVocalRevSend", "lsVocalRevSendVal", "%", () => c.vocal.reverbSend, (v) => (c.vocal.reverbSend = v));
    if ($("lsVocalSendMode")) $("lsVocalSendMode").value = c.vocal.preFaderSend ? "pre" : "post";
    if ($("lsVocalSendModeVal")) $("lsVocalSendModeVal").textContent = c.vocal.preFaderSend ? "PRE" : "POST";

    // Hall Reverb Bindings
    const revPresetSel = $("lsReverbPresetSelect");
    if (revPresetSel) revPresetSel.value = c.reverb.preset || "medium_prayer_hall";
    bindVal("lsReverbWet", "lsReverbWetVal", "%", () => c.reverb.wet, (v) => (c.reverb.wet = v));
    bindVal(
      "lsReverbPreDelay",
      "lsReverbPreDelayVal",
      " ms",
      () => c.reverb.preDelayMs,
      (v) => { c.reverb.preDelayMs = v; rebuildHallConvolverBuffer(); }
    );
    bindVal(
      "lsReverbDecay",
      "lsReverbDecayVal",
      "s",
      () => c.reverb.decay,
      (v) => { c.reverb.decay = v; rebuildHallConvolverBuffer(); }
    );
    bindVal(
      "lsReverbTone",
      "lsReverbToneVal",
      "",
      () => c.reverb.toneHz,
      (v) => { c.reverb.toneHz = v; rebuildHallConvolverBuffer(); },
      formatHzShort
    );
    bindVal(
      "lsReverbRoomSize",
      "lsReverbRoomSizeVal",
      "%",
      () => c.reverb.roomSize,
      (v) => { c.reverb.roomSize = v; rebuildHallConvolverBuffer(); }
    );
    bindVal(
      "lsReverbWidth",
      "lsReverbWidthVal",
      "%",
      () => c.reverb.stereoWidth,
      (v) => { c.reverb.stereoWidth = v; rebuildHallConvolverBuffer(); }
    );

    bindVal("lsMaster80", "lsMaster80Val", " dB", () => c.master.b80, (v) => (c.master.b80 = v));
    bindVal("lsMaster250", "lsMaster250Val", " dB", () => c.master.b250, (v) => (c.master.b250 = v));
    bindVal("lsMaster1k", "lsMaster1kVal", " dB", () => c.master.b1k, (v) => (c.master.b1k = v));
    bindVal("lsMaster3k5", "lsMaster3k5Val", " dB", () => c.master.b3k5, (v) => (c.master.b3k5 = v));
    bindVal("lsMaster10k", "lsMaster10kVal", " dB", () => c.master.b10k, (v) => (c.master.b10k = v));
    bindVal("lsMasterGain", "lsMasterGainVal", "%", () => c.master.gain, (v) => (c.master.gain = v));

    const splitGrid = $("lsChannelsGrid");
    if (splitGrid) {
      splitGrid.style.opacity = c.mode === "stereo" ? "0.45" : "1";
    }
    const ioTag = $("lsIoSummaryTag");
    if (ioTag) {
      const baseMode = c.mode === "stereo" ? "Mode B · Stereo Pass" : "Mode A · 2-Ch Split";
      if (activeDetectedChannelCount <= 0) {
        ioTag.textContent = `${baseMode} · Unprobed`;
      } else {
        ioTag.textContent = c.mode === "stereo"
          ? `${baseMode} · ${activeDetectedChannelCount}-Ch`
          : `${baseMode} · ${activeDetectedChannelCount}-Ch (${formatStripCodeLabel(c.ch1InputSource, "None")} / ${formatStripCodeLabel(c.ch2InputSource, "None")})`;
      }
    }
    renderInputChannelSelectors();
    renderLivePinDetectionUi(true);
    if (syncRotaryVisualsImpl) syncRotaryVisualsImpl();
    applyConfigToGraph();
    drawEqAndSpectrum();
    drawChannelProcCanvas();
  }

  function renderPresetOptions(selectedId) {
    const sel = $("lsPresetSelect");
    const delBtn = $("lsDeletePresetBtn");
    if (!sel) return;
    sel.innerHTML = "";
    for (const p of presets) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.isBuiltIn ? `${p.name} (Built-in)` : `${p.name} (Custom)`;
      sel.appendChild(opt);
    }
    if (selectedId && presets.some((p) => p.id === selectedId)) {
      sel.value = selectedId;
    }
    const chosen = presets.find((p) => p.id === sel.value);
    if (delBtn) {
      delBtn.disabled = !chosen || chosen.isBuiltIn;
    }
  }

  async function probeBrowserDeviceChannels(deviceId, labelHint) {
    if (audioCtx && activeSourceMode === "device" && activeHardwareCaptureFormat) {
      const nCh = Math.max(1, Number(activeHardwareCaptureFormat.channelCount) || 1);
      const clean = cleanHardwareDeviceLabel(activeHardwareCaptureFormat.deviceName || labelHint);
      activeDetectedChannelCount = nCh;
      activeDetectedDeviceName = clean;
      activeDetectedDriverName = activeHardwareCaptureFormat.driver || "Browser WASAPI (Shared)";
      activeChannelCatalog = buildDetectedChannelCatalog(clean, nCh);
      reconcileRoutingWithCatalog(activeChannelCatalog);
      renderInputChannelSelectors();
      emitHardwareCatalogChanged();
      renderLivePinDetectionUi(true);
      return nCh;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return 0;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          channelCount: { ideal: 8 },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      });
      const trk = stream.getAudioTracks()[0];
      const settings = trk && typeof trk.getSettings === "function" ? trk.getSettings() : {};
      const chCount = Math.max(1, Number(settings.channelCount) || 1);
      const realLabel = (trk && trk.label) || labelHint || "Audio Input";
      stream.getTracks().forEach((t) => t.stop());
      // The probe can finish after the engine was started from a test file or the bridge: their channels
      // stand. (It used to overwrite them, so a stereo test file recorded a silent CH2 when the laptop's
      // default input is a mono device.)
      if (audioCtx && activeSourceMode !== "device") return chCount;

      const clean = cleanHardwareDeviceLabel(realLabel);
      activeDetectedChannelCount = chCount;
      activeDetectedDeviceName = clean;
      activeDetectedDriverName = "Browser WASAPI (Shared)";
      activeChannelCatalog = buildDetectedChannelCatalog(clean, chCount);
      reconcileRoutingWithCatalog(activeChannelCatalog);
      renderInputChannelSelectors();
      emitHardwareCatalogChanged();
      renderLivePinDetectionUi(true);
      return chCount;
    } catch (_) {
      return 0;
    }
  }

  async function refreshAudioDevices(requestPermission) {
    if (!window.isSecureContext) {
      showStudioMessage("Audio capture requires http://localhost:5000 or HTTPS.", true);
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      showStudioMessage("Browser media device API unavailable. Open over HTTPS or localhost.", true);
      return;
    }
    try {
      if (requestPermission === true && navigator.mediaDevices.getUserMedia) {
        const temp = await navigator.mediaDevices.getUserMedia({ audio: true });
        temp.getTracks().forEach((t) => t.stop());
      }

      const list = await navigator.mediaDevices.enumerateDevices();
      const inSel = $("lsAudioInputSelect");
      const outSel = $("lsMonitorOutputSelect");
      const prevIn = inSel ? inSel.value : "";
      const prevOut = outSel ? outSel.value : "";

      const backendSel = $("lsCaptureBackendSelect");
      if (inSel && (!backendSel || backendSel.value !== "asio" || activeBridgeDevices.length === 0)) {
        inSel.innerHTML = "";
        const inputs = list.filter((d) => d.kind === "audioinput");
        const needsPermission =
          inputs.length > 0 && inputs.every((d) => !d.label && !d.deviceId);
        if (inputs.length === 0 || needsPermission) {
          const opt = document.createElement("option");
          opt.value = "";
          opt.textContent = needsPermission
            ? "Click 'Refresh' to allow audio access & probe channels"
            : "No audio inputs detected (plug in interface and click Refresh)";
          inSel.appendChild(opt);
          activeDetectedChannelCount = 0;
          activeChannelCatalog = [];
          renderInputChannelSelectors();
          emitHardwareCatalogChanged();
          renderLivePinDetectionUi(true);
        } else {
          inputs.forEach((d, idx) => {
            const opt = document.createElement("option");
            opt.value = d.deviceId;
            opt.textContent = d.label || `Audio Input ${idx + 1}`;
            inSel.appendChild(opt);
          });
          if (prevIn && inputs.some((d) => d.deviceId === prevIn)) {
            inSel.value = prevIn;
          }
          const selTxt = inSel.options[inSel.selectedIndex] ? inSel.options[inSel.selectedIndex].textContent : "";
          const hasLabelAccess = inputs.some((d) => Boolean(d.deviceId && d.label));
          if (hasLabelAccess) {
            await probeBrowserDeviceChannels(inSel.value, selTxt);
          } else {
            activeDetectedChannelCount = 0;
            activeChannelCatalog = [];
            renderInputChannelSelectors();
            emitHardwareCatalogChanged();
            renderLivePinDetectionUi(true);
          }
        }
      } else if (inSel && backendSel && backendSel.value === "asio" && activeBridgeDevices.length > 0) {
        populateBridgeDevicesDropdown(activeBridgeDevices, preferredBridgeDeviceId || undefined);
      }

      if (outSel) {
        outSel.innerHTML = "";
        const defaultOpt = document.createElement("option");
        defaultOpt.value = "";
        defaultOpt.textContent = "System Default Earphones / Output";
        outSel.appendChild(defaultOpt);
        const outputs = list.filter((d) => d.kind === "audiooutput");
        outputs.forEach((d, idx) => {
          if (!d.deviceId || d.deviceId === "default") return;
          const opt = document.createElement("option");
          opt.value = d.deviceId;
          opt.textContent = d.label || `Audio Output ${idx + 1}`;
          outSel.appendChild(opt);
        });
        if (prevOut && outputs.some((d) => d.deviceId === prevOut)) {
          outSel.value = prevOut;
        }
      }
      if (requestPermission === true) {
        showStudioMessage("Audio devices refreshed successfully!", false);
      }
    } catch (err) {
      showStudioMessage("Could not access audio interfaces: " + err.message, true);
    }
  }

  function updateGrBar(compNode, barId, valId) {
    const bar = $(barId);
    const val = $(valId);
    if (!compNode || !bar || !val) return;
    const grDb = Math.min(0, Number(compNode.reduction) || 0);
    const pct = Math.max(0, Math.min(100, (Math.abs(grDb) / 18) * 100));
    setStyle(bar, "width", `${pct.toFixed(1)}%`);
    setText(val, `${grDb.toFixed(1)} dB`);
  }

  let spectrumBins = null;
  function drawEqAndSpectrum() {
    const canvas = $("lsEqSpectrumCanvas");
    if (!canvas) return;
    const pal = getStudioPalette();
    const { ctx, w, h } = prepareHiDpiCanvas(canvas, 820, 204);

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.canvasBg;
    ctx.fillRect(0, 0, w, h);

    const minF = 20;
    const maxF = 18000;
    const logRange = Math.log10(maxF / minF);
    const freqToX = (f) => (Math.log10(Math.max(minF, Math.min(maxF, f)) / minF) / logRange) * w;

    // Subtle Studio Gain Gridlines (+12, +6, 0, -6, -12 dB)
    ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    [
      { db: 12, label: "+12" },
      { db: 6, label: "+6" },
      { db: 0, label: "0 dB" },
      { db: -6, label: "-6" },
      { db: -12, label: "-12" }
    ].forEach((row) => {
      const y = Math.round(h * 0.5 - (row.db / 15) * (h * 0.39)) + 0.5;
      ctx.strokeStyle = row.db === 0 ? pal.gridZero : pal.grid;
      ctx.lineWidth = row.db === 0 ? 1.15 : 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      ctx.fillStyle = row.db === 0 ? pal.textSecondary : pal.textMuted;
      ctx.fillText(row.label, 6, y - 4);
    });

    // Full Decade & Octave Frequency Markers (30 Hz - 16 kHz)
    [30, 60, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].forEach((f) => {
      const x = Math.round(freqToX(f)) + 0.5;
      ctx.strokeStyle = pal.grid;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillStyle = pal.textMuted;
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, h - 5);
    });

    // Live FFT Spectrum Analyzer (Smooth Cyan Fill + Trace)
    if (nodes && nodes.masterAnalyser && audioCtx) {
      const analyser = nodes.masterAnalyser;
      const binCount = analyser.frequencyBinCount;
      if (!spectrumBins || spectrumBins.length !== binCount) spectrumBins = new Uint8Array(binCount);
      const freqBins = spectrumBins;
      analyser.getByteFrequencyData(freqBins);
      const nyquist = (audioCtx.sampleRate || 48000) / 2;

      const bars = 88;
      const specPts = [];
      for (let b = 0; b <= bars; b += 1) {
        const f0 = minF * Math.pow(maxF / minF, b / bars);
        const f1 = minF * Math.pow(maxF / minF, (b + 1) / bars);
        const idx0 = Math.max(0, Math.floor((f0 / nyquist) * binCount));
        const idx1 = Math.min(binCount - 1, Math.max(idx0, Math.floor((f1 / nyquist) * binCount)));
        let maxVal = 0;
        for (let k = idx0; k <= idx1; k += 1) {
          if (freqBins[k] > maxVal) maxVal = freqBins[k];
        }
        const y = h - 14 - (maxVal / 255) * (h - 24);
        specPts.push({ x: (b / bars) * w, y });
      }
      if (specPts.length > 1) {
        const specColor = pal.cyan || pal.accentSecondary || "#22d3ee";
        const rtaGrad = ctx.createLinearGradient(0, h, 0, 12);
        rtaGrad.addColorStop(0, colorWithAlpha(specColor, 0.04));
        rtaGrad.addColorStop(0.6, colorWithAlpha(specColor, 0.16));
        rtaGrad.addColorStop(1, colorWithAlpha(specColor, 0.34));
        ctx.beginPath();
        ctx.moveTo(0, h);
        specPts.forEach((p) => ctx.lineTo(p.x, p.y));
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fillStyle = rtaGrad;
        ctx.fill();

        ctx.beginPath();
        specPts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.strokeStyle = colorWithAlpha(specColor, 0.6);
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }
    }

    // Parametric 5-Band EQ Curve (Violet-to-Cyan Gradient Stroke + Halo Nodes)
    if (window.LiveStreamDsp && typeof window.LiveStreamDsp.computeEqCurvePoints === "function") {
      const pts = window.LiveStreamDsp.computeEqCurvePoints(activeConfig.master);
      const isBypassed = Boolean(activeConfig.master && activeConfig.master.bypass);
      const xy = pts.map((pt) => {
        const x = freqToX(pt.freq);
        const clampedDb = Math.max(-15, Math.min(15, pt.db));
        const y = h * 0.5 - (clampedDb / 15) * (h * 0.39);
        return { x, y };
      });

      const strokeGrad = ctx.createLinearGradient(0, 0, w, 0);
      strokeGrad.addColorStop(0, pal.accent || "#8b5cf6");
      strokeGrad.addColorStop(0.65, pal.accent || "#a855f7");
      strokeGrad.addColorStop(1, pal.cyan || "#22d3ee");

      if (xy.length > 0 && !isBypassed) {
        const grad = ctx.createLinearGradient(0, 0, 0, h);
        grad.addColorStop(0, colorWithAlpha(pal.accent, 0.28));
        grad.addColorStop(0.55, colorWithAlpha(pal.cyan || pal.accent, 0.09));
        grad.addColorStop(1, colorWithAlpha(pal.accent, 0.01));
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(xy[0].x, h * 0.5);
        xy.forEach((p) => ctx.lineTo(p.x, p.y));
        ctx.lineTo(xy[xy.length - 1].x, h * 0.5);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.restore();
      }

      ctx.save();
      ctx.beginPath();
      xy.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      if (isBypassed) {
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = pal.textMuted;
      } else {
        ctx.strokeStyle = strokeGrad;
        ctx.shadowColor = colorWithAlpha(pal.accent, 0.42);
        ctx.shadowBlur = 8;
      }
      ctx.lineWidth = 2.4;
      ctx.stroke();
      ctx.restore();

      const m = activeConfig.master || {};
      [
        { freq: 80, val: isBypassed ? 0 : Number(m.b80) || 0 },
        { freq: 250, val: isBypassed ? 0 : Number(m.b250) || 0 },
        { freq: 1000, val: isBypassed ? 0 : Number(m.b1k) || 0 },
        { freq: 3500, val: isBypassed ? 0 : Number(m.b3k5) || 0 },
        { freq: 10000, val: isBypassed ? 0 : Number(m.b10k) || 0 }
      ].forEach((b) => {
        const x = freqToX(b.freq);
        const y = h * 0.5 - (Math.max(-15, Math.min(15, b.val)) / 15) * (h * 0.39);
        ctx.beginPath();
        ctx.arc(x, y, 6.8, 0, Math.PI * 2);
        ctx.fillStyle = isBypassed ? "transparent" : colorWithAlpha(pal.accent, 0.2);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 4.1, 0, Math.PI * 2);
        ctx.fillStyle = isBypassed ? pal.textMuted : "#ffffff";
        ctx.fill();
        ctx.strokeStyle = isBypassed ? pal.canvasBg : (pal.accent || "#8b5cf6");
        ctx.lineWidth = 1.8;
        ctx.stroke();
      });
    }
  }

  function drawMiniChannelCurve(canvas, isVocal, strokeColor) {
    if (!canvas || typeof canvas.getContext !== "function") return;
    const pal = getStudioPalette();
    const { ctx, w, h } = prepareHiDpiCanvas(canvas, 180, 72);
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.canvasBg;
    ctx.fillRect(0, 0, w, h);

    // Subtle reference grid
    ctx.strokeStyle = pal.grid;
    ctx.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach((f) => {
      const y = Math.round(h * f) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    });
    const zeroY = Math.round(h * 0.52) + 0.5;
    ctx.strokeStyle = pal.gridZero;
    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    ctx.lineTo(w, zeroY);
    ctx.stroke();

    const chCfg = isVocal ? activeConfig.vocal || {} : activeConfig.inst || {};
    const minF = 30;
    const maxF = 16000;
    const logRange = Math.log10(maxF / minF);
    const freqToX = (f) => (Math.log10(Math.max(minF, Math.min(maxF, f)) / minF) / logRange) * w;
    const freqs = [];
    for (let i = 0; i <= 40; i++) {
      freqs.push(minF * Math.pow(maxF / minF, i / 40));
    }
    const curvePts =
      window.LiveStreamDsp && typeof window.LiveStreamDsp.computeChannelEqCurvePoints === "function"
        ? window.LiveStreamDsp.computeChannelEqCurvePoints(chCfg, { isVocal, freqs, dynamicDeessGrDb: 0 })
        : freqs.map((f) => ({ freq: f, db: 0 }));

    const pts = curvePts.map((pt) => {
      const clampedDb = Math.max(-14, Math.min(12, pt.db));
      return {
        freq: pt.freq,
        x: freqToX(pt.freq),
        y: zeroY - (clampedDb / 15) * (h * 0.36)
      };
    });

    const isEqBypass = Boolean(chCfg.eqBypass);
    if (!isEqBypass && pts.length > 1) {
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, colorWithAlpha(strokeColor, 0.32));
      grad.addColorStop(1, colorWithAlpha(strokeColor, 0.02));
      ctx.beginPath();
      ctx.moveTo(pts[0].x, h);
      pts.forEach((p) => ctx.lineTo(p.x, p.y));
      ctx.lineTo(pts[pts.length - 1].x, h);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
    }

    ctx.save();
    ctx.beginPath();
    pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.strokeStyle = isEqBypass ? pal.textMuted : strokeColor;
    ctx.lineWidth = 1.9;
    ctx.stroke();

    const lowFreq = Number(chCfg.lowFreq) || (isVocal ? 220 : 90);
    const midFreq = Number(chCfg.midFreq) || (isVocal ? 3200 : 450);
    const highFreq = Number(chCfg.highFreq) || (isVocal ? 9000 : 4500);
    [lowFreq, midFreq, highFreq].forEach((bf) => {
      const nearest = pts.reduce((best, p) => (Math.abs(p.freq - bf) < Math.abs(best.freq - bf) ? p : best), pts[0]);
      ctx.beginPath();
      ctx.arc(nearest.x, nearest.y, 2.7, 0, Math.PI * 2);
      ctx.fillStyle = isEqBypass ? pal.textMuted : "#ffffff";
      ctx.fill();
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1.3;
      ctx.stroke();
    });
    ctx.restore();
  }

  function drawChannelProcCanvas() {
    const vMini = $("lsVocalMiniCurveCanvas");
    const iMini = $("lsInstMiniCurveCanvas");
    const canvas = $("lsChannelProcCanvas");
    if (!vMini && !iMini && !canvas) return;
    const pal = getStudioPalette();
    drawMiniChannelCurve(vMini, true, pal.gold || "#f5b942");
    drawMiniChannelCurve(iMini, false, pal.instWave || pal.cyan || "#a78bfa");

    if (!canvas || typeof canvas.getContext !== "function") return;
    const { ctx, w, h } = prepareHiDpiCanvas(canvas, 420, 116);

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.canvasBg;
    ctx.fillRect(0, 0, w, h);

    if (activeProcTab === "reverb") {
      const rev = activeConfig.reverb || { wet: 14, decay: 1.4 };
      const wetNorm = Math.max(0, Math.min(1, Number(rev.wet || 0) / 100));
      const decay = Math.max(0.4, Math.min(3.5, Number(rev.decay || 1.4)));
      const preDelaySec = Math.max(0, Number(rev.preDelayMs || 0)) / 1000;
      const maxSec = 3.2;

      ctx.font = "600 9px ui-monospace, SFMono-Regular, Menlo, monospace";
      [0.5, 1.0, 1.5, 2.0, 2.5, 3.0].forEach((sec) => {
        const x = Math.round((sec / maxSec) * w) + 0.5;
        ctx.strokeStyle = pal.grid;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
        ctx.fillStyle = pal.textMuted;
        ctx.fillText(`${sec}s`, x + 3, h - 5);
      });

      ctx.strokeStyle = pal.gridZero;
      ctx.beginPath();
      ctx.moveTo(0, h - 18.5);
      ctx.lineTo(w, h - 18.5);
      ctx.stroke();

      const steps = 72;
      const baseLine = h - 18;
      const peakH = (h - 32) * Math.max(0.22, wetNorm * 1.55);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(0, baseLine);
      for (let i = 0; i <= steps; i++) {
        const t = (i / steps) * maxSec;
        const env = t < preDelaySec ? 0.08 : Math.exp(-3.6 * ((t - preDelaySec) / decay));
        const y = baseLine - Math.min(h - 26, env * peakH);
        ctx.lineTo((i / steps) * w, y);
      }
      ctx.lineTo(w, baseLine);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 12, 0, baseLine);
      grad.addColorStop(0, colorWithAlpha(pal.accent, 0.34));
      grad.addColorStop(1, colorWithAlpha(pal.accent, 0.02));
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const t = (i / steps) * maxSec;
        const env = t < preDelaySec ? 0.08 : Math.exp(-3.6 * ((t - preDelaySec) / decay));
        const y = baseLine - Math.min(h - 26, env * peakH);
        if (i === 0) ctx.moveTo(0, y);
        else ctx.lineTo((i / steps) * w, y);
      }
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();

      const irTag = customReverbIrBuffer ? `CUSTOM IR: ${customReverbIrName}` : `RT60 ${decay.toFixed(1)}s · DAMP ${Math.round(Number(rev.toneHz || 7600) / 100) / 10}k · W ${rev.stereoWidth || 110}%`;
      ctx.fillStyle = pal.textSecondary;
      ctx.fillText(irTag, 8, 14);
      return;
    }

    const isVocal = activeProcTab === "vocal";
    const chCfg = isVocal ? activeConfig.vocal || {} : activeConfig.inst || {};
    const chDspM = isVocal ? vocalDspMeters : instDspMeters;
    // channel identities: CH1 vocals gold, CH2 instruments violet
    const strokeAccent = isVocal ? (pal.gold || pal.accentSecondary) : (pal.instWave || pal.accent);
    const subTab = activeChSubTabs[isVocal ? "vocal" : "inst"] || "eq";

    // Draw true Dynamics Transfer Curve when inspecting Dynamics tab
    if (subTab === "dyn") {
      const thr = Number(chCfg.compThreshDb ?? (isVocal ? -18 : -16));
      const ratio = chCfg.comp ? Math.max(1, Number(chCfg.compRatio ?? (isVocal ? 3.5 : 2.5))) : 1;
      const gThr = Number(chCfg.gateThreshDb ?? (isVocal ? -50 : -54));
      const gFloor = Number(chCfg.gateRangeDb ?? (isVocal ? -14 : -12));
      const padL = 26;
      const padB = 16;
      const pw = w - padL - 12;
      const ph = h - padB - 14;
      const dbToX = (db) => padL + ((db + 60) / 60) * pw;
      const dbToY = (db) => 8 + (1 - (db + 60) / 60) * ph;

      ctx.font = "600 9px ui-monospace, SFMono-Regular, Menlo, monospace";
      [-48, -36, -24, -12, 0].forEach((db) => {
        const x = Math.round(dbToX(db)) + 0.5;
        const y = Math.round(dbToY(db)) + 0.5;
        ctx.strokeStyle = pal.grid;
        ctx.beginPath(); ctx.moveTo(x, 6); ctx.lineTo(x, h - padB); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - 8, y); ctx.stroke();
        ctx.fillStyle = pal.textMuted;
        ctx.fillText(String(db), 3, y + 3);
        ctx.fillText(String(db), x - 8, h - 4);
      });

      // Unity 1:1 line
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = pal.gridZero;
      ctx.beginPath();
      ctx.moveTo(dbToX(-60), dbToY(-60));
      ctx.lineTo(dbToX(0), dbToY(0));
      ctx.stroke();
      ctx.restore();

      // Transfer curve including Gate & Comp
      ctx.save();
      ctx.beginPath();
      for (let inDb = -60; inDb <= 0; inDb += 1) {
        let outDb = inDb;
        if (chCfg.gate && inDb < gThr) {
          outDb = Math.max(-60, inDb + gFloor);
        }
        if (chCfg.comp && outDb > thr) {
          outDb = thr + (outDb - thr) / ratio;
        }
        const x = dbToX(inDb);
        const y = dbToY(outDb);
        if (inDb === -60) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strokeAccent;
      ctx.lineWidth = 2.2;
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = pal.textSecondary;
      const dsTag = isVocal ? ` · DE-ESS ${chDspM.deesserGrDb < -0.05 ? chDspM.deesserGrDb.toFixed(1) : "0.0"} dB` : "";
      ctx.fillText(
        `COMP ${chCfg.comp ? `${thr}dB ${ratio.toFixed(1)}:1` : "OFF"} (GR ${chDspM.compGrDb.toFixed(1)}dB)${dsTag}`,
        padL + 6,
        14
      );
      return;
    }

    const minF = 20;
    const maxF = 18000;
    const logRange = Math.log10(maxF / minF);
    const freqToX = (f) => (Math.log10(Math.max(minF, Math.min(maxF, f)) / minF) / logRange) * w;

    ctx.font = "600 9px ui-monospace, SFMono-Regular, Menlo, monospace";
    [12, 0, -12].forEach((db) => {
      const y = Math.round(h * 0.5 - (db / 16) * (h * 0.38)) + 0.5;
      ctx.strokeStyle = db === 0 ? pal.gridZero : pal.grid;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    });
    [60, 250, 1000, 4000, 10000].forEach((f) => {
      const x = Math.round(freqToX(f)) + 0.5;
      ctx.strokeStyle = pal.grid;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillStyle = pal.textMuted;
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, h - 4);
    });

    const freqs = [];
    for (let i = 0; i <= 72; i++) {
      freqs.push(minF * Math.pow(maxF / minF, i / 72));
    }
    const curvePts =
      window.LiveStreamDsp && typeof window.LiveStreamDsp.computeChannelEqCurvePoints === "function"
        ? window.LiveStreamDsp.computeChannelEqCurvePoints(chCfg, {
          isVocal,
          freqs,
          dynamicDeessGrDb: isVocal ? chDspM.deesserGrDb : 0
        })
        : freqs.map((f) => ({ freq: f, db: 0 }));

    const pts = curvePts.map((pt) => {
      const clampedDb = Math.max(-16, Math.min(14, pt.db));
      return {
        freq: pt.freq,
        x: freqToX(pt.freq),
        y: h * 0.5 - (clampedDb / 16) * (h * 0.38)
      };
    });

    const isEqBypass = Boolean(chCfg.eqBypass);
    if (!isEqBypass) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(pts[0].x, h * 0.5);
      pts.forEach((p) => ctx.lineTo(p.x, p.y));
      ctx.lineTo(pts[pts.length - 1].x, h * 0.5);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, colorWithAlpha(strokeAccent, 0.28));
      grad.addColorStop(1, colorWithAlpha(strokeAccent, 0.02));
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();
    }

    ctx.save();
    ctx.beginPath();
    pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    if (isEqBypass) {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = pal.textMuted;
    } else {
      ctx.strokeStyle = strokeAccent;
    }
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();

    const lowFreq = Number(chCfg.lowFreq) || (isVocal ? 220 : 90);
    const midFreq = Number(chCfg.midFreq) || (isVocal ? 3200 : 450);
    const highFreq = Number(chCfg.highFreq) || (isVocal ? 9000 : 4500);
    [lowFreq, midFreq, highFreq].forEach((bf) => {
      const nearest = pts.reduce((best, p) => (Math.abs(p.freq - bf) < Math.abs(best.freq - bf) ? p : best), pts[0]);
      ctx.beginPath();
      ctx.arc(freqToX(bf), nearest.y, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = isEqBypass ? pal.textMuted : strokeAccent;
      ctx.fill();
      ctx.strokeStyle = pal.canvasBg;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    });

    ctx.fillStyle = pal.textSecondary;
    ctx.fillText(
      isEqBypass
        ? "CHANNEL EQ BYPASSED"
        : isVocal
          ? `HPF ${chCfg.hpf}Hz (${chCfg.hpfSlope || 12}dB) · MID ${Math.round(midFreq)}Hz · DE-ESS ${chDspM.deesserGrDb < -0.05 ? chDspM.deesserGrDb.toFixed(1) : "0.0"}dB`
          : `HPF ${chCfg.hpf}Hz (${chCfg.hpfSlope || 12}dB) · MID ${Math.round(midFreq)}Hz · SEND ${chCfg.reverbSend ?? 65}%`,
      6,
      13
    );
  }

  // ---- Live meters (audit P7.4) ----
  // 30 times a second while the live console shows (it ran at the display's rate, 60 to 144 times a second, also on
  // the DAW tab). On the DAW tab only the input pins are measured, 4 times a second, and only while the DAW's
  // Detect listens to them. The bars move by transform, and a value is written only when it changes.
  const METER_FRAME_MS = 1000 / 30;
  const METER_HIDDEN_FRAME_MS = 250;
  let lastMeterFrameAt = 0;
  const analyserFloatScratch = new WeakMap();

  function analyserFloats(analyser) {
    let buf = analyserFloatScratch.get(analyser);
    if (!buf || buf.length !== analyser.fftSize) {
      buf = new Float32Array(analyser.fftSize);
      analyserFloatScratch.set(analyser, buf);
    }
    return buf;
  }

  function livePaneShown() {
    const pane = $("lsTabLivePane");
    return !pane || pane.style.display !== "none";
  }

  // A level bar: the fill is the unlit part of the lit scale (over its top, or its right end), shrunk as the
  // level rises.
  function setMeterLevel(fillEl, pct) {
    if (!fillEl) return;
    const k = (1 - Math.max(0, Math.min(100, Number(pct) || 0)) / 100).toFixed(3);
    setStyle(fillEl, "transform", fillEl.dataset.meterOrient === "vertical" ? `scaleY(${k})` : `scaleX(${k})`);
  }

  // Silent bars once the engine stops (they stayed at the last level).
  function resetLiveMeters() {
    ["lsInstMeterFill", "lsVocalMeterFill", "lsReverbMeterFill", "lsMasterMeterFill", "lsMasterMeterFillR",
      "lsConsoleMasterMeterL", "lsConsoleMasterMeterR"].forEach((id) => setMeterLevel($(id), 0));
  }

  // The input pins before routing (the engine captures from a device or a file): levels, noise floors, which
  // pins carry signal, whether two carry the same. steps: how many 60 Hz frames since the last call, so the
  // floors follow at the same speed whatever the rate.
  function measureInputPins(steps, render) {
    const kFall = 1 - Math.pow(1 - 0.35, steps);
    const kRise = 1 - Math.pow(1 - 0.04, steps);
    if (Array.isArray(nodes.rawPinAnalysers) && nodes.rawPinAnalysers.length > 0 && activeSourceMode !== "asio") {
      const peaks = [];
      const rmsList = [];
      const floors = [];
      const snrs = [];
      const activePins = [];
      let dot01 = 0;
      let e0 = 0;
      let e1 = 0;
      const ch0Samples = nodes.rawPinAnalysers.length >= 2 ? pinCh0Scratch : null;
      for (let p = 0; p < nodes.rawPinAnalysers.length; p++) {
        const an = nodes.rawPinAnalysers[p];
        an.getFloatTimeDomainData(pinFloatScratch);
        if (p === 0 && ch0Samples) ch0Samples.set(pinFloatScratch);
        let pk = 0;
        let sq = 0;
        for (let i = 0; i < pinFloatScratch.length; i++) {
          const s = pinFloatScratch[i];
          const a = s < 0 ? -s : s;
          if (a > pk) pk = a;
          sq += s * s;
          if (p === 1 && ch0Samples) {
            const s0 = ch0Samples[i];
            dot01 += s0 * s;
            e0 += s0 * s0;
            e1 += s * s;
          }
        }
        const rms = Math.sqrt(sq / pinFloatScratch.length);
        const pDb = pk > 1e-5 ? Number((20 * Math.log10(pk)).toFixed(1)) : -96;
        const rDb = rms > 1e-5 ? Number((20 * Math.log10(rms)).toFixed(1)) : -96;
        let curFl = pinNoiseFloorsDb[p];
        if (curFl == null) curFl = Math.max(-90, Math.min(-28, rDb > -92 ? rDb : -72));
        else if (rDb < curFl) curFl = curFl + kFall * (Math.max(-90, rDb) - curFl);
        else if ((pDb - rDb) < 6.5 && rDb < -28) curFl = curFl + kRise * (rDb - curFl);
        curFl = Math.max(-90, Math.min(-28, curFl));
        pinNoiseFloorsDb[p] = curFl;
        const floorVal = Number(curFl.toFixed(1));
        const snr = Number((pDb - floorVal).toFixed(1));
        peaks.push(pDb);
        rmsList.push(rDb);
        floors.push(floorVal);
        snrs.push(snr);
        if (pDb > -45 && (snr >= 9 || pDb >= -24)) activePins.push(p);
      }
      const corr01 = (e0 > 1e-9 && e1 > 1e-9) ? Number((dot01 / Math.sqrt(e0 * e1)).toFixed(3)) : 0;
      const duplicatedMono = peaks.length >= 2 && corr01 > 0.97 && Math.abs(peaks[0] - peaks[1]) < 1.2 && peaks[0] > -55;
      livePinLevels.channels = peaks.length;
      livePinLevels.peaksDb = peaks;
      livePinLevels.rmsDb = rmsList;
      livePinLevels.noiseFloorsDb = floors;
      livePinLevels.snrDb = snrs;
      livePinLevels.activePins = activePins;
      livePinLevels.corr01 = corr01;
      livePinLevels.duplicatedMono = duplicatedMono;
      livePinLevels.standby = false;
      livePinLevels.updatedAt = Date.now();
      evaluateInputLearnSample();
      if (render) renderLivePinDetectionUi(false);
    }
  }

  function updateMetersLoop() {
    if (!nodes || !audioCtx) return;
    meterRaf = window.requestAnimationFrame(updateMetersLoop);
    const now = performance.now();
    const shown = livePaneShown();
    const dt = now - lastMeterFrameAt;
    if (dt < (shown ? METER_FRAME_MS - 2 : METER_HIDDEN_FRAME_MS)) return;
    lastMeterFrameAt = now;
    const steps = Math.max(1, Math.min(15, dt / (1000 / 60)));
    if (!shown) {
      if (inputLearnState) measureInputPins(steps, false);
      return;
    }

    function measurePeakRms(analyser, fillEl, clipEl, peakTextEl, rmsTextEl) {
      if (!analyser) return null;
      const arr = analyserFloats(analyser);
      analyser.getFloatTimeDomainData(arr);
      const m = Meters.measureBlock(arr);
      const pct = Meters.meterPercent(m.peakDb);
      setMeterLevel(fillEl, pct);
      setText(peakTextEl, Meters.formatMeterDb(m.peakDb));
      setText(rmsTextEl, Meters.formatMeterDb(m.rmsDb));
      if (clipEl) clipEl.classList.toggle("is-clipping", m.clipping);
      return pct;
    }

    function applyGrReadout(grDb, barId, valId) {
      const clamped = Meters.clampGainReduction(grDb);
      setStyle($(barId), "width", `${Meters.gainReductionPercent(clamped).toFixed(1)}%`);
      setText($(valId), `${clamped.toFixed(1)} dB`);
    }

    measurePeakRms(nodes.instAnalyser, $("lsInstMeterFill"), $("lsInstClip"), $("lsInstPeakVal"), $("lsInstRmsVal"));
    measurePeakRms(nodes.vocalAnalyser, $("lsVocalMeterFill"), $("lsVocalClip"), $("lsVocalPeakVal"), $("lsVocalRmsVal"));
    if (nodes.reverbAnalyser) {
      measurePeakRms(nodes.reverbAnalyser, $("lsReverbMeterFill"), null, null, null);
    }

    measureInputPins(steps, true);

    // Master Stereo L/R + BS.1770-4 True-Peak & Short-Term LUFS from bp-pcm-capture
    if (masterTelem.kwRing.length > 0) {
      const dbL = masterTelem.peakL > 0.00001 ? 20 * Math.log10(masterTelem.peakL) : -60;
      const dbR = masterTelem.peakR > 0.00001 ? 20 * Math.log10(masterTelem.peakR) : -60;
      const pctL = Math.max(0, Math.min(100, ((dbL + 54) / 54) * 100));
      const pctR = Math.max(0, Math.min(100, ((dbR + 54) / 54) * 100));
      setMeterLevel($("lsMasterMeterFill"), pctL);
      setMeterLevel($("lsMasterMeterFillR"), pctR);

      const tpDb = masterTelem.truePeak > 0.00001 ? 20 * Math.log10(masterTelem.truePeak) : -60;
      setText($("lsMasterPeakVal"), tpDb <= -59.5 ? "-∞ dBTP" : `${tpDb.toFixed(1)} dBTP`);
      const rmsSt = Math.sqrt(0.5 * (masterTelem.rmsL * masterTelem.rmsL + masterTelem.rmsR * masterTelem.rmsR));
      const rmsDb = rmsSt > 0.00001 ? 20 * Math.log10(rmsSt) : -60;
      setText($("lsMasterRmsVal"), rmsDb <= -59.5 ? "-∞ dB" : `${rmsDb.toFixed(1)} dB`);
      setText($("lsMasterLufsVal"), Number.isFinite(masterTelem.shortTermLufs) && masterTelem.shortTermLufs > -70
        ? `${masterTelem.shortTermLufs.toFixed(1)} LUFS`
        : "-∞ LUFS");
      if ($("lsMasterClip")) {
        $("lsMasterClip").classList.toggle("is-clipping", tpDb >= -0.2);
      }
      setMeterLevel($("lsConsoleMasterMeterL"), pctL);
      setMeterLevel($("lsConsoleMasterMeterR"), pctR);
      setText($("lsConsoleMasterDbVal"), tpDb <= -59.5 ? "-∞ dB" : `${tpDb.toFixed(1)} dB`);
    } else {
      const pct = measurePeakRms(
        nodes.masterAnalyser,
        $("lsMasterMeterFill"),
        $("lsMasterClip"),
        $("lsMasterPeakVal"),
        $("lsMasterRmsVal")
      );
      if (pct != null) {
        setMeterLevel($("lsMasterMeterFillR"), pct);
        setMeterLevel($("lsConsoleMasterMeterL"), pct);
        setMeterLevel($("lsConsoleMasterMeterR"), pct);
      }
    }

    if (nodes.vocalProDspNode) {
      applyGrReadout(vocalDspMeters.compGrDb, "lsVocalGrBar", "lsVocalGrVal");
      applyGrReadout(vocalDspMeters.deesserGrDb, "lsVocalDeessGrBar", "lsVocalDeessGrVal");
      setText($("lsVocalGateGrVal"), `${Math.min(0, vocalDspMeters.gateGainDb || 0).toFixed(1)} dB`);
    } else {
      updateGrBar(nodes.vocalComp, "lsVocalGrBar", "lsVocalGrVal");
    }

    if (nodes.instProDspNode) {
      applyGrReadout(instDspMeters.compGrDb, "lsInstGrBar", "lsInstGrVal");
      setText($("lsInstGateGrVal"), `${Math.min(0, instDspMeters.gateGainDb || 0).toFixed(1)} dB`);
    } else if (nodes.instComp) {
      updateGrBar(nodes.instComp, "lsInstGrBar", "lsInstGrVal");
    }

    if (nodes.masterProDspNode) {
      applyGrReadout(masterDspMeters.limiterGrDb, "lsLimiterGrBar", "lsLimiterGrVal");
    } else {
      updateGrBar(nodes.limiter, "lsLimiterGrBar", "lsLimiterGrVal");
    }

    if ($("lsMasterGrVal") && $("lsLimiterGrVal")) {
      setText($("lsMasterGrVal"), $("lsLimiterGrVal").textContent);
    }
    drawEqAndSpectrum();
    if (activeProcTab === "vocal" && activeChSubTabs.vocal === "dyn") drawChannelProcCanvas();
    if (activeProcTab === "inst" && activeChSubTabs.inst === "dyn") drawChannelProcCanvas();
  }

  function refreshSoundcheckUi() {
    if (!soundcheckSession || !window.LiveStreamSoundcheck) return;
    soundcheckSession.swapChannels = Boolean(activeConfig.swapChannels);
    soundcheckSession.singleChannelAllowed = Boolean($("lsScSingleOkCheck")?.checked);
    const ready = window.LiveStreamSoundcheck.evaluateReadiness(soundcheckSession, {
      requireDualInput: activeConfig.mode !== "stereo"
    });
    if ($("lsScDeviceName")) $("lsScDeviceName").textContent = soundcheckSession.deviceName || "Audio Input";
    if ($("lsScFormat")) {
      const drv = activeHardwareCaptureFormat && activeHardwareCaptureFormat.driver
        ? activeHardwareCaptureFormat.driver
        : String(soundcheckSession.sourceType || "wasapi").toUpperCase();
      const bitTag = activeHardwareCaptureFormat && activeHardwareCaptureFormat.sampleSizeBits
        ? `${activeHardwareCaptureFormat.sampleSizeBits}-bit in`
        : "Float32 DSP";
      $("lsScFormat").textContent = `${drv} · ${soundcheckSession.sampleRate} Hz · ${soundcheckSession.channelCount} ch (${bitTag})`;
    }
    if ($("lsScConnBadge")) {
      $("lsScConnBadge").textContent = soundcheckSession.connected
        ? "Connected & Streaming"
        : (soundcheckSession.disconnectedReason || "Disconnected");
      $("lsScConnBadge").style.color = soundcheckSession.connected
        ? "var(--studio-success, #22c55e)"
        : "var(--studio-danger, #dc4148)";
    }
    const latest = soundcheckSession.latest || {};
    if ($("lsScCh1Stats")) {
      const p1 = Number.isFinite(latest.vocalPeakDb) && latest.vocalPeakDb > -95 ? `${latest.vocalPeakDb.toFixed(1)}` : "-inf";
      const r1 = Number.isFinite(latest.vocalRmsDb) && latest.vocalRmsDb > -95 ? `${latest.vocalRmsDb.toFixed(1)}` : "-inf";
      const nf1 = Number.isFinite(latest.noiseFloorVocalDb) && latest.noiseFloorVocalDb > -95 ? `${latest.noiseFloorVocalDb.toFixed(1)}` : "--";
      $("lsScCh1Stats").textContent = `In 1 Vocals: Peak ${p1} | RMS ${r1} | Floor ${nf1} dB | Clips ${soundcheckSession.clipCountVocal || 0}`;
    }
    if ($("lsScCh2Stats")) {
      const p2 = Number.isFinite(latest.instPeakDb) && latest.instPeakDb > -95 ? `${latest.instPeakDb.toFixed(1)}` : "-inf";
      const r2 = Number.isFinite(latest.instRmsDb) && latest.instRmsDb > -95 ? `${latest.instRmsDb.toFixed(1)}` : "-inf";
      const nf2 = Number.isFinite(latest.noiseFloorInstDb) && latest.noiseFloorInstDb > -95 ? `${latest.noiseFloorInstDb.toFixed(1)}` : "--";
      $("lsScCh2Stats").textContent = `In 2 Inst: Peak ${p2} | RMS ${r2} | Floor ${nf2} dB | Clips ${soundcheckSession.clipCountInst || 0}`;
    }
    if ($("lsScStage1Btn")) $("lsScStage1Btn").classList.toggle("is-toggled", Boolean(soundcheckSession.stage1Pass));
    if ($("lsScStage2Btn")) $("lsScStage2Btn").classList.toggle("is-toggled", Boolean(soundcheckSession.stage2Pass));
    if ($("lsScStage3Btn")) $("lsScStage3Btn").classList.toggle("is-toggled", Boolean(soundcheckSession.stage3Pass));

    const corr = latest.corr12;
    if ($("lsScCorrBadge")) {
      if (corr === null || corr === undefined) {
        $("lsScCorrBadge").textContent = "Corr: --";
      } else {
        const sep = Math.abs((latest.vocalPeakDb || -96) - (latest.instPeakDb || -96));
        $("lsScCorrBadge").textContent = `Corr: ${corr.toFixed(2)} · Sep ${sep.toFixed(1)} dB`;
      }
    }
    if ($("lsScNoiseBadge")) {
      const nf = latest.noiseFloorVocalDb;
      $("lsScNoiseBadge").textContent = nf > -95 ? `Floor: ${nf.toFixed(1)} dB` : "Floor: -- dB";
    }
    if ($("lsScStatusText")) {
      $("lsScStatusText").textContent = ready.message;
    }
    if ($("lsScSummaryBadge")) {
      const ok = Boolean(ready.ready && ready.severity === "ok");
      $("lsScSummaryBadge").textContent = ok ? "Soundcheck Verified" : (ready.canRecordDualStems ? "Ready (Verify Stages)" : "Soundcheck Alert");
      $("lsScSummaryBadge").classList.toggle("is-verified", ok);
    }
    if ($("lsMonoWarning")) {
      const monoAlert = Boolean(
        soundcheckSession.monoDuplicationDetected &&
        !soundcheckSession.singleChannelAllowed &&
        activeConfig.mode !== "stereo"
      );
      $("lsMonoWarning").style.display = monoAlert ? "block" : "none";
      if (monoAlert) $("lsMonoWarning").textContent = ready.message;
    }
  }

  async function initAudioEngine(requestedMode) {
    const backendSel = $("lsCaptureBackendSelect");
    const defaultBackendMode = backendSel && backendSel.value === "asio" ? "asio" : "device";
    // A running engine keeps its source (the browser input, the bridge or a test file); one that is not running
    // starts on the driver the selector shows. It started on the last source used instead: with the bridge found
    // and selected at load, Start Rec or Go Live without a soundcheck went through the browser, without the
    // bridge's bit-exact stems (audit P7.2b).
    const mode = requestedMode || (audioCtx ? activeSourceMode : defaultBackendMode);
    const requestedRate = Number($("lsHwSampleRateSelect")?.value || 48000);
    const requestedLatencyHint = ($("lsHwBufferSelect")?.value || "interactive");
    if (
      audioCtx &&
      activeSourceMode === mode &&
      ((mode === "device" && mediaStream) ||
        (mode === "asio" && asioSocket && asioSocket.readyState === 1) ||
        (mode === "file" && testFileAudioEl))
    ) {
      if (audioCtx.state === "suspended") await audioCtx.resume();
      if (mode === "file" && testFileAudioEl && testFileAudioEl.paused) {
        await testFileAudioEl.play();
      }
      return;
    }

    if (audioCtx) {
      await releaseAudioEngine();
    }

    if (mode === "asio" && bridgeMonitorSocket) {
      try {
        bridgeMonitorSocket.onclose = null;
        bridgeMonitorSocket.close();
      } catch (_) { }
      bridgeMonitorSocket = null;
    }

    activeSourceMode = mode;
    let hwChannels = 1;
    let hwRate = requestedRate;
    let hwSampleSize = null;
    let deviceLabel = "Audio Interface";
    let driverLabel = "Browser WASAPI (Shared)";

    if (mode === "file") {
      if (!testFileUrl) {
        throw new Error("Please select an audio file (MP3/WAV) first.");
      }
      testFileAudioEl = document.createElement("audio");
      testFileAudioEl.src = testFileUrl;
      testFileAudioEl.loop = Boolean($("lsTestFileLoopCheck")?.checked);
      testFileAudioEl.preload = "auto";
      hwChannels = 2;
      deviceLabel = testFileObj ? testFileObj.name : "Test File";
      driverLabel = "Local File Playback";
      activeDetectedChannelCount = 2;
      activeDetectedDeviceName = deviceLabel;
      activeDetectedDriverName = driverLabel;
      activeChannelCatalog = buildDetectedChannelCatalog(deviceLabel, 2);
      reconcileRoutingWithCatalog(activeChannelCatalog);
      emitHardwareCatalogChanged();
    } else if (mode === "asio") {
      driverLabel = "Local Bridge (ws://127.0.0.1:17940)";
      deviceLabel = "Windows Audio Bridge";
      const wsInfo = await new Promise((resolve, reject) => {
        let settled = false;
        let helloWaitTimer = null;
        const sock = openBridgeInputSocket(BridgeProto.bridgeUrl());
        const connTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { sock.close(); } catch (_) { }
            setBridgeStartButton(false);
            reject(
              new Error(
                "The audio bridge is not running on this laptop (ws://127.0.0.1:17940). Press Start bridge, or run `python scripts/local_asio_bridge.py`."
              )
            );
          }
        }, 3500);
        sock.onopen = () => {
          asioSocket = sock;
          clearTimeout(connTimer);
          sendBridgeCaptureSetup(sock);
          helloWaitTimer = setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve({ sampleRate: requestedRate, channels: 2 });
            }
          }, 700);
        };
        sock.onmessage = (ev) => {
          if (typeof ev.data === "string") {
            try {
              const meta = JSON.parse(ev.data);
              if (meta && meta.type === "bridge-info") {
                if (!settled) {
                  settled = true;
                  clearTimeout(helloWaitTimer);
                  if (meta.standby || Number(meta.channels) === 0) {
                    handleBridgeInfoMeta(meta);
                    try { sock.close(); } catch (_) { }
                    if (asioSocket === sock) asioSocket = null;
                    reject(
                      new Error(
                        "Audio Bridge is in Standby (no external USB/ASIO interface detected). Plug in your interface or pick a Built-in Input from the dropdown."
                      )
                    );
                    return;
                  }
                  resolve({
                    sampleRate: Number(meta.sampleRate) || requestedRate,
                    channels: Number(meta.channels) || 2,
                    meta
                  });
                }
              }
            } catch (_) { }
          }
        };
        sock.onerror = () => {
          if (!settled) {
            settled = true;
            clearTimeout(connTimer);
            clearTimeout(helloWaitTimer);
            setBridgeStartButton(false);
            reject(
              new Error(
                "Could not connect to the audio bridge (ws://127.0.0.1:17940). Press Start bridge (or run `python scripts/local_asio_bridge.py`), or switch to Browser WASAPI."
              )
            );
          }
        };
      });
      hwChannels = wsInfo.channels || 2;
      hwRate = wsInfo.sampleRate || requestedRate;
      if (wsInfo.meta) {
        deviceLabel = wsInfo.meta.deviceName || deviceLabel;
        driverLabel = wsInfo.meta.hostApi || driverLabel;
        handleBridgeInfoMeta(wsInfo.meta);
      }
    } else {
      const inSel = $("lsAudioInputSelect");
      const deviceId = inSel && inSel.value ? inSel.value : undefined;
      deviceLabel = inSel && inSel.options[inSel.selectedIndex] ? inSel.options[inSel.selectedIndex].textContent : "Default Input";

      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { ideal: deviceId } : undefined,
          channelCount: { ideal: 2 },
          sampleRate: { ideal: requestedRate },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      });

      await refreshAudioDevices(false);

      const track = mediaStream.getAudioTracks()[0];
      if (track && track.label) deviceLabel = track.label;
      if (track && typeof track.addEventListener === "function") {
        track.addEventListener("ended", () => {
          if (soundcheckSession && window.LiveStreamSoundcheck) {
            window.LiveStreamSoundcheck.markDisconnected(soundcheckSession, "USB audio interface disconnected");
            refreshSoundcheckUi();
          }
          showStudioMessage("Audio interface disconnected! Reconnect USB cable and re-run Soundcheck.", true);
        });
      }
      const settings = track && typeof track.getSettings === "function" ? track.getSettings() : {};
      hwChannels = Math.max(1, settings.channelCount || 1);
      hwRate = settings.sampleRate || requestedRate;
      hwSampleSize = Number.isFinite(Number(settings.sampleSize)) ? Number(settings.sampleSize) : null;

      const cleanDev = cleanHardwareDeviceLabel(deviceLabel);
      activeDetectedChannelCount = hwChannels;
      activeDetectedDeviceName = cleanDev;
      activeDetectedDriverName = driverLabel;
      activeChannelCatalog = buildDetectedChannelCatalog(cleanDev, hwChannels);
      reconcileRoutingWithCatalog(activeChannelCatalog);
      renderInputChannelSelectors();
      emitHardwareCatalogChanged();
      renderLivePinDetectionUi(true);
    }

    activeHardwareCaptureFormat = {
      driver: driverLabel,
      deviceName: deviceLabel,
      sampleRate: hwRate,
      channelCount: hwChannels,
      sampleSizeBits: hwSampleSize,
      exportBitDepth: Number($("lsDryBitDepthSelect")?.value || 24)
    };

    const hwPill = $("lsHwInfoPill");
    if (hwPill) {
      hwPill.textContent =
        mode === "file"
          ? `Test File (${testFileObj ? testFileObj.name : "Audio"}) · ${hwRate} Hz · 2 ch`
          : `${driverLabel} · ${hwRate} Hz · ${hwChannels} ch`;
    }

    const monoWarn = $("lsMonoWarning");
    if (monoWarn) {
      monoWarn.style.display =
        mode === "device" && hwChannels < 2 && activeConfig.mode === "split" ? "block" : "none";
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioCtx({
      sampleRate: hwRate,
      latencyHint: requestedLatencyHint
    });
    if (audioCtx.state === "suspended") {
      await audioCtx.resume();
    }

    // Shared DSP first: the worklet processors use LiveStreamDsp from the same AudioWorkletGlobalScope.
    await audioCtx.audioWorklet.addModule("/js/live-stream-dsp.js?v=7.7");
    // The FX core brings the live loudness target; the console still works if it fails to load.
    try {
      await audioCtx.audioWorklet.addModule("/js/live-stream-fx-core.js?v=1.2");
    } catch (err) {
      console.warn("[Studio] FX core did not load in the audio thread; live loudness target unavailable.", err);
    }
    await audioCtx.audioWorklet.addModule("/js/live-stream-worklet.js?v=2.5");

    let source;
    if (mode === "file") {
      source = audioCtx.createMediaElementSource(testFileAudioEl);
    } else if (mode === "asio" && asioSocket) {
      const asioNode = new AudioWorkletNode(audioCtx, "bp-asio-ingest", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      ingestTelemetry = null;
      // Audio goes from the bridge socket's worker straight into this node; the handler below only sees
      // audio packets when workers are unavailable.
      bridgeInputOffThread = typeof asioSocket.attachPcmPort === "function" && asioSocket.attachPcmPort(asioNode, hwChannels);
      asioNode.port.onmessage = (ev) => {
        const t = ev.data;
        if (!t || t.type !== "asio-telemetry") return;
        const prev = ingestTelemetry;
        ingestTelemetry = t;
        studioStore.set({ ingest: t });
        if (prev && t.underruns > prev.underruns) {
          const ms = Math.round((t.targetFrames / ((audioCtx && audioCtx.sampleRate) || 48000)) * 1000);
          showStudioMessage(`Bridge audio stalled; the buffer was raised to ${ms} ms to prevent further gaps.`, true);
        }
      };
      asioSocket.onmessage = (ev) => {
        if (typeof ev.data === "string") {
          try {
            const meta = JSON.parse(ev.data);
            if (meta.type === "bridge-info") {
              if (meta.deviceName) deviceLabel = meta.deviceName;
              if (meta.hostApi) driverLabel = meta.hostApi;
              if (soundcheckSession) {
                soundcheckSession.deviceName = meta.deviceName || soundcheckSession.deviceName;
                soundcheckSession.channelCount = Number(meta.channels) || soundcheckSession.channelCount;
                soundcheckSession.sourceType = meta.isAsio ? "asio" : (meta.isExclusive ? "asio" : "wasapi");
              }
              if (activeHardwareCaptureFormat) {
                activeHardwareCaptureFormat.driver = meta.hostApi || driverLabel;
                activeHardwareCaptureFormat.deviceName = meta.deviceName || deviceLabel;
                activeHardwareCaptureFormat.channelCount = Number(meta.channels) || hwChannels;
              }
              handleBridgeInfoMeta(meta);
            } else if (meta.type === "input-levels") {
              handleLivePinLevelsMessage(meta);
              return;
            } else if (meta.type === "asio-panel-status") {
              showStudioMessage(meta.message || "ASIO panel request handled.", !meta.opened);
            } else if (meta.deviceName && soundcheckSession) {
              soundcheckSession.deviceName = meta.deviceName;
            }
            if (meta.xruns !== undefined) asioXruns = Number(meta.xruns) || 0;
            refreshSoundcheckUi();
          } catch (_) { }
          return;
        }
        if (ev.data instanceof ArrayBuffer) {
          const pkt = BridgeProto.parseBridgePacket(ev.data);
          if (pkt && pkt.kind === "bpas") {
            // A truncated packet is dropped (one block) instead of throwing in this handler.
            if (!pkt.valid) return;
            const c1Copy = new Float32Array(pkt.ch1);
            const c2Copy = new Float32Array(pkt.ch2);
            asioNode.port.postMessage({ type: "asio-pcm", ch1: c1Copy, ch2: c2Copy, channels: hwChannels }, [
              c1Copy.buffer,
              c2Copy.buffer
            ]);
          } else {
            dispatchBpmcBinaryPacket(ev.data);
          }
        }
      };
      // A dropped live input reconnects into this same node (audit P3.5: it only showed "disconnected").
      const onCaptureClose = () => {
        if (soundcheckSession && window.LiveStreamSoundcheck) {
          window.LiveStreamSoundcheck.markDisconnected(soundcheckSession, "ASIO bridge disconnected");
          refreshSoundcheckUi();
        }
        showStudioMessage("The audio bridge disconnected. Reconnecting…", true);
        scheduleCaptureReconnect();
      };
      asioSocket.onclose = onCaptureClose;
      Object.assign(bridgeReconnect.capture, {
        node: asioNode,
        channels: hwChannels,
        onmessage: asioSocket.onmessage,
        onclose: onCaptureClose,
        attempt: 0
      });
      source = asioNode;
    } else {
      source = audioCtx.createMediaStreamSource(mediaStream);
    }

    // Graph construction lives in live-stream-graph.js (DOM-free, unit-tested with a mock context).
    const built = Graph.buildLiveGraph(audioCtx, {
      source,
      mode,
      hwChannels,
      impulse: buildImpulseResponse(audioCtx, activeConfig.reverb.decay || 1.4),
      onDspMeters: (role, meters) => {
        if (role === "vocal") vocalDspMeters = meters;
        else if (role === "inst") instDspMeters = meters;
        else if (role === "leveler") { levelerMeters = meters; syncLevelerReadout(); }
        else masterDspMeters = meters;
      },
      onDryPcmFallback: (c1, c2) => {
        if (window.LiveStudioRecorder && window.LiveStudioRecorder.isRecording()) {
          window.LiveStudioRecorder.pushDryPcm(c1, c2);
        }
      }
    });
    workletNode = built.workletNode;
    const { monitorDest, dryWorkletNode } = built.nodes;

    if (mode === "file" && testFileAudioEl) {
      await testFileAudioEl.play();
    }

    if (!monitorAudioEl) {
      monitorAudioEl = document.createElement("audio");
      monitorAudioEl.autoplay = true;
      monitorAudioEl.playsInline = true;
      monitorAudioEl.style.display = "none";
      document.body.appendChild(monitorAudioEl);
    }
    monitorAudioEl.srcObject = monitorDest.stream;
    const outSel = $("lsMonitorOutputSelect");
    if (outSel && outSel.value && typeof monitorAudioEl.setSinkId === "function") {
      try {
        await monitorAudioEl.setSinkId(outSel.value);
      } catch (_) { }
    }

    nodes = built.nodes;

    if (window.LiveStreamSoundcheck) {
      soundcheckSession = window.LiveStreamSoundcheck.createSoundcheckSession({
        deviceName: deviceLabel,
        sourceType: mode === "asio" ? "asio" : mode === "file" ? "file" : "wasapi",
        sampleRate: audioCtx.sampleRate || hwRate,
        channelCount: hwChannels,
        swapChannels: Boolean(activeConfig.swapChannels),
        singleChannelAllowed: Boolean($("lsScSingleOkCheck")?.checked)
      });
      refreshSoundcheckUi();
    }

    if (dryWorkletNode) {
      dryWorkletNode.port.onmessage = function (ev) {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === "input-telemetry" && soundcheckSession && window.LiveStreamSoundcheck) {
          window.LiveStreamSoundcheck.ingestTelemetryFrame(soundcheckSession, msg);
          refreshSoundcheckUi();
          return;
        }
        if (
          msg.type === "dry-pcm" &&
          window.LiveStudioRecorder &&
          window.LiveStudioRecorder.isRecording()
        ) {
          window.LiveStudioRecorder.pushDryPcm(msg.ch1, msg.ch2, msg.totalFrames);
        }
      };
    }

    workletNode.port.onmessage = function (ev) {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === "master-telemetry") {
        masterMeter.ingest(msg);
        return;
      }
      if (msg.type === "pcm") {
        // Recording keeps raw stems only; the processed mix is saved solely as the live stream copy.
        broadcast.pushPcm(msg.left, msg.right);
      }
    };

    applyConfigToGraph();
    workletCapture = { pcm: null, dry: null };
    syncWorkletCapture();
    studioStore.set({
      engine: { running: true, mode, deviceName: deviceLabel, channels: hwChannels, sampleRate: audioCtx.sampleRate }
    });
    if (meterRaf) window.cancelAnimationFrame(meterRaf);
    updateMetersLoop();
    updateHeroStatusUi();
  }

  async function releaseAudioEngine() {
    stopCaptureReconnect();
    if (meterRaf) {
      window.cancelAnimationFrame(meterRaf);
      meterRaf = null;
    }
    if (asioSocket) {
      try {
        asioSocket.onclose = null;
        asioSocket.close();
      } catch (_) { }
      asioSocket = null;
      bridgeInputOffThread = false;
    }
    if (monitorAudioEl) {
      try {
        monitorAudioEl.pause();
        monitorAudioEl.srcObject = null;
      } catch (_) { }
    }
    Graph.disposeLiveGraph(nodes);
    vocalDspMeters = { gateGainDb: 0, deesserGrDb: 0, compGrDb: 0, limiterGrDb: 0 };
    instDspMeters = { gateGainDb: 0, deesserGrDb: 0, compGrDb: 0, limiterGrDb: 0 };
    masterDspMeters = { limiterGrDb: 0 };
    masterMeter.reset();
    resetLiveMeters();
    if (workletNode) {
      try {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      } catch (_) { }
      workletNode = null;
    }
    if (audioCtx) {
      try {
        await audioCtx.close();
      } catch (_) { }
      audioCtx = null;
    }
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    if (testFileAudioEl) {
      try {
        testFileAudioEl.pause();
        testFileAudioEl.src = "";
      } catch (_) { }
      testFileAudioEl = null;
    }
    if ($("lsTestFilePauseBtn")) {
      $("lsTestFilePauseBtn").style.display = "none";
      $("lsTestFilePauseBtn").textContent = "Pause File";
    }
    nodes = null;
    studioStore.set({ engine: { running: false } });
    livePinLevels.peaksDb = [];
    livePinLevels.rmsDb = [];
    livePinLevels.activePins = [];
    livePinLevels.updatedAt = 0;
    updateHeroStatusUi();
    renderLivePinDetectionUi(true);
    if ($("lsCaptureBackendSelect")?.value === "asio") {
      connectPassiveBridgeMonitor();
    }
  }

  // Broadcast state machine (go live, stream, reconnect with backoff, stop) lives in
  // live-stream-broadcast.js; this file renders its state and collects the form inputs.
  const broadcast = window.LiveStudioBroadcast.createBroadcastController({
    headers: apiHeaders,
    getRecorder: () => window.LiveStudioRecorder || null,
    ingestUrl: (token) => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${proto}//${window.location.host}/ws/live-stream/ingest?token=${encodeURIComponent(token)}`;
    },
    onState: (state) => {
      broadcastStatus = state.status;
      isLive = state.status === "live" || state.status === "reconnecting";
      studioStore.set({ broadcast: state });
      updateHeroStatusUi();
    },
    onMessage: (text, isError) => showStudioMessage(text, isError),
    onListeners: (count) => {
      const el = $("lsListenerCount");
      if (el) el.textContent = String(count);
    },
    onStats: ({ elapsedMs, bytesSent }) => {
      const el = $("lsElapsedTime");
      if (el) el.textContent = formatElapsed(elapsedMs);
      const sentEl = $("lsBytesSent");
      if (sentEl) sentEl.textContent = `${(bytesSent / (1024 * 1024)).toFixed(2)} MB sent`;
    }
  });

  function updateHeroStatusUi() {
    const orb = $("lsStatusOrb");
    const statusText = $("lsStatusText");

    if (orb) {
      orb.classList.toggle("is-live", isLive);
      orb.classList.toggle("is-soundcheck", !isLive && Boolean(audioCtx));
    }
    const listenerChip = $("lsListenerChip");
    if (listenerChip) {
      listenerChip.classList.toggle("live-active", Boolean(isLive));
    }
    if (statusText) {
      if (broadcastStatus === "starting") {
        statusText.textContent = "Starting the broadcast…";
      } else if (broadcastStatus === "stopping") {
        statusText.textContent = "Ending the broadcast…";
      } else if (isLive && broadcastStatus === "reconnecting") {
        statusText.textContent = "ON AIR · Reconnecting to the relay…";
      } else if (isLive) {
        statusText.textContent = "ON AIR · Streaming Live";
      } else if (audioCtx) {
        statusText.textContent = "Soundcheck Active (Offline)";
      } else {
        statusText.textContent = "Offline — Ready to Connect Interface";
      }
    }
    renderStudioControls();
    syncWorkletCapture();
  }

  function isRecordingNow() {
    const R = window.LiveStudioRecorder;
    return Boolean(R && typeof R.isRecording === "function" && R.isRecording());
  }

  // Why the audio engine may not be restarted now ("" when it may): on air, recording, saving a recording.
  function engineBusyReason() {
    if (stoppingRecording) return "Locked while the recording is being saved.";
    const recording = isRecordingNow();
    if (!isLive && !recording) return "";
    const what = isLive && recording ? "on air and recording" : isLive ? "on air" : "recording";
    const gap = isLive && recording ? "the stream and the stems" : isLive ? "the stream" : "the stems";
    const first = isLive && recording
      ? "End the stream and stop the recording first."
      : isLive ? "End the stream first." : "Stop the recording first.";
    return `Locked while ${what}: changing the input, driver, sample rate or buffer restarts the audio engine and ` +
      `leaves a gap in ${gap}. ${first}`;
  }

  function engineLockReason() {
    return startingAction ? `${startingAction.label} Wait for it to finish.` : engineBusyReason();
  }

  // One start at a time: the controls are locked at once and the clicked button says what is happening; all of
  // them come back when it ends, also when it fails (audit P7.2).
  async function runStartAction(key, label, fn) {
    if (startingAction) return undefined;
    startingAction = { key, label };
    renderStudioControls();
    try {
      return await fn();
    } finally {
      startingAction = null;
      renderStudioControls();
    }
  }

  // A button's own label (its <span> when it has one, next to an icon), written only when it changes.
  function setButtonLabel(btn, text) {
    const target = btn.querySelector("span") || btn;
    if (target.textContent !== text) target.textContent = text;
  }

  function idleButtonLabel(btn) {
    if (!btn.dataset.idleLabel) btn.dataset.idleLabel = (btn.querySelector("span") || btn).textContent.trim();
    return btn.dataset.idleLabel;
  }

  // Which of the studio's start, stop and restart controls can be used now, in one place (audit P7.1, P7.2).
  function renderStudioControls() {
    const reason = engineLockReason();
    ENGINE_RESTART_CONTROL_IDS.forEach((id) => {
      const el = $(id);
      if (!el) return;
      if (el.dataset.idleTitle === undefined) el.dataset.idleTitle = el.getAttribute("title") || "";
      el.disabled = Boolean(reason) || (id === "lsUseTestFileBtn" && !testFileObj);
      const title = reason || el.dataset.idleTitle;
      if (!title) el.removeAttribute("title");
      else if (el.getAttribute("title") !== title) el.setAttribute("title", title);
    });
    const note = $("lsEngineLockNote");
    if (note) {
      const text = startingAction ? "" : reason;
      if (note.textContent !== text) note.textContent = text;
      note.classList.toggle("ls-is-hidden", !text);
    }

    const busy = startingAction ? startingAction.key : "";
    const recording = isRecordingNow();
    const broadcastMoving = broadcastStatus === "starting" || broadcastStatus === "stopping";
    const soundcheckBtn = $("lsSoundcheckBtn");
    if (soundcheckBtn) {
      setButtonLabel(soundcheckBtn, busy === "soundcheck"
        ? "Connecting…"
        : (audioCtx ? "Restart / Switch Input" : "Start Audio Soundcheck"));
    }
    const testFileBtn = $("lsUseTestFileBtn");
    if (testFileBtn) setButtonLabel(testFileBtn, busy === "testfile" ? "Starting…" : idleButtonLabel(testFileBtn));
    const goLiveBtn = $("lsGoLiveBtn");
    if (goLiveBtn) {
      goLiveBtn.disabled = isLive || Boolean(busy) || broadcastMoving;
      setButtonLabel(goLiveBtn, busy === "golive" ? "Starting…" : idleButtonLabel(goLiveBtn));
    }
    const stopBtn = $("lsStopBtn");
    if (stopBtn) {
      stopBtn.disabled = !isLive;
      setButtonLabel(stopBtn, broadcastStatus === "stopping" ? "Ending…" : idleButtonLabel(stopBtn));
    }
    const bitrateSel = $("lsBitrateSelect");
    if (bitrateSel) bitrateSel.disabled = isLive || Boolean(busy) || broadcastMoving;
    const startRecBtn = $("lsStartRecOnlyBtn");
    if (startRecBtn) {
      startRecBtn.disabled = recording || stoppingRecording || Boolean(busy);
      setButtonLabel(startRecBtn, busy === "rec" ? "Starting…" : idleButtonLabel(startRecBtn));
    }
    const recLiveBtn = $("lsRecordAndLiveBtn");
    if (recLiveBtn) {
      recLiveBtn.disabled = recording || stoppingRecording || isLive || Boolean(busy) || broadcastMoving;
      setButtonLabel(recLiveBtn, busy === "reclive" ? "Starting…" : idleButtonLabel(recLiveBtn));
    }
    const stopRecBtn = $("lsStopRecBtn");
    if (stopRecBtn) {
      stopRecBtn.disabled = !recording || stoppingRecording;
      setButtonLabel(stopRecBtn, stoppingRecording ? "Saving…" : idleButtonLabel(stopRecBtn));
    }
  }

  function formatElapsed(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  async function goLive() {
    try {
      showStudioMessage("Initializing 320 kbps audio capture & broadcast...", false);
      if (backupDownloadUrl) {
        URL.revokeObjectURL(backupDownloadUrl);
        backupDownloadUrl = null;
      }
      const backupBox = $("lsBackupBox");
      if (backupBox) backupBox.style.display = "none";

      await initAudioEngine();
      await broadcast.start({
        title: ($("lsStreamTitle")?.value || "Live Bhajan Session").trim(),
        sessionDate: $("lsSessionDateInput")?.value || "",
        bitrateKbps: Number($("lsBitrateSelect")?.value || 320),
        accessMode: $("lsAccessModeSelect")?.value || "public",
        notifyDevotees: Boolean($("lsNotifyDevoteesCheck")?.checked),
        sampleRate: (audioCtx && audioCtx.sampleRate) || 48000
      });
    } catch (err) {
      updateHeroStatusUi();
      showStudioMessage("Go Live failed: " + err.message, true);
    }
  }

  async function stopBroadcast() {
    const result = await broadcast.stop();
    if (result.alreadyStopped) {
      // A stream left running by a previous page load: the server still lists it as live.
      if (isLive) {
        try {
          await fetch("/api/admin/live-stream/stop", {
            method: "POST",
            credentials: "same-origin",
            headers: apiHeaders(),
            body: JSON.stringify({})
          });
        } catch (_) { }
        isLive = false;
        updateHeroStatusUi();
        showStudioMessage("Live broadcast ended.", false);
      }
      return;
    }

    // The stream copy is finalized by the controller first, so a recording of the same session links it.
    if (window.LiveStudioRecorder && window.LiveStudioRecorder.isRecording() && stopRecordingWorkflowImpl) {
      await stopRecordingWorkflowImpl();
    }

    const streamCopy = result.streamCopy;
    if (streamCopy && streamCopy.file) {
      backupDownloadUrl = URL.createObjectURL(streamCopy.file);
      const dl = $("lsBackupDownloadLink");
      const box = $("lsBackupBox");
      const sizeEl = $("lsBackupSizeText");
      if (dl) {
        dl.href = backupDownloadUrl;
        dl.download = `${streamCopy.sessionDate}_Live_Stream_${streamCopy.bitrateKbps}k.mp3`;
      }
      if (sizeEl) {
        sizeEl.textContent = `${(streamCopy.file.size / (1024 * 1024)).toFixed(2)} MB live stream copy` +
          (streamCopy.savedToDisk ? " saved on SSD" : " (in browser memory, download it)");
      }
      if (box) box.style.display = "flex";
    }

    updateHeroStatusUi();
    showStudioMessage(
      streamCopy && streamCopy.savedToDisk
        ? "Live broadcast ended. The stream copy (live EQ version) is saved on the SSD for review."
        : "Live broadcast ended cleanly.",
      false
    );
  }

  // The bhajan plan of one session date: the Now Singing picker, DAW marker suggestions and publish links.
  async function loadPlanForDate(date) {
    const d = String(date || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return bhajansList;
    const titleEl = $("lsR2TitleInput");
    if (titleEl && (!titleEl.value.trim() || /^Bhajan Session – \d{4}-\d{2}-\d{2}$/.test(titleEl.value.trim()))) {
      titleEl.value = `Bhajan Session – ${d}`;
    }
    try {
      const res = await fetch(`/api/admin/live-stream/bhajans?date=${encodeURIComponent(d)}`, {
        credentials: "same-origin"
      });
      const data = await res.json();
      if (res.ok && data.success) {
        bhajansList = data.bhajans || [];
        bhajansListDate = d;
        renderBhajanPickerList(streamState.nowSinging ? streamState.nowSinging.submissionId : null);
      }
    } catch (_) { }
    return bhajansList;
  }

  // A recording opened for editing keeps its own session date: the publish date, the R2 key and the
  // plan links follow it, not the date the page happened to open on.
  async function adoptSessionDate(date) {
    const d = String(date || "").trim();
    const input = $("lsSessionDateInput");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !input) return false;
    const changed = input.value !== d;
    if (changed) {
      input.value = d;
      // timestamps are stored per session date: switch to the adopted date's own list
      capturedTimestamps = [];
      loadTimestampsFromLocal();
      renderTimestampsEditor();
    }
    if (changed || bhajansListDate !== d) await loadPlanForDate(d);
    return changed;
  }

  function renderBhajanPickerList(activeSubmissionId) {
    const listEl = $("lsBhajanPickerList");
    if (!listEl) return;
    listEl.innerHTML = "";
    if (!bhajansList || bhajansList.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ls-hero-sub";
      empty.textContent = "No scheduled bhajans found for this session date.";
      listEl.appendChild(empty);
      return;
    }

    bhajansList.forEach((b, idx) => {
      const row = document.createElement("div");
      const active = activeSubmissionId && Number(activeSubmissionId) === Number(b.id);
      row.className = "ls-bhajan-item" + (active ? " is-now-singing" : "");

      const meta = document.createElement("div");
      meta.className = "ls-bhajan-meta";

      const titleEl = document.createElement("div");
      titleEl.className = "ls-bhajan-title";
      titleEl.textContent = `${idx + 1}. ${b.title}`;

      const singerEl = document.createElement("div");
      singerEl.className = "ls-bhajan-singer";
      singerEl.textContent = [b.singer_name, b.deity, b.scale].filter(Boolean).join(" · ");

      meta.appendChild(titleEl);
      meta.appendChild(singerEl);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ls-btn" + (active ? " ls-btn-go-live" : "");
      btn.textContent = active ? "Singing Now" : "Set Live";
      btn.onclick = () => setNowSingingItem(b);

      row.appendChild(meta);
      row.appendChild(btn);
      listEl.appendChild(row);
    });
  }

  function getTsStorageKey() {
    const d = ($("lsSessionDateInput")?.value || boot.sessionDate || "latest").trim();
    return `bp_studio_timestamps_${d}`;
  }

  function saveTimestampsToLocal() {
    try {
      window.localStorage.setItem(getTsStorageKey(), JSON.stringify(capturedTimestamps));
    } catch (_) { }
  }

  function loadTimestampsFromLocal() {
    try {
      const raw = window.localStorage.getItem(getTsStorageKey());
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        capturedTimestamps = parsed;
      }
    } catch (_) { }
  }

  function formatTsMmSs(sec) {
    if (window.LiveStreamWavUtils && typeof window.LiveStreamWavUtils.formatSecondsMMSS === "function") {
      return window.LiveStreamWavUtils.formatSecondsMMSS(sec);
    }
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function parseTsInputToSeconds(str) {
    const clean = String(str || "").trim();
    if (/^\d+$/.test(clean)) return Math.max(0, parseInt(clean, 10));
    const parts = clean.split(":").map((p) => parseInt(p, 10) || 0);
    if (parts.length === 3) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
    if (parts.length === 2) return Math.max(0, parts[0] * 60 + parts[1]);
    return 0;
  }

  function renderTimestampsEditor() {
    const listEl = $("lsTimestampsList");
    const countEl = $("lsTsCount");
    if (countEl) countEl.textContent = String(capturedTimestamps.length);
    if (!listEl) return;
    listEl.innerHTML = "";

    if (capturedTimestamps.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ls-hero-sub";
      empty.textContent = 'Click "Set Live" during recording (or "+ Add Timestamp") to capture bhajan markers.';
      listEl.appendChild(empty);
      return;
    }

    capturedTimestamps.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "ls-ts-row";

      const timeInput = document.createElement("input");
      timeInput.type = "text";
      timeInput.className = "ls-ts-time-input";
      timeInput.value = formatTsMmSs(item.start_seconds);
      timeInput.onchange = function () {
        item.start_seconds = parseTsInputToSeconds(this.value);
        this.value = formatTsMmSs(item.start_seconds);
        saveTimestampsToLocal();
      };

      const info = document.createElement("div");
      info.className = "ls-bhajan-meta";
      const tDiv = document.createElement("div");
      tDiv.className = "ls-bhajan-title";
      tDiv.textContent = item.bhajan_title;
      const sDiv = document.createElement("div");
      sDiv.className = "ls-bhajan-singer";
      sDiv.textContent = item.singer_name || "Samiti Singer";
      info.appendChild(tDiv);
      info.appendChild(sDiv);

      const nudgeGroup = document.createElement("div");
      nudgeGroup.className = "ls-ts-nudge-group";
      [-5, -1, 1, 5].forEach((delta) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ls-btn-mini";
        b.textContent = delta > 0 ? `+${delta}s` : `${delta}s`;
        b.onclick = () => {
          item.start_seconds = Math.max(0, Number(item.start_seconds || 0) + delta);
          timeInput.value = formatTsMmSs(item.start_seconds);
          saveTimestampsToLocal();
        };
        nudgeGroup.appendChild(b);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "ls-btn-mini";
      delBtn.textContent = "×";
      delBtn.title = "Remove timestamp";
      delBtn.onclick = () => {
        capturedTimestamps.splice(idx, 1);
        saveTimestampsToLocal();
        renderTimestampsEditor();
      };
      nudgeGroup.appendChild(delBtn);

      row.appendChild(timeInput);
      row.appendChild(info);
      row.appendChild(nudgeGroup);
      listEl.appendChild(row);
    });
  }

  async function setNowSingingItem(bhajan) {
    const isRec = Boolean(window.LiveStudioRecorder && window.LiveStudioRecorder.isRecording());
    if (!isLive && !isRec) {
      showStudioMessage("Start Recording or Go Live first before marking Now Singing.", true);
      return;
    }

    if (bhajan && isRec) {
      const stats = window.LiveStudioRecorder.getStats();
      const sampleRate = Number(stats.sampleRate) || 48000;
      const sampleTimeSec = Number.isFinite(stats.elapsedSampleSeconds) && stats.elapsedSampleSeconds > 0
        ? stats.elapsedSampleSeconds
        : (stats.elapsedSeconds || 0);
      const preRolledSec = Math.max(0, Math.round(sampleTimeSec - 2));
      const preRolledSampleSec = Math.max(0, Number((sampleTimeSec - 2).toFixed(3)));
      const sampleFrame = Math.max(0, Math.round(preRolledSampleSec * sampleRate));
      const last = capturedTimestamps[capturedTimestamps.length - 1];
      const alreadyJustMarked =
        last &&
        Number(last.submission_id) === Number(bhajan.id) &&
        Math.abs(last.start_seconds - preRolledSec) <= 3;

      if (!alreadyJustMarked) {
        capturedTimestamps.push({
          submission_id: bhajan.id,
          bhajan_title: bhajan.title,
          singer_name: bhajan.singer_name || "Samiti Singer",
          deity: bhajan.deity || "",
          start_seconds: preRolledSec,
          sample_seconds: preRolledSampleSec,
          sample_frame: sampleFrame,
          sample_rate: sampleRate
        });
        saveTimestampsToLocal();
        renderTimestampsEditor();
      }
    }

    if (!isLive) {
      renderBhajanPickerList(bhajan ? bhajan.id : null);
      const curLabel = $("lsNowSingingCurrent");
      if (curLabel) {
        curLabel.textContent = bhajan
          ? `${bhajan.title} — ${bhajan.singer_name || ""} (Timestamp saved)`
          : "None selected";
      }
      return;
    }

    try {
      const payload = bhajan
        ? {
          submission_id: bhajan.id,
          title: bhajan.title,
          singer_name: bhajan.singer_name,
          master_id: bhajan.master_id
        }
        : { clear: true };

      const res = await fetch("/api/admin/live-stream/now-singing", {
        method: "POST",
        credentials: "same-origin",
        headers: apiHeaders(),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update Now Singing");

      renderBhajanPickerList(data.nowSinging ? data.nowSinging.submissionId : null);
      const curLabel = $("lsNowSingingCurrent");
      if (curLabel) {
        curLabel.textContent = data.nowSinging
          ? `${data.nowSinging.title} — ${data.nowSinging.singerName || ""}`
          : "None selected";
      }
    } catch (err) {
      showStudioMessage(err.message, true);
    }
  }

  // Finding the bridge selects it for the next start of the engine. The selector shows the driver a running engine
  // uses, so it is not switched under one: it was, and Start Rec then recorded through the browser while the
  // selector said Bridge (audit P7.2b). Soundcheck switches a running input to the bridge by itself.
  function selectBridgeForNextStart() {
    const sel = $("lsCaptureBackendSelect");
    if (sel && !audioCtx) sel.value = "asio";
  }

  // Passive monitor: device info, pin levels and per-pin audio (BPMC) without taking the capture role.
  const monitorRouter = BridgeProto.createBridgeMessageRouter({
    "bridge-info": (msg) => {
      selectBridgeForNextStart();
      handleBridgeInfoMeta(msg);
    },
    "input-levels": (msg) => handleLivePinLevelsMessage(msg),
    bpmc: (_pkt, raw) => dispatchBpmcBinaryPacket(raw)
  });

  // What a new live-input socket tells the bridge: the device, the multichannel tap, the routing.
  function sendBridgeCaptureSetup(sock) {
    if (preferredBridgeDeviceId && preferredBridgeDeviceId !== "none") {
      try {
        sock.send(JSON.stringify({ type: "select-device", deviceId: preferredBridgeDeviceId }));
      } catch (_) { }
    }
    if (rawMcSubscribers.size > 0) {
      try {
        sock.send(JSON.stringify({ type: "set-multichannel-tap", enabled: true }));
      } catch (_) { }
    }
    try {
      lastSentBridgeRouting = `${activeConfig.ch1InputSource}|${activeConfig.ch2InputSource}`;
      sock.send(
        JSON.stringify({
          type: "set-routing",
          ch1: activeConfig.ch1InputSource,
          ch2: activeConfig.ch2InputSource
        })
      );
    } catch (_) { }
  }

  // The live-input socket dropped while the engine runs on the bridge: a new one, into the same input node.
  function scheduleCaptureReconnect() {
    const r = bridgeReconnect.capture;
    if (r.timer || !audioCtx || activeSourceMode !== "asio" || !r.node) return;
    updateBridgeBanner();
    r.timer = setTimeout(() => {
      r.timer = null;
      if (!audioCtx || activeSourceMode !== "asio" || !r.node) return;
      if (asioSocket && asioSocket.readyState === 1) return;
      const sock = openBridgeInputSocket(BridgeProto.bridgeUrl());
      sock.onopen = () => {
        if (!audioCtx || activeSourceMode !== "asio" || !r.node) {
          try { sock.close(); } catch { }
          return;
        }
        asioSocket = sock;
        r.attempt = 0;
        sendBridgeCaptureSetup(sock);
        bridgeInputOffThread = typeof sock.attachPcmPort === "function" && sock.attachPcmPort(r.node, r.channels);
        sock.onmessage = r.onmessage;
        sock.onclose = r.onclose;
        updateBridgeBanner();
        showStudioMessage("The audio bridge is connected again.", false);
      };
      sock.onerror = () => { };
      sock.onclose = () => scheduleCaptureReconnect(); // not open yet: try again a little later
    }, reconnectDelayMs(r.attempt++, 8000));
  }

  function stopCaptureReconnect() {
    const r = bridgeReconnect.capture;
    clearTimeout(r.timer);
    r.timer = null;
    r.attempt = 0;
    r.node = null;
    r.onmessage = null;
    r.onclose = null;
  }

  function scheduleMonitorReconnect() {
    const r = bridgeReconnect.monitor;
    if (r.timer || $("lsCaptureBackendSelect")?.value !== "asio" || audioCtx) return;
    r.timer = setTimeout(() => {
      r.timer = null;
      connectPassiveBridgeMonitor();
    }, reconnectDelayMs(r.attempt++, 15000));
  }

  function connectPassiveBridgeMonitor() {
    if (asioSocket && asioSocket.readyState === 1) return;
    if (bridgeMonitorSocket && (bridgeMonitorSocket.readyState === 0 || bridgeMonitorSocket.readyState === 1)) return;
    if (typeof WebSocket !== "function") return;
    try {
      const sock = new WebSocket(BridgeProto.bridgeUrl("monitor"));
      sock.binaryType = "arraybuffer";
      bridgeMonitorSocket = sock;
      sock.onopen = () => {
        bridgeReconnect.monitor.attempt = 0;
        try {
          sock.send(JSON.stringify({ type: "set-client-mode", mode: "monitor" }));
          if (rawMcSubscribers.size > 0) {
            sock.send(JSON.stringify({ type: "set-multichannel-tap", enabled: true }));
          }
        } catch (_) { }
      };
      sock.onmessage = (ev) => monitorRouter(ev.data);
      sock.onerror = () => {
        if (bridgeMonitorSocket === sock) bridgeMonitorSocket = null;
      };
      sock.onclose = () => {
        if (bridgeMonitorSocket === sock) bridgeMonitorSocket = null;
        // the bridge went away (stopped, or the laptop's launcher restarted it): offer to start it, and
        // look for it again now and then (audit P3.5: the monitor stayed gone until the page was reloaded)
        if (!(asioSocket && asioSocket.readyState === 1)) setBridgeStartButton(false);
        scheduleMonitorReconnect();
      };
    } catch (_) { }
  }

  // The audio bridge is a program on this laptop. A page cannot start a program, but it can open the
  // bhajan-bridge://start link that the one-time setup registers (scripts/setup-bridge-launcher.cmd): Chrome
  // asks once, then the launcher starts the bridge hidden (it does nothing when one is already running).
  const BRIDGE_START_LINK = "bhajan-bridge://start";
  let bridgeStartPending = false;

  function setBridgeStartButton(bridgeFound) {
    const btn = $("lsStartBridgeBtn");
    if (btn) btn.classList.toggle("ls-is-hidden", Boolean(bridgeFound) && !bridgeStartPending);
  }

  async function startBridgeFromStudio() {
    if (bridgeStartPending) return;
    const btn = $("lsStartBridgeBtn");
    bridgeStartPending = true;
    if (btn) btn.disabled = true;
    showStudioMessage("Starting the audio bridge on this laptop... If Chrome asks, allow it to open the Bhajan Planner audio bridge.", false);
    // Opening an external link is not leaving the page: keep the refresh guard out of it.
    const bypassBefore = bypassUnloadOnce;
    bypassUnloadOnce = true;
    try {
      const a = document.createElement("a");
      a.href = BRIDGE_START_LINK;
      a.rel = "noopener";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      setTimeout(() => { bypassUnloadOnce = bypassBefore; }, 1500);
    }
    let found = null;
    const deadline = Date.now() + 25000;
    while (!found && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      found = await probeLocalAudioBridge(true);
    }
    bridgeStartPending = false;
    if (btn) btn.disabled = false;
    setBridgeStartButton(Boolean(found));
    if (found) {
      showStudioMessage(`Audio bridge is running${found.cleanName ? `: ${found.cleanName}` : ""}.`, false);
    } else {
      showStudioMessage(
        "The audio bridge did not start. One-time setup on this laptop: double-click scripts\\setup-bridge-launcher.cmd " +
          "in the project folder (or start it by hand: python scripts\\local_asio_bridge.py).",
        true
      );
    }
    return found;
  }

  async function probeLocalAudioBridge(switchBackendIfFound = true) {
    const found = await probeLocalAudioBridgeOnce(switchBackendIfFound);
    setBridgeStartButton(Boolean(found));
    return found;
  }

  async function probeLocalAudioBridgeOnce(switchBackendIfFound) {
    lastPassiveBridgeProbeAt = Date.now();
    if (asioSocket && asioSocket.readyState === 1) return { active: true };
    if (bridgeMonitorSocket && bridgeMonitorSocket.readyState === 1) {
      if (switchBackendIfFound) selectBridgeForNextStart();
      return activeDetectedChannelCount > 0
        ? { cleanName: activeDetectedDeviceName, hostApi: activeDetectedDriverName, channels: activeDetectedChannelCount }
        : { active: true };
    }
    if (typeof WebSocket !== "function") return null;
    return await new Promise((resolve) => {
      let settled = false;
      let sock;
      const done = (val) => {
        if (settled) return;
        settled = true;
        try {
          if (sock) sock.close();
        } catch (_) { }
        if (val) connectPassiveBridgeMonitor();
        resolve(val);
      };
      const timer = setTimeout(() => done(null), BRIDGE_PROBE_TIMEOUT_MS);
      try {
        sock = new WebSocket(BridgeProto.bridgeUrl("monitor"));
        sock.onmessage = (ev) => BridgeProto.createBridgeMessageRouter({
          "bridge-info": (meta) => {
            clearTimeout(timer);
            if (switchBackendIfFound) selectBridgeForNextStart();
            handleBridgeInfoMeta(meta);
            done(meta);
          }
        })(ev.data);
        sock.onerror = () => {
          clearTimeout(timer);
          done(null);
        };
      } catch (_) {
        clearTimeout(timer);
        done(null);
      }
    });
  }

  async function toggleInputChannelAutoDetect(targetBus) {
    if (inputLearnState && inputLearnState.targetBus === targetBus) {
      stopInputAutoDetect(false);
      return;
    }
    stopInputAutoDetect(true);

    const isBridgeMonitoring = Boolean(bridgeMonitorSocket && bridgeMonitorSocket.readyState === 1);
    if (!audioCtx && !isBridgeMonitoring) {
      const bridgeMeta = await probeLocalAudioBridge(true);
      const targetMode = bridgeMeta || $("lsCaptureBackendSelect")?.value === "asio" ? "asio" : "device";
      if (!bridgeMeta) {
        try {
          await initAudioEngine(targetMode);
        } catch (err) {
          showStudioMessage("Start Audio Input first to auto-detect channel: " + err.message, true);
          return;
        }
      }
    }

    inputLearnState = {
      targetBus,
      startedAt: Date.now(),
      streakPin: -1,
      streakCount: 0,
      timer: setTimeout(() => {
        if (inputLearnState && inputLearnState.targetBus === targetBus) {
          stopInputAutoDetect(true);
          showStudioMessage(
            `No live signal detected on any pin for ${targetBus === "vocal" ? "Vocals" : "Instruments"} within 7s. Speak/play louder and try Detect again.`,
            true
          );
        }
      }, 7000)
    };
    renderLivePinDetectionUi(true);
    showStudioMessage(
      targetBus === "vocal"
        ? "Listening... speak into your microphone now to auto-assign CH 1 Vocals!"
        : "Listening... play harmonium/tabla now to auto-assign CH 2 Instruments!",
      false
    );
  }

  function wireStudioEvents() {
    stopRecordingWorkflowImpl = stopRecordingWorkflow;
    syncRotaryVisualsImpl = syncRotaryVisuals;
    renderPresetOptions(presets[0] ? presets[0].id : null);
    syncUiFromConfig();
    renderBhajanPickerList(streamState.nowSinging ? streamState.nowSinging.submissionId : null);
    updateHeroStatusUi();
    refreshAudioDevices(false).then(() => probeLocalAudioBridge(true));

    window.addEventListener("focus", () => {
      if (isLive || (audioCtx && activeSourceMode === "asio")) return;
      if (Date.now() - lastPassiveBridgeProbeAt > 2500) {
        probeLocalAudioBridge(true);
      }
    });

    if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === "function") {
      navigator.mediaDevices.addEventListener("devicechange", () => refreshAudioDevices(false));
    }

    if ($("lsRefreshDevicesBtn")) {
      $("lsRefreshDevicesBtn").onclick = async () => {
        const activeBridgeSock = asioSocket && asioSocket.readyState === 1
          ? asioSocket
          : (bridgeMonitorSocket && bridgeMonitorSocket.readyState === 1 ? bridgeMonitorSocket : null);
        if (activeBridgeSock) {
          try {
            activeBridgeSock.send(JSON.stringify({ type: "refresh-devices" }));
            showStudioMessage("Scanning Windows audio devices & USB interfaces on bridge...", false);
            return;
          } catch (_) { }
        }
        const probe = await probeLocalAudioBridge(true);
        if (probe) {
          showStudioMessage(
            `Detected Audio Bridge: ${probe.cleanName || probe.deviceName || "Audio Interface"} (${probe.hostApi || "Bridge"}, ${probe.channels || activeDetectedChannelCount} ch)`,
            false
          );
          return;
        }
        await refreshAudioDevices(true);
      };
    }
    if ($("lsStartBridgeBtn")) {
      $("lsStartBridgeBtn").onclick = () => { startBridgeFromStudio(); };
    }
    if ($("lsOpenAsioPanelBtn")) {
      $("lsOpenAsioPanelBtn").onclick = () => {
        if (asioSocket && asioSocket.readyState === 1) {
          asioSocket.send(JSON.stringify({ type: "open-asio-panel" }));
        } else {
          showStudioMessage("Engage Soundcheck via ASIO driver first to open its driver panel.", true);
        }
      };
    }
    if ($("lsAudioInputSelect")) {
      $("lsAudioInputSelect").onchange = async function () {
        if ($("lsCaptureBackendSelect")?.value === "asio") {
          preferredBridgeDeviceId = this.value;
          if (this.value === "none") {
            bridgeStandbyMode = true;
            activeDetectedChannelCount = 0;
            activeDetectedDeviceName = "No External Interface (Standby)";
            activeDetectedDriverName = "Standby";
            activeChannelCatalog = [];
            reconcileRoutingWithCatalog(activeChannelCatalog);
            renderInputChannelSelectors();
            emitHardwareCatalogChanged();
            renderLivePinDetectionUi(true);
          } else {
            const chosen = activeBridgeDevices.find((d) => String(d.id) === String(this.value));
            if (chosen) {
              bridgeStandbyMode = false;
              const chCnt = Number(chosen.maxInputChannels) || 0;
              activeDetectedChannelCount = chCnt;
              activeDetectedDeviceName = cleanHardwareDeviceLabel(chosen.cleanName || chosen.name);
              activeDetectedDriverName = chosen.hostApi || "Audio Bridge";
              activeChannelCatalog = Array.isArray(chosen.channelsCatalog)
                ? chosen.channelsCatalog
                : buildDetectedChannelCatalog(activeDetectedDeviceName, chCnt, chosen.pinNames);
              reconcileRoutingWithCatalog(activeChannelCatalog);
              renderInputChannelSelectors();
              emitHardwareCatalogChanged();
              renderLivePinDetectionUi(true);
            }
          }
          const activeSock = asioSocket && asioSocket.readyState === 1
            ? asioSocket
            : (bridgeMonitorSocket && bridgeMonitorSocket.readyState === 1 ? bridgeMonitorSocket : null);
          if (activeSock) {
            try {
              activeSock.send(JSON.stringify({ type: "select-device", deviceId: this.value }));
            } catch (_) { }
          }
        } else {
          const lbl = this.options[this.selectedIndex] ? this.options[this.selectedIndex].textContent : "";
          await probeBrowserDeviceChannels(this.value, lbl);
        }
      };
    }
    if ($("lsCaptureBackendSelect")) {
      $("lsCaptureBackendSelect").onchange = function () {
        return runStartAction("backend", "Switching the capture driver…", () => switchCaptureBackend(this.value));
      };
      const switchCaptureBackend = async (value) => {
        const nextMode = value === "asio" ? "asio" : "device";
        activeSourceMode = nextMode;
        if (nextMode === "asio") {
          await probeLocalAudioBridge(false);
        } else {
          if (bridgeMonitorSocket) {
            try { bridgeMonitorSocket.close(); } catch (_) { }
            bridgeMonitorSocket = null;
          }
          const asioBtn = $("lsOpenAsioPanelBtn");
          if (asioBtn) asioBtn.classList.add("ls-is-hidden");
          await refreshAudioDevices(false);
        }
        if (audioCtx) {
          try {
            await releaseAudioEngine();
            await initAudioEngine(nextMode);
            showStudioMessage(
              nextMode === "asio"
                ? "Connected via Local Audio Bridge (ws://127.0.0.1:17940)."
                : "Switched to Browser WASAPI raw capture.",
              false
            );
          } catch (err) {
            showStudioMessage("Capture backend error: " + err.message, true);
          }
        }
      };
    }

    if ($("lsSoundcheckBtn")) {
      $("lsSoundcheckBtn").onclick = () => runStartAction("soundcheck", "Connecting the audio input…", async () => {
        const busyReason = engineBusyReason();
        if (busyReason) {
          showStudioMessage(busyReason, true);
          return;
        }
        const drawer = $("lsSoundcheckDrawer");
        if (drawer) {
          drawer.classList.remove("ls-is-hidden");
          drawer.style.display = "block";
          drawer.open = true;
        }
        try {
          if ($("lsCaptureBackendSelect")?.value !== "asio") {
            // Soundcheck prefers the bridge, also when it restarts an input that is running.
            const found = await probeLocalAudioBridge(true);
            if (found && $("lsCaptureBackendSelect")) $("lsCaptureBackendSelect").value = "asio";
          }
          const targetMode =
            $("lsCaptureBackendSelect") && $("lsCaptureBackendSelect").value === "asio"
              ? "asio"
              : "device";
          activeSourceMode = targetMode;
          await releaseAudioEngine();
          await initAudioEngine(targetMode);
          if (soundcheckSession && window.LiveStreamSoundcheck) {
            window.LiveStreamSoundcheck.setSoundcheckStage(
              soundcheckSession,
              window.LiveStreamSoundcheck.STAGE_VOCAL
            );
            refreshSoundcheckUi();
          }
          showStudioMessage("Audio interface connected for 3-stage soundcheck!", false);
        } catch (err) {
          showStudioMessage("Audio input error: " + err.message, true);
        }
      });
    }

    const reinitOnHwParamChange = () => {
      if (!audioCtx) return undefined;
      return runStartAction("hw", "Applying the sample rate and buffer…", async () => {
        try {
          await releaseAudioEngine();
          await initAudioEngine(activeSourceMode);
          showStudioMessage("Reconfigured audio interface sample rate / buffer settings.", false);
        } catch (err) {
          showStudioMessage("Hardware reconfig failed: " + err.message, true);
        }
      });
    };
    if ($("lsHwSampleRateSelect")) $("lsHwSampleRateSelect").onchange = reinitOnHwParamChange;
    if ($("lsHwBufferSelect")) $("lsHwBufferSelect").onchange = reinitOnHwParamChange;

    if ($("lsScStage1Btn")) {
      $("lsScStage1Btn").onclick = () => {
        if (!soundcheckSession || !window.LiveStreamSoundcheck) return;
        window.LiveStreamSoundcheck.setSoundcheckStage(
          soundcheckSession,
          window.LiveStreamSoundcheck.STAGE_VOCAL
        );
        refreshSoundcheckUi();
      };
    }
    if ($("lsScStage2Btn")) {
      $("lsScStage2Btn").onclick = () => {
        if (!soundcheckSession || !window.LiveStreamSoundcheck) return;
        window.LiveStreamSoundcheck.setSoundcheckStage(
          soundcheckSession,
          window.LiveStreamSoundcheck.STAGE_INST
        );
        refreshSoundcheckUi();
      };
    }
    if ($("lsScStage3Btn")) {
      $("lsScStage3Btn").onclick = () => {
        if (!soundcheckSession || !window.LiveStreamSoundcheck) return;
        window.LiveStreamSoundcheck.setSoundcheckStage(
          soundcheckSession,
          window.LiveStreamSoundcheck.STAGE_BOTH
        );
        refreshSoundcheckUi();
      };
    }
    if ($("lsScSingleOkCheck")) {
      $("lsScSingleOkCheck").onchange = () => refreshSoundcheckUi();
    }

    if ($("lsTestFileInput")) {
      $("lsTestFileInput").onchange = function () {
        const file = this.files && this.files[0] ? this.files[0] : null;
        if (testFileUrl) {
          URL.revokeObjectURL(testFileUrl);
          testFileUrl = null;
        }
        testFileObj = file;
        if (file) {
          testFileUrl = URL.createObjectURL(file);
          if ($("lsTestFileStatus")) {
            $("lsTestFileStatus").textContent = `Loaded: ${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`;
          }
        } else if ($("lsTestFileStatus")) {
          $("lsTestFileStatus").textContent = "No test file selected";
        }
        renderStudioControls();
      };
    }

    if ($("lsUseTestFileBtn")) {
      $("lsUseTestFileBtn").onclick = () => runStartAction("testfile", "Starting the test file…", async () => {
        const busyReason = engineBusyReason();
        if (busyReason) {
          showStudioMessage(busyReason, true);
          return;
        }
        try {
          activeSourceMode = "file";
          await releaseAudioEngine();
          await initAudioEngine("file");
          if (!monitorEnabled) {
            monitorEnabled = true;
            if ($("lsMonitorToggleBtn")) {
              $("lsMonitorToggleBtn").classList.add("is-toggled");
              $("lsMonitorToggleBtn").textContent = "Earphone Monitor: ON";
            }
            applyConfigToGraph();
          }
          if (monitorAudioEl) {
            await monitorAudioEl.play().catch(() => { });
          }
          if ($("lsTestFilePauseBtn")) {
            $("lsTestFilePauseBtn").style.display = "inline-flex";
            $("lsTestFilePauseBtn").textContent = "Pause File";
          }
          showStudioMessage(
            "Streaming test audio file into Studio EQ & Earphone Monitor. Click Go Live Now to broadcast!",
            false
          );
        } catch (err) {
          showStudioMessage("Test file error: " + err.message, true);
        }
      });
    }

    if ($("lsTestFilePauseBtn")) {
      $("lsTestFilePauseBtn").onclick = async function () {
        if (!testFileAudioEl) return;
        if (testFileAudioEl.paused) {
          await testFileAudioEl.play().catch(() => { });
          this.textContent = "Pause File";
        } else {
          testFileAudioEl.pause();
          this.textContent = "Resume File";
        }
      };
    }

    if ($("lsTestFileLoopCheck")) {
      $("lsTestFileLoopCheck").onchange = function () {
        if (testFileAudioEl) testFileAudioEl.loop = Boolean(this.checked);
      };
    }

    if ($("lsInputMode")) {
      $("lsInputMode").onchange = function () {
        activeConfig.mode = this.value === "stereo" ? "stereo" : "split";
        syncUiFromConfig();
      };
    }

    if ($("lsSwapBtn")) {
      $("lsSwapBtn").onclick = function () {
        const prevCh1 = activeConfig.ch1InputSource;
        activeConfig.ch1InputSource = activeConfig.ch2InputSource;
        activeConfig.ch2InputSource = prevCh1;
        activeConfig.swapChannels = activeConfig.ch1InputSource === "1" && activeConfig.ch2InputSource === "0"
          ? true
          : !activeConfig.swapChannels;
        syncUiFromConfig();
      };
    }

    if ($("lsVocalInputChannelSelect")) {
      const vocalSel = $("lsVocalInputChannelSelect");
      vocalSel.addEventListener("pointerdown", () => updateSelectorLiveOptionLabels(vocalSel, true));
      vocalSel.addEventListener("focus", () => updateSelectorLiveOptionLabels(vocalSel, true));
      vocalSel.onchange = function () {
        activeConfig.ch1InputSource = this.value;
        activeConfig.swapChannels = activeConfig.ch1InputSource === "1" && activeConfig.ch2InputSource === "0";
        syncUiFromConfig();
      };
    }

    if ($("lsInstInputChannelSelect")) {
      const instSel = $("lsInstInputChannelSelect");
      instSel.addEventListener("pointerdown", () => updateSelectorLiveOptionLabels(instSel, true));
      instSel.addEventListener("focus", () => updateSelectorLiveOptionLabels(instSel, true));
      instSel.onchange = function () {
        ch2AutoMutedBySingleCh = false;
        activeConfig.ch2InputSource = this.value;
        activeConfig.swapChannels = activeConfig.ch1InputSource === "1" && activeConfig.ch2InputSource === "0";
        syncUiFromConfig();
      };
    }

    if ($("lsVocalDetectInputBtn")) {
      $("lsVocalDetectInputBtn").onclick = () => toggleInputChannelAutoDetect("vocal");
    }
    if ($("lsInstDetectInputBtn")) {
      $("lsInstDetectInputBtn").onclick = () => toggleInputChannelAutoDetect("inst");
    }

    if ($("lsInstMuteBtn")) {
      $("lsInstMuteBtn").onclick = function () {
        activeConfig.inst.mute = !activeConfig.inst.mute;
        syncUiFromConfig();
      };
    }
    if ($("lsVocalMuteBtn")) {
      $("lsVocalMuteBtn").onclick = function () {
        activeConfig.vocal.mute = !activeConfig.vocal.mute;
        syncUiFromConfig();
      };
    }

    if ($("lsInstSoloBtn")) {
      $("lsInstSoloBtn").onclick = function () {
        soloChannel = soloChannel === "inst" ? null : "inst";
        if (soloChannel && !monitorEnabled) {
          monitorEnabled = true;
          if ($("lsMonitorToggleBtn")) {
            $("lsMonitorToggleBtn").classList.add("is-toggled");
            $("lsMonitorToggleBtn").textContent = "Earphone Monitor: ON";
          }
        }
        $("lsInstSoloBtn").classList.toggle("is-solo-active", soloChannel === "inst");
        if ($("lsVocalSoloBtn")) $("lsVocalSoloBtn").classList.remove("is-solo-active");
        applyConfigToGraph();
      };
    }

    if ($("lsVocalSoloBtn")) {
      $("lsVocalSoloBtn").onclick = function () {
        soloChannel = soloChannel === "vocal" ? null : "vocal";
        if (soloChannel && !monitorEnabled) {
          monitorEnabled = true;
          if ($("lsMonitorToggleBtn")) {
            $("lsMonitorToggleBtn").classList.add("is-toggled");
            $("lsMonitorToggleBtn").textContent = "Earphone Monitor: ON";
          }
        }
        $("lsVocalSoloBtn").classList.toggle("is-solo-active", soloChannel === "vocal");
        if ($("lsInstSoloBtn")) $("lsInstSoloBtn").classList.remove("is-solo-active");
        applyConfigToGraph();
      };
    }

    if ($("lsVocalCompBtn")) {
      $("lsVocalCompBtn").onclick = function () {
        activeConfig.vocal.comp = !activeConfig.vocal.comp;
        syncUiFromConfig();
      };
    }

    if ($("lsInstCompBtn")) {
      $("lsInstCompBtn").onclick = function () {
        activeConfig.inst.comp = !activeConfig.inst.comp;
        syncUiFromConfig();
      };
    }

    if ($("lsVocalPolarityBtn")) {
      $("lsVocalPolarityBtn").onclick = function () {
        activeConfig.vocal.polarity = !activeConfig.vocal.polarity;
        syncUiFromConfig();
      };
    }

    if ($("lsInstPolarityBtn")) {
      $("lsInstPolarityBtn").onclick = function () {
        activeConfig.inst.polarity = !activeConfig.inst.polarity;
        syncUiFromConfig();
      };
    }

    if ($("lsVocalGateBtn")) {
      $("lsVocalGateBtn").onclick = function () {
        activeConfig.vocal.gate = !activeConfig.vocal.gate;
        syncUiFromConfig();
      };
    }

    if ($("lsInstGateBtn")) {
      $("lsInstGateBtn").onclick = function () {
        activeConfig.inst.gate = !activeConfig.inst.gate;
        syncUiFromConfig();
      };
    }

    if ($("lsVocalEqBypassBtn")) {
      $("lsVocalEqBypassBtn").onclick = function () {
        activeConfig.vocal.eqBypass = !activeConfig.vocal.eqBypass;
        syncUiFromConfig();
      };
    }

    if ($("lsInstEqBypassBtn")) {
      $("lsInstEqBypassBtn").onclick = function () {
        activeConfig.inst.eqBypass = !activeConfig.inst.eqBypass;
        syncUiFromConfig();
      };
    }

    if ($("lsVocalHpfSlope")) {
      $("lsVocalHpfSlope").onchange = function () {
        activeConfig.vocal.hpfSlope = Number(this.value) === 24 ? 24 : 12;
        syncUiFromConfig();
      };
    }

    if ($("lsInstHpfSlope")) {
      $("lsInstHpfSlope").onchange = function () {
        activeConfig.inst.hpfSlope = Number(this.value) === 24 ? 24 : 12;
        syncUiFromConfig();
      };
    }

    if ($("lsVocalDeessMode")) {
      $("lsVocalDeessMode").onchange = function () {
        activeConfig.vocal.deessWideband = this.value === "wide";
        syncUiFromConfig();
      };
    }

    if ($("lsVocalCompMode")) {
      $("lsVocalCompMode").onchange = function () {
        activeConfig.vocal.compPeakMode = this.value === "peak";
        syncUiFromConfig();
      };
    }

    if ($("lsInstCompMode")) {
      $("lsInstCompMode").onchange = function () {
        activeConfig.inst.compPeakMode = this.value === "peak";
        syncUiFromConfig();
      };
    }

    if ($("lsVocalSendMode")) {
      $("lsVocalSendMode").onchange = function () {
        activeConfig.vocal.preFaderSend = this.value === "pre";
        syncUiFromConfig();
      };
    }

    if ($("lsInstSendMode")) {
      $("lsInstSendMode").onchange = function () {
        activeConfig.inst.preFaderSend = this.value === "pre";
        syncUiFromConfig();
      };
    }

    if ($("lsReverbPresetSelect")) {
      $("lsReverbPresetSelect").onchange = function () {
        const key = this.value || "medium_prayer_hall";
        activeConfig.reverb.preset = key;
        const catalogPreset =
          window.LiveStreamDsp &&
          window.LiveStreamDsp.FX_CATALOG &&
          window.LiveStreamDsp.FX_CATALOG.reverb &&
          window.LiveStreamDsp.FX_CATALOG.reverb.presets &&
          window.LiveStreamDsp.FX_CATALOG.reverb.presets[key] &&
          window.LiveStreamDsp.FX_CATALOG.reverb.presets[key].params;
        const hallPreset =
          catalogPreset ||
          (window.LiveStreamDsp && window.LiveStreamDsp.HALL_IR_PRESETS && window.LiveStreamDsp.HALL_IR_PRESETS[key]);
        if (hallPreset) {
          activeConfig.reverb.decay = hallPreset.decay;
          activeConfig.reverb.preDelayMs = hallPreset.preDelayMs;
          if (hallPreset.toneHz !== undefined) activeConfig.reverb.toneHz = hallPreset.toneHz;
          if (hallPreset.roomSize !== undefined) activeConfig.reverb.roomSize = hallPreset.roomSize;
          if (hallPreset.stereoWidth !== undefined) activeConfig.reverb.stereoWidth = hallPreset.stereoWidth;
        }
        customReverbIrBuffer = null;
        customReverbIrName = "";
        if ($("lsReverbIrStatus")) $("lsReverbIrStatus").textContent = "Synth IR";
        syncUiFromConfig();
        rebuildHallConvolverBuffer();
      };
    }

    if ($("lsReverbCustomIrInput")) {
      $("lsReverbCustomIrInput").onchange = async function () {
        const file = this.files && this.files[0] ? this.files[0] : null;
        if (!file) return;
        try {
          if (!audioCtx) await initAudioEngine();
          const buf = await file.arrayBuffer();
          customReverbIrBuffer = await audioCtx.decodeAudioData(buf);
          customReverbIrName = file.name;
          if ($("lsReverbIrStatus")) $("lsReverbIrStatus").textContent = file.name.slice(0, 16);
          rebuildHallConvolverBuffer();
          drawChannelProcCanvas();
          showStudioMessage(`Loaded custom Mandir Hall IR "${file.name}".`, false);
        } catch (err) {
          showStudioMessage("Could not load custom IR (.wav): " + err.message, true);
        } finally {
          this.value = "";
        }
      };
    }

    if ($("lsReverbIrResetBtn")) {
      $("lsReverbIrResetBtn").onclick = function () {
        customReverbIrBuffer = null;
        customReverbIrName = "";
        if ($("lsReverbIrStatus")) $("lsReverbIrStatus").textContent = "Synth IR";
        rebuildHallConvolverBuffer();
        drawChannelProcCanvas();
      };
    }

    if ($("lsMasterBypassBtn")) {
      $("lsMasterBypassBtn").onclick = function () {
        activeConfig.master.bypass = !activeConfig.master.bypass;
        syncUiFromConfig();
      };
    }

    if ($("lsGlueCompBtn")) {
      $("lsGlueCompBtn").onclick = function () {
        activeConfig.master.glueComp = activeConfig.master.glueComp === false;
        syncUiFromConfig();
      };
    }

    if ($("lsLevelerBtn")) {
      $("lsLevelerBtn").onclick = function () {
        activeConfig.master.loudnessLeveler = activeConfig.master.loudnessLeveler === false;
        syncUiFromConfig();
      };
    }
    if ($("lsLevelerTargetSelect")) {
      $("lsLevelerTargetSelect").onchange = function () {
        activeConfig.master.loudnessTargetLufs = Number(this.value) || -16;
        syncUiFromConfig();
      };
    }

    if ($("lsLimiterBtn")) {
      $("lsLimiterBtn").onclick = function () {
        activeConfig.master.limiter = activeConfig.master.limiter === false;
        syncUiFromConfig();
      };
    }

    if ($("lsBroadcastMuteBtn")) {
      $("lsBroadcastMuteBtn").onclick = function () {
        broadcastMuted = !broadcastMuted;
        this.classList.toggle("is-muted-active", broadcastMuted);
        this.textContent = broadcastMuted ? "Broadcast Muted (On-Air Silence)" : "Mute Broadcast";
        applyConfigToGraph();
      };
    }

    if ($("lsMonitorToggleBtn")) {
      $("lsMonitorToggleBtn").onclick = async function () {
        try {
          if (!audioCtx) await initAudioEngine();
          monitorEnabled = !monitorEnabled;
          this.classList.toggle("is-toggled", monitorEnabled);
          this.textContent = monitorEnabled ? "Earphone Monitor: ON" : "Earphone Monitor: OFF";
          applyConfigToGraph();
          if (monitorEnabled && monitorAudioEl) {
            await monitorAudioEl.play().catch(() => { });
          }
        } catch (err) {
          showStudioMessage("Could not start earphone monitor: " + err.message, true);
        }
      };
    }

    if ($("lsMonitorVol")) {
      $("lsMonitorVol").oninput = function () {
        monitorVolume = Number(this.value) / 100;
        if ($("lsMonitorVolVal")) $("lsMonitorVolVal").textContent = `${this.value}%`;
        applyConfigToGraph();
      };
    }

    if ($("lsMonitorOutputSelect")) {
      $("lsMonitorOutputSelect").onchange = async function () {
        if (monitorAudioEl && typeof monitorAudioEl.setSinkId === "function") {
          try {
            await monitorAudioEl.setSinkId(this.value || "");
          } catch (err) {
            showStudioMessage("Could not switch monitor output: " + err.message, true);
          }
        }
      };
    }

    if ($("lsPresetSelect")) {
      $("lsPresetSelect").onchange = function () {
        const chosen = presets.find((p) => p.id === this.value);
        if (chosen && chosen.config) {
          activeConfig = JSON.parse(JSON.stringify(chosen.config));
          syncUiFromConfig();
          if (nodes && audioCtx && nodes.convolver) {
            nodes.convolver.buffer = buildImpulseResponse(audioCtx, activeConfig.reverb.decay || 1.4);
          }
          if ($("lsDeletePresetBtn")) {
            $("lsDeletePresetBtn").disabled = chosen.isBuiltIn;
          }
        }
      };
    }

    if ($("lsExportPresetBtn")) {
      $("lsExportPresetBtn").onclick = () => {
        const selId = $("lsPresetSelect")?.value || "preset";
        const payload = {
          version: 2,
          exportedAt: new Date().toISOString(),
          name: ($("lsPresetSelect")?.options[$("lsPresetSelect").selectedIndex]?.textContent || "Bhajan Studio Preset").trim(),
          config: activeConfig
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${selId.replace(/[^a-z0-9_-]/gi, "_")}.preset.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      };
    }

    if ($("lsImportPresetFileInput")) {
      $("lsImportPresetFileInput").onchange = async function () {
        const file = this.files && this.files[0] ? this.files[0] : null;
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          const cfg = parsed.config || parsed;
          if (!cfg || !cfg.vocal || !cfg.inst || !cfg.master) {
            throw new Error("Invalid preset JSON structure");
          }
          activeConfig = cfg;
          syncUiFromConfig();
          if (nodes && audioCtx && nodes.convolver) {
            nodes.convolver.buffer = buildImpulseResponse(audioCtx, activeConfig.reverb.decay || 1.4);
          }
          showStudioMessage(`Loaded preset JSON "${parsed.name || file.name}".`, false);
        } catch (err) {
          showStudioMessage("Preset import failed: " + err.message, true);
        } finally {
          this.value = "";
        }
      };
    }

    if ($("lsSavePresetBtn")) {
      $("lsSavePresetBtn").onclick = async function () {
        const answer = await UiKit.askInPage({
          title: "Save the preset",
          fields: [{ label: "Name of this EQ and effects preset", value: "Mandir Custom Mix", required: true }],
          okLabel: "Save"
        });
        const name = answer ? answer[0] : "";
        if (!name || !name.trim()) return;
        try {
          const res = await fetch("/api/admin/live-stream/presets", {
            method: "POST",
            credentials: "same-origin",
            headers: apiHeaders(),
            body: JSON.stringify({ name: name.trim(), config: activeConfig })
          });
          const data = await res.json();
          if (!res.ok || !data.success) throw new Error(data.error || "Save failed");

          presets = presets.filter((p) => p.id !== data.preset.id && p.name !== data.preset.name);
          presets.push(data.preset);
          renderPresetOptions(data.preset.id);
          showStudioMessage(`Preset "${data.preset.name}" saved to database.`, false);
        } catch (err) {
          showStudioMessage(err.message, true);
        }
      };
    }

    if ($("lsDeletePresetBtn")) {
      $("lsDeletePresetBtn").onclick = async function () {
        const selId = $("lsPresetSelect") ? $("lsPresetSelect").value : "";
        const chosen = presets.find((p) => p.id === selId);
        if (!chosen || chosen.isBuiltIn || !chosen.dbId) return;
        if (!(await UiKit.confirmInPage(`Delete custom preset "${chosen.name}"?`, { title: "Delete the preset", okLabel: "Delete", danger: true }))) return;
        try {
          const res = await fetch(`/api/admin/live-stream/presets/${chosen.dbId}`, {
            method: "DELETE",
            credentials: "same-origin",
            headers: apiHeaders()
          });
          if (!res.ok) throw new Error("Failed to delete preset");
          presets = presets.filter((p) => p.id !== chosen.id);
          renderPresetOptions(presets[0] ? presets[0].id : null);
          showStudioMessage(`Deleted preset "${chosen.name}".`, false);
        } catch (err) {
          showStudioMessage(err.message, true);
        }
      };
    }

    if ($("lsGoLiveBtn")) $("lsGoLiveBtn").onclick = () => runStartAction("golive", "Starting the broadcast…", goLive);
    if ($("lsStopBtn")) $("lsStopBtn").onclick = stopBroadcast;
    if ($("lsClearNowSingingBtn")) $("lsClearNowSingingBtn").onclick = () => setNowSingingItem(null);

    if ($("lsLoadDateBhajansBtn")) {
      $("lsLoadDateBhajansBtn").onclick = () => loadPlanForDate($("lsSessionDateInput")?.value || "");
    }

    // Problems of the running take, for the REC pill: shown while recording, not only after Stop.
    function recordingWarnings(st) {
      const warn = [];
      const mb = (n) => (n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0);
      if (st.lostBytes > 0) warn.push(`${mb(st.lostBytes)} MB of audio lost`);
      else if (st.unsavedBytes > 0) warn.push(`the disk is not accepting the stems: ${mb(st.unsavedBytes)} MB waiting in memory`);
      else if (st.writeErrorCount > 0) warn.push(`${st.writeErrorCount} write error${st.writeErrorCount === 1 ? "" : "s"}`);
      if (st.gapCount > 0) warn.push(`${st.gapCount} gap${st.gapCount === 1 ? "" : "s"} of silence`);
      if (st.lowSpace) warn.push(Number.isFinite(st.freeBytes) ? `${(st.freeBytes / 1073741824).toFixed(1)} GB free` : "low disk space");
      return warn;
    }

    // While the browser writes the stems (the bridge watches its own disk): free space every 5 s, a warning
    // below 2 GB, and below 256 MB the take ends cleanly with both stems valid.
    async function checkRecordingSpace() {
      const R = window.LiveStudioRecorder;
      if (!R || !R.isRecording() || stoppingRecording || typeof R.noteFreeSpace !== "function") return;
      const st = R.getState();
      if (st.externalStems) return;
      let free = null;
      try {
        if (st.storageBackend === "bridge_folder" && bridgeStorage && bridgeStorage.isOpen()) {
          const info = await bridgeStorage.refreshInfo();
          free = info && info.storage ? Number(info.storage.freeBytes) : null;
        } else if (st.storageBackend === "opfs_vault") {
          const est = await R.getDiskEstimate();
          free = est && est.supported ? est.availableBytes : null;
        }
      } catch (_) {
        return;
      }
      if (free == null || !Number.isFinite(free)) return;
      if (R.noteFreeSpace(free).mustStop && !stoppingRecording) {
        showStudioMessage(`Recording stopped: only ${Math.round(free / 1048576)} MB free for the recordings. Both stems are closed and kept.`, true);
        stopRecordingWorkflow();
      }
    }

    function updateRecorderUi() {
      const rec = window.LiveStudioRecorder;
      const recording = Boolean(rec && rec.isRecording());
      if (rec) studioStore.set({ recording: rec.getStats() });
      const pill = $("lsRecStatusPill");
      const statsEl = $("lsRecStatsText");
      if (pill) pill.style.display = recording ? "inline-flex" : "none";
      if (recording && statsEl) {
        const st = rec.getStats();
        const mb = (st.totalBytes / (1024 * 1024)).toFixed(1);
        const warn = recordingWarnings(st);
        statsEl.textContent = `REC ${formatTsMmSs(st.elapsedSeconds)} · ${mb} MB` + (warn.length ? ` · ⚠ ${warn.join(" · ")}` : "");
        if (pill) {
          pill.classList.toggle("ls-rec-pill-warn", warn.length > 0);
          pill.title = warn.length ? `${warn.join("; ")}${st.lastWriteError ? `. Last error: ${st.lastWriteError}` : ""}` : "";
        }
        if (Date.now() - lastSpaceCheckAt >= 5000) {
          lastSpaceCheckAt = Date.now();
          checkRecordingSpace();
        }
      } else if (pill) {
        pill.classList.remove("ls-rec-pill-warn");
        pill.title = "";
      }
      renderStudioControls();
      syncWorkletCapture();
      // No deleting a recording while recording or live (the click checks again).
      const delBtn = $("lsVaultDeleteBtn");
      if (delBtn) {
        const busy = recording || isLive || Boolean(rec && rec.isStreamCopyActive && rec.isStreamCopyActive());
        delBtn.disabled = busy;
        delBtn.title = busy ? "Not while recording or live." : "Move this recording to the Deleted folder (asks first).";
        if (busy && $("lsVaultDeleteConfirm")) $("lsVaultDeleteConfirm").classList.add("ls-is-hidden");
      }
    }

    async function startRecordingWorkflow(alsoGoLive) {
      if (!window.LiveStudioRecorder) {
        showStudioMessage("Recorder module failed to load. Please hard refresh.", true);
        return;
      }
      try {
        if (!audioCtx && $("lsCaptureBackendSelect")?.value !== "asio") {
          await probeLocalAudioBridge(true);
        }
        await initAudioEngine();
        const wantsBothStems =
          Boolean($("lsRecDryCh1Check")?.checked) && Boolean($("lsRecDryCh2Check")?.checked);
        // Two independent stems require a verified 2-channel source. A missing soundcheck session is
        // treated as "not verified" (evaluateReadiness(null) blocks) instead of silently skipping the check.
        if (window.LiveStreamSoundcheck && activeConfig.mode === "split" && wantsBothStems) {
          soundcheckSession.swapChannels = Boolean(activeConfig.swapChannels);
          soundcheckSession.singleChannelAllowed = Boolean($("lsScSingleOkCheck")?.checked);
          const readiness = window.LiveStreamSoundcheck.evaluateReadiness(soundcheckSession, {
            requireDualInput: true
          });
          if (!soundcheckSession && readiness) {
            readiness.message = "Start the audio soundcheck so CH1/CH2 isolation can be verified before recording.";
          }
          if (!readiness.canRecordDualStems) {
            refreshSoundcheckUi();
            const drawer = $("lsSoundcheckDrawer");
            if (drawer) drawer.open = true;
            showStudioMessage(
              "Dual-input check blocked startRecording: " +
              (readiness.message || "2 independent channels required. Check USB driver / ASIO Bridge or enable 'Allow 1-Ch Mode'."),
              true
            );
            updateRecorderUi();
            return;
          }
          if (readiness.severity === "warn") {
            refreshSoundcheckUi();
          }
        }
        if (nodes && nodes.dryWorkletNode && nodes.dryWorkletNode.port) {
          try {
            nodes.dryWorkletNode.port.postMessage({ type: "capture", on: true });
            workletCapture.dry = true;
            nodes.dryWorkletNode.port.postMessage({ type: "reset-clock" });
          } catch (_) { }
        }
        const dlList = $("lsFallbackDownloadsList");
        if (dlList) dlList.innerHTML = "";
        const typedDate = ($("lsSessionDateInput")?.value || boot.sessionDate || "").trim();
        // The bridge and the browser must agree on the take's folder, so the date is settled here.
        const d = /^\d{4}-\d{2}-\d{2}$/.test(typedDate) ? typedDate : new Date().toISOString().slice(0, 10);
        const recOptions = {
          sessionDate: d,
          bitDepth: Number($("lsDryBitDepthSelect")?.value || 24),
          publishBitrateKbps: Number($("lsPublishBitrateSelect")?.value || 112),
          sampleRate: (audioCtx && audioCtx.sampleRate) || 48000,
          hardwareCaptureFormat: activeHardwareCaptureFormat,
          recordDryCh1: Boolean($("lsRecDryCh1Check")?.checked),
          recordDryCh2: Boolean($("lsRecDryCh2Check")?.checked)
        };
        // Bridge mode: the bridge writes CH1 / CH2 itself, straight from the interface (bit-exact, on the
        // interface clock, unaffected by the browser). If it cannot, the browser records them as before.
        let bridgeStemNote = "";
        // A storage connection that just dropped comes back first (up to 5 s), rather than the stems
        // quietly going to the browser instead of the bridge (audit P3.5).
        if (activeSourceMode === "asio" && (lastBridgeInfoMeta?.capabilities || []).includes("record-stems")) {
          await waitForBridgeStorage(5000);
        }
        if (activeSourceMode === "asio" && bridgeStemsAvailable()) {
          // The bridge starts first, into a folder of this take's own: if it refuses, nothing exists yet
          // that would need cleaning up (a failed start once deleted the live stream copy's whole folder).
          const R = window.LiveStudioRecorder;
          let take = R.planTake(d);
          let started = null;
          let bridgeErr = null;
          for (let attempt = 0; attempt < 3 && !started; attempt += 1) {
            try {
              started = await bridgeStorage.recordStart(d, take.sessionUid);
            } catch (err) {
              bridgeErr = err;
              if (!err || err.bridgeCode !== "exists") break; // (a DOMException's own .code is a number)
              // That folder already holds a take (from before a reload): the next take number.
              const m = /^(.*)_take(\d+)$/.exec(take.sessionUid);
              const base = m ? m[1] : take.sessionUid;
              const live = R.getStreamCopyStats();
              const link = take.liveReferenceSession ||
                (live && live.active && live.sessionUid === base ? { sessionDate: d, sessionUid: base } : null);
              take = { sessionUid: `${base}_take${m ? Number(m[2]) + 1 : 2}`, liveReferenceSession: link };
            }
          }
          if (started) {
            try {
              await R.startRecording(Object.assign({}, recOptions, {
                externalStems: true,
                bitDepth: 24,
                sessionUid: take.sessionUid,
                liveReferenceSession: take.liveReferenceSession
              }));
            } catch (err) {
              // A bridge take nobody would stop: end it (its few seconds of stems stay on disk).
              await bridgeStorage.recordStop().catch(() => { });
              throw err;
            }
            R.updateExternalStemProgress(started.recording || {});
            bridgeStemNote = started.recording && started.recording.bitExact
              ? " Stems are recorded bit-exact by the audio bridge."
              : " Stems are recorded by the audio bridge.";
            if (started.recording && started.recording.lowSpace) {
              const gb = (Number(started.recording.freeBytes) / 1073741824).toFixed(1);
              bridgeStemNote += ` Only ${gb} GB free on the recordings drive (about 1.2 GB per hour).`;
            }
          } else {
            await R.startRecording(recOptions);
            bridgeStemNote = ` (The bridge could not record the stems: ${bridgeErr ? bridgeErr.message : "no answer"} The browser records them instead.)`;
          }
        } else {
          await window.LiveStudioRecorder.startRecording(recOptions);
        }
        bridgeAutoStopSeen = false;
        unexportedRecordingGuard = true;
        if (typeof window.armStudioHistoryGuard === "function") {
          window.armStudioHistoryGuard();
        }
        clearInterval(recStatsTimer);
        recStatsTimer = setInterval(updateRecorderUi, 500);
        updateRecorderUi();

        if (alsoGoLive) {
          await goLive();
        } else {
          const recState = window.LiveStudioRecorder.getState();
          const bridgeInfo = window.LiveStudioRecorder.getBridgeStorageInfo ? window.LiveStudioRecorder.getBridgeStorageInfo() : null;
          const where = recState.storageBackend === "bridge_folder"
            ? `recordings folder "${(bridgeInfo && bridgeInfo.path) || "BhajanPlanner"}"`
            : recState.storageBackend === "user_folder"
              ? `SSD folder "${recState.folderName}"`
              : (recState.storageBackend === "opfs_vault"
                ? "the browser's own storage on this laptop's drive C: (BhajanPlanner/Recordings)"
                : "browser recording buffer");
          // The bridge is selected but its recordings folder is not connected: the stems go to drive C: instead,
          // which was not said (audit P7.5).
          const offBridge = activeSourceMode === "asio" && recState.storageBackend !== "bridge_folder";
          const offBridgeNote = offBridge
            ? " The audio bridge's recordings folder is not connected, so the stems are NOT in its folder. Stop, reconnect the bridge (Start bridge) and record again to keep them on its drive."
            : "";
          showStudioMessage(
            `Lossless multitrack capture started -> ${where}.${bridgeStemNote}${offBridgeNote}`,
            offBridge || Boolean(bridgeStemNote && bridgeStemNote.startsWith(" ("))
          );
        }
      } catch (err) {
        updateRecorderUi();
        showStudioMessage("Failed to start recording: " + err.message, true);
      }
    }


    // The session an upload belongs to, for the date the studio shows: the session open in the DAW, else
    // the recording just made, and only when it is from that date (a render of another day's session once
    // went up as this session's master).
    function sessionUidForDate(sDate) {
      const R = window.LiveStudioRecorder;
      const open = R && typeof R.getOpenSession === "function" ? R.getOpenSession() : null;
      if (open && open.sessionDate === sDate) return open.sessionUid;
      if (lastRecordedResult && lastRecordedResult.sessionDate === sDate) return lastRecordedResult.projectUid;
      return null;
    }

    function resolveStructuredR2Key(artifactName, meta) {
      const m = meta || {};
      const sDate = m.sessionDate || ($("lsSessionDateInput")?.value || boot.sessionDate || "").trim();
      const sUid = m.sessionUid || sessionUidForDate(sDate) || `session-${sDate || new Date().toISOString().slice(0, 10)}`;
      if (window.LiveStudioRecorder && typeof window.LiveStudioRecorder.buildStructuredR2Key === "function") {
        return window.LiveStudioRecorder.buildStructuredR2Key(sDate, sUid, artifactName);
      }
      return `recordings/${sDate || "session"}/${sUid}/${artifactName}`;
    }

    async function syncInitialStudioProject(res) {
      try {
        const sDate = ($("lsSessionDateInput")?.value || boot.sessionDate || "").trim();
        const title = ($("lsR2TitleInput")?.value || $("lsTitleInput")?.value || `Bhajan Session – ${sDate}`).trim();
        const manifest = {
          version: 1,
          projectUid: res.projectUid,
          sessionDate: sDate,
          title,
          sampleRate: res.sampleRate || 48000,
          bitDepth: 24,
          channelConfig: res.channelConfig || "dual_mono_split",
          durationSeconds: res.durationSeconds || 0,
          localFiles: {
            ch1DryWav: res.dryCh1File ? res.dryCh1File.name : null,
            ch2DryWav: res.dryCh2File ? res.dryCh2File.name : null,
            liveRefMp3: res.masterFile ? res.masterFile.name : null
          },
          timestamps: capturedTimestamps.slice(),
          activeFxConfig: activeConfig ? JSON.parse(JSON.stringify(activeConfig)) : null,
          publicationStatus: "draft"
        };
        const saved = await fetch("/api/admin/live-stream/projects", {
          method: "POST",
          credentials: "same-origin",
          headers: apiHeaders(),
          body: JSON.stringify({
            project_uid: res.projectUid,
            session_date: sDate,
            title,
            sample_rate: manifest.sampleRate,
            bit_depth: 24,
            channel_config: manifest.channelConfig,
            duration_seconds: manifest.durationSeconds,
            local_files: manifest.localFiles,
            publication_status: "draft",
            manifest
          })
        });
        // The answer was not looked at: a refused request (signed out, say) left the server without the
        // project, without a word (audit P7.5).
        if (!saved.ok) {
          let why = `HTTP ${saved.status}`;
          try {
            why = (await saved.json()).error || why;
          } catch { }
          throw new Error(why);
        }
      } catch (err) {
        showStudioMessage(
          `The stems are saved on this laptop, but the server did not record the session's project (${err.message}). ` +
            "Save the project from the DAW later.",
          true
        );
      }
    }

    // SHA-256 of a stem's PCM: the bridge hashes files in its folder itself; others are read in 8 MB slices.
    async function hashStemPcm(file, header) {
      if (typeof file.sha256 === "function") {
        const res = await file.sha256();
        if (res && res.pcmSha256) return res.pcmSha256;
      }
      const C = window.LiveStreamContainers;
      if (!C || typeof C.createSha256 !== "function") return null;
      const h = C.createSha256();
      const end = header.dataOffset + header.dataBytes;
      for (let off = header.dataOffset; off < end; off += 8 * 1024 * 1024) {
        h.update(new Uint8Array(await file.slice(off, Math.min(end, off + 8 * 1024 * 1024)).arrayBuffer()));
      }
      return h.digestHex();
    }

    /**
     * After Stop: both stems' format, length (sample-aligned) and fingerprint, compared with the one the
     * bridge took while recording; the result and the console settings of the session go into its journal.
     */
    async function checkStemsAndStartJournal(res, bridgeStop) {
      const FS = window.LiveStreamFinishSession;
      const J = window.LiveStreamSessionJournal;
      if (!FS || !J || !window.LiveStudioRecorder || typeof window.LiveStudioRecorder.sessionJournal !== "function") return null;
      try {
        showStudioMessage("Checking the stems (length, alignment, fingerprints)...", false);
        const recorded = {};
        ((bridgeStop && bridgeStop.files) || []).forEach((f) => {
          if (/^Ch1_/i.test(f.name || "")) recorded.ch1 = f.pcmSha256 || null;
          if (/^Ch2_/i.test(f.name || "")) recorded.ch2 = f.pcmSha256 || null;
        });
        const verification = await FS.verifyStems(
          [{ role: "ch1", file: res.dryCh1File }, { role: "ch2", file: res.dryCh2File }],
          { hashPcm: hashStemPcm, recorded, bitExact: res.stemsBitExact, source: res.stemsRecordedBy || null }
        );
        const store = await window.LiveStudioRecorder.sessionJournal({ sessionDate: res.sessionDate, sessionUid: res.sessionUid });
        if (store) {
          await store.update((j, c) => J.recordStems(j, verification, c));
          await store.update((j, c) => J.recordConsole(j, JSON.parse(JSON.stringify(activeConfig)), c));
        }
        res.stemVerification = verification;
        const frames = verification.stems[0] && verification.stems[0].frames;
        const matched = verification.stems.filter((s) => s.recordedPcmSha256 && s.pcmSha256 === s.recordedPcmSha256).length;
        showStudioMessage(
          verification.ok
            ? `Stems checked: ${verification.bitExact ? "bit-exact, " : ""}sample-aligned (${Number(frames || 0).toLocaleString("en-US")} frames each)` +
              (matched ? `, ${matched === 2 ? "both" : "one"} identical to what the bridge recorded.` : ".") + " Ready for the DAW."
            : `Stem check: ${verification.problems.join(" ")}`,
          !verification.ok
        );
        return verification;
      } catch (err) {
        showStudioMessage(`The stems could not be checked: ${err.message}`, true);
        return null;
      }
    }

    // One Stop at a time: the button, the bridge stopping by itself and the free-space check can all ask.
    async function stopRecordingWorkflow() {
      if (!window.LiveStudioRecorder || !window.LiveStudioRecorder.isRecording() || stoppingRecording) return;
      stoppingRecording = true;
      renderStudioControls();
      try {
        await finishRecordingWorkflow();
      } finally {
        stoppingRecording = false;
        renderStudioControls();
        syncWorkletCapture();
      }
    }
    requestRecordingStop = stopRecordingWorkflow;

    async function finishRecordingWorkflow() {
      try {
        clearInterval(recStatsTimer);
        if (nodes && nodes.dryWorkletNode && nodes.dryWorkletNode.port) {
          try {
            nodes.dryWorkletNode.port.postMessage({ type: "flush" });
          } catch (_) { }
          await new Promise((r) => setTimeout(r, 60));
        }
        let bridgeStop = null;
        if (window.LiveStudioRecorder.getState().externalStems) {
          try {
            // The stop must reach the bridge, or it goes on recording: wait for its connection (up to 15 s).
            await waitForBridgeStorage(15000);
            const stopped = await bridgeStorage.recordStop();
            bridgeStop = (stopped && stopped.recording) || null;
            window.LiveStudioRecorder.updateExternalStemProgress((stopped && stopped.recording) || {});
          } catch (bridgeErr) {
            showStudioMessage(`The audio bridge did not confirm the stop (${bridgeErr.message}). The stems written so far are kept.`, true);
          }
        }
        const res = await window.LiveStudioRecorder.stopRecording(capturedTimestamps);
        updateRecorderUi();
        if (!res) return;

        lastRecordedResult = res;
        // Raw stems stay on the SSD. Publishing unlocks only after a final mix is rendered in the DAW.
        if ($("lsR2SourceLabel") && !customPublishFile) {
          $("lsR2SourceLabel").textContent = "Raw stems saved on the SSD. Edit and render the final mix in the DAW, preview it, then upload.";
        }
        if ($("lsDawAutoLoadRecBtn")) {
          $("lsDawAutoLoadRecBtn").disabled = !(res.dryCh1File || res.dryCh2File || res.masterFile);
        }

        const integrityIssues = [];
        if (res.droppedFrames > 0 || res.writeErrorCount > 0) {
          integrityIssues.push(`${res.droppedFrames || 0} dropped frames / ${res.writeErrorCount || 0} write errors`);
        }
        if (res.lostAudioBytes > 0) {
          integrityIssues.push(`${(res.lostAudioBytes / 1048576).toFixed(1)} MB of audio could not be written and is silence`);
        }
        const gaps = (bridgeStop && Array.isArray(bridgeStop.gaps)) ? bridgeStop.gaps : [];
        if (gaps.length) {
          const rate = Number(bridgeStop.sampleRate) || 48000;
          const sec = gaps.reduce((n, g) => n + (Number(g.frames) || 0), 0) / rate;
          integrityIssues.push(`${gaps.length} stretch${gaps.length === 1 ? "" : "es"} of silence (${sec.toFixed(1)} s) where audio could not be written`);
        }
        if (bridgeStop && bridgeStop.stopReason && bridgeStop.stopReason !== "stopped") {
          integrityIssues.push(bridgeStop.stopReason === "disk_full" ? "stopped early: the recordings drive was nearly full" : "stopped early by a writer error");
        }
        if (res.dryCh1File && res.dryCh1File.size < 44) integrityIssues.push("Ch1 WAV empty");
        if (res.dryCh2File && res.dryCh2File.size < 44) integrityIssues.push("Ch2 WAV empty");

        syncInitialStudioProject(res);

        const dlList = $("lsFallbackDownloadsList");
        if (dlList) {
          dlList.innerHTML = "";
          if (res.dryCh1File || res.dryCh2File || res.masterFile) {
            const openDawBtn = document.createElement("button");
            openDawBtn.type = "button";
            openDawBtn.className = "ls-btn ls-btn-primary";
            openDawBtn.textContent = "Edit in Post-Production DAW →";
            openDawBtn.onclick = () => openRecordingInDaw(res, openDawBtn);
            dlList.appendChild(openDawBtn);
          }
          if (Array.isArray(res.fallbackDownloads)) {
            res.fallbackDownloads.forEach((item) => {
              const a = document.createElement("a");
              a.className = "ls-btn ls-btn-mini";
              a.download = item.filename;
              a.style.textDecoration = "none";
              a.textContent = `Download ${item.label}`;
              if (item.blob && item.blob.lazy) {
                // Already on this laptop's SSD: copied out only if this button is pressed.
                a.href = "#";
                a.title = "This file is already saved in the recordings folder on this laptop.";
                a.onclick = async (ev) => {
                  ev.preventDefault();
                  unexportedRecordingGuard = false;
                  a.textContent = `Preparing ${item.label}...`;
                  try {
                    const url = URL.createObjectURL(await realBlob(item.blob));
                    const tmp = document.createElement("a");
                    tmp.href = url;
                    tmp.download = item.filename;
                    document.body.appendChild(tmp);
                    tmp.click();
                    tmp.remove();
                    setTimeout(() => URL.revokeObjectURL(url), 15000);
                  } catch (err) {
                    showStudioMessage(`Could not copy ${item.label}: ${err.message}`, true);
                  } finally {
                    a.textContent = `Download ${item.label}`;
                  }
                };
              } else {
                a.href = URL.createObjectURL(item.blob);
                a.onclick = () => {
                  unexportedRecordingGuard = false;
                };
              }
              dlList.appendChild(a);
            });
          }
        }

        if (res.savedToFolder || res.savedToBridgeFolder) {
          unexportedRecordingGuard = false;
          if (res.savedToBridgeFolder && typeof window.refreshVaultRecoveryBanner === "function") {
            window.refreshVaultRecoveryBanner();
          }
        } else {
          unexportedRecordingGuard = true;
          if (res.savedToDefaultVault && typeof window.refreshVaultRecoveryBanner === "function") {
            window.refreshVaultRecoveryBanner();
          }
          if ($("lsAutoExportDownloadsCheck")?.checked && Array.isArray(res.fallbackDownloads) && res.fallbackDownloads.length > 0) {
            triggerStemDownloads(res.fallbackDownloads);
          }
        }

        if (integrityIssues.length > 0) {
          showStudioMessage(`Recording stopped with integrity warning (${integrityIssues.join(", ")}). Please inspect stems in DAW before publishing.`, true);
        } else {
          showStudioMessage(
            res.savedToBridgeFolder
              ? `Saved ${res.stemsBitExact ? "bit-exact " : ""}stems + project.json to "${res.savedToBridgeFolder}" on this laptop. Ready for the DAW.`
              : res.savedToFolder
              ? `Saved verified stems + project.json directly to folder "${res.savedToFolder}". Ready for DAW mastering & Cloudflare R2!`
              : (res.savedToDefaultVault
                ? `Saved verified stems to Default SSD Vault ("${res.vaultPath}") & started Downloads backup. Ready for DAW or Cloudflare R2!`
                : "Recording finalized & verified! Save stems to Downloads, edit in the DAW, or upload to Cloudflare R2 below."),
            false
          );
        }

        // Finish Session, step 1: check the stems and start the session's journal (before the DAW opens them).
        if (res.dryCh1File || res.dryCh2File) {
          await checkStemsAndStartJournal(res, bridgeStop);
        }

        if ($("lsAutoOpenDawCheck")?.checked && window.LiveStudioDaw && (res.dryCh1File || res.dryCh2File || res.masterFile)) {
          openRecordingInDaw(res, null);
        }
        updateResourceStrip();
      } catch (err) {
        updateRecorderUi();
        showStudioMessage("Error stopping recording: " + err.message, true);
      }
    }

    if ($("lsPickSsdFolderBtn")) {
      $("lsPickSsdFolderBtn").onclick = async () => {
        if (!window.LiveStudioRecorder) return;
        if (bridgeStorage && bridgeStorage.isOpen()) {
          try {
            showStudioMessage("Choose the recordings folder in the window that opened on this laptop (it may be behind the browser).", false);
            const res = await bridgeStorage.chooseFolder();
            window.LiveStudioRecorder.setBridgeStorageRoot(bridgeStorage.rootHandle(), res.storage || {});
            syncFolderStatusUi();
            updateResourceStrip();
            refreshVaultRecoveryBanner();
            showStudioMessage(
              res.changed ? `Recordings now go to "${(res.storage || {}).path}".` : "Recordings folder unchanged.",
              false
            );
          } catch (err) {
            showStudioMessage("Could not change the recordings folder: " + err.message, true);
          }
          return;
        }
        try {
          const picked = await window.LiveStudioRecorder.pickDirectory();
          if (picked.fallbackOnly) {
            showStudioMessage(
              "Folder streaming requires Chrome/Edge on desktop. Fallback downloads remain active.",
              true
            );
            return;
          }
          if ($("lsRecFolderLabel")) {
            $("lsRecFolderLabel").textContent = `SSD Folder Ready: ${picked.name}`;
          }
          syncFolderStatusUi();
          updateResourceStrip();
          refreshVaultRecoveryBanner();
          showStudioMessage(`Selected SSD folder "${picked.name}" for lossless WAV + MP3 capture.`, false);
        } catch (err) {
          if (err && err.name !== "AbortError") {
            showStudioMessage("Could not open folder: " + err.message, true);
          }
        }
      };
    }

    if ($("lsStartRecOnlyBtn")) {
      $("lsStartRecOnlyBtn").onclick = () => runStartAction("rec", "Starting the recording…", () => startRecordingWorkflow(false));
    }
    if ($("lsRecordAndLiveBtn")) {
      $("lsRecordAndLiveBtn").onclick = () =>
        runStartAction("reclive", "Starting the recording and the broadcast…", () => startRecordingWorkflow(true));
    }
    if ($("lsStopRecBtn")) {
      $("lsStopRecBtn").onclick = stopRecordingWorkflow;
    }

    if ($("lsR2CustomFileInput")) {
      $("lsR2CustomFileInput").onchange = function () {
        let file = this.files && this.files[0] ? this.files[0] : null;
        if (file && window.LiveStudioRecorder) {
          try {
            window.LiveStudioRecorder.assertFinalAudioUpload(file, "final_master");
          } catch (guardErr) {
            showStudioMessage(guardErr.message, true);
            this.value = "";
            file = null;
          }
        }
        customPublishFile = file;
        publishDurationSec = 0;
        customPublishMeta = {};
        if (file) {
          const extMatch = file.name.toLowerCase().match(/\.(mp3|wav|flac|m4a|aac|opus|ogg)$/);
          const artifactName = `final-master.${extMatch ? extMatch[1] : "mp3"}`;
          if ($("lsR2SourceLabel")) {
            $("lsR2SourceLabel").textContent = `Selected Master: ${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`;
          }
          if ($("lsR2KeyInput")) {
            $("lsR2KeyInput").value = resolveStructuredR2Key(artifactName);
          }
          if ($("lsPublishR2Btn")) $("lsPublishR2Btn").disabled = false;
        }
      };
    }

    if ($("lsAddManualTsBtn")) {
      $("lsAddManualTsBtn").onclick = async () => {
        // The recording's time when the button was pressed (it goes on while the question is open).
        const defaultSec =
          window.LiveStudioRecorder && window.LiveStudioRecorder.isRecording()
            ? window.LiveStudioRecorder.getStats().elapsedSeconds
            : 0;
        const answer = await UiKit.askInPage({
          title: "Add a bhajan marker",
          fields: [
            { label: "Bhajan title", value: "", required: true },
            { label: "Singer", value: "Samiti Singer" },
            { label: "Start (MM:SS)", value: formatTsMmSs(defaultSec) }
          ],
          okLabel: "Add marker"
        });
        if (!answer) return;
        const [title, singer, timeStr] = answer;
        if (!title.trim()) return;
        capturedTimestamps.push({
          submission_id: null,
          bhajan_title: title.trim(),
          singer_name: singer.trim() || "Samiti Singer",
          deity: "",
          start_seconds: parseTsInputToSeconds(timeStr)
        });
        saveTimestampsToLocal();
        renderTimestampsEditor();
      };
    }

    if ($("lsExportAuditionCsvBtn")) {
      $("lsExportAuditionCsvBtn").onclick = () => {
        if (!window.LiveStreamWavUtils) return;
        const csv = window.LiveStreamWavUtils.formatAuditionMarkersCsv(capturedTimestamps);
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${$("lsSessionDateInput")?.value || "session"}_Audition_Markers.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      };
    }

    if ($("lsPublishR2Btn")) {
      $("lsPublishR2Btn").onclick = async function () {
        // Only a final rendered master (from the DAW, or a mastered file the user picks) can be uploaded.
        // Raw stems and the live stream copy never go to Cloudflare.
        const fileToUpload = customPublishFile;
        if (!fileToUpload) {
          showStudioMessage("Render the edited mix in the DAW (or pick a mastered file), preview it, then upload.", true);
          return;
        }
        try {
          window.LiveStudioRecorder.assertFinalAudioUpload(fileToUpload, "final_master");
        } catch (guardErr) {
          showStudioMessage(guardErr.message, true);
          return;
        }
        // A render carries the session it was made from; it only goes up as that session's master.
        const typedDate = ($("lsSessionDateInput")?.value || boot.sessionDate || "").trim();
        const renderSession = customPublishMeta && customPublishMeta.sessionUid
          ? { sessionDate: customPublishMeta.sessionDate || null, sessionUid: customPublishMeta.sessionUid }
          : null;
        if (renderSession && renderSession.sessionDate && renderSession.sessionDate !== typedDate) {
          showStudioMessage(
            `This final mix was rendered from the session of ${renderSession.sessionDate} (${renderSession.sessionUid}), ` +
            `but the studio is set to ${typedDate || "no date"}. Open that session in the DAW again, or render this session's mix, then upload.`,
            true
          );
          return;
        }

        // The quality gate (from the render) and the markers as they are now: ask before uploading a problem.
        const gate = customPublishMeta && customPublishMeta.gate;
        // A render offered again from the journal carries its checks, not the failures list.
        const failed = gate ? (Array.isArray(gate.failures) ? gate.failures : (gate.checks || []).filter((c) => c.status === "fail")) : [];
        const problems = failed.map((c) => `- ${c.label}: ${c.detail}${c.fix ? ` (${c.fix})` : ""}`);
        if (window.LiveStreamMarkers) {
          const mc = window.LiveStreamMarkers.checkMarkers(capturedTimestamps, { plan: bhajansList, durationSec: publishDurationSec || 0 });
          mc.issues.filter((x) => x.type === "outside").forEach((x) => problems.push(`- Bhajan markers: ${x.message}`));
        }
        if (problems.length && !(await UiKit.confirmInPage(`The quality checks found problems:\n${problems.join("\n")}\n\nUpload anyway?`, {
          title: "Upload with these problems?",
          okLabel: "Upload anyway",
          danger: true
        }))) {
          showStudioMessage("Upload cancelled. Fix the issues listed and render again.", true);
          return;
        }

        const btn = this;
        btn.disabled = true;
        // Cancel stops the upload; the parts already sent stay recorded for the next Upload (audit P7.12).
        r2UploadAbort = new AbortController();
        const cancelBtn = $("lsCancelR2UploadBtn");
        if (cancelBtn) {
          cancelBtn.classList.remove("ls-is-hidden");
          cancelBtn.disabled = false;
        }
        const progressWrap = $("lsR2ProgressWrap");
        const progressFill = $("lsR2ProgressFill");
        const statusText = $("lsR2StatusText");
        if (progressWrap) progressWrap.style.display = "block";
        if (progressFill) progressFill.style.width = "2%";

        let durationSec = publishDurationSec || 0;
        // (A file read on demand from the bridge's folder is not a Blob; the DAW always passes its length.)
        if (!durationSec && typeof Blob !== "undefined" && fileToUpload instanceof Blob) {
          durationSec = await new Promise((resolve) => {
            const tempAudio = document.createElement("audio");
            const objUrl = URL.createObjectURL(fileToUpload);
            tempAudio.preload = "metadata";
            tempAudio.onloadedmetadata = () => {
              const dur = Math.round(tempAudio.duration || 0);
              URL.revokeObjectURL(objUrl);
              resolve(dur);
            };
            tempAudio.onerror = () => {
              URL.revokeObjectURL(objUrl);
              resolve(0);
            };
            tempAudio.src = objUrl;
          });
        }

        // (Never "whatever session was used last": that can be another day's.)
        const sUid = renderSession ? renderSession.sessionUid : sessionUidForDate(typedDate);
        const pubDate = renderSession && renderSession.sessionDate ? renderSession.sessionDate : typedDate;
        const J = window.LiveStreamSessionJournal;
        const journalStore = J && typeof window.LiveStudioRecorder.sessionJournal === "function"
          ? await window.LiveStudioRecorder.sessionJournal({ sessionDate: pubDate, sessionUid: sUid }).catch(() => null)
          : null;
        // Unfinished uploads a newer render made obsolete: cancel them on R2 first.
        if (journalStore && typeof window.LiveStudioR2Upload?.abortMultipartUpload === "function") {
          for (const old of journalStore.current().abandonedUploads || []) {
            try {
              await window.LiveStudioR2Upload.abortMultipartUpload({ key: old.key, uploadId: old.uploadId, csrfToken });
              await journalStore.update((j, c) => J.clearAbandoned(j, old.uploadId, c));
            } catch (_) { }
          }
        }
        const inSessionFolder = Boolean(fileToUpload.lazy || customPublishMeta.savedOnDisk);

        try {
          const pubResult = await window.LiveStudioRecorder.uploadFileToR2AndPublish({
            journal: journalStore ? J.uploadAdapter(journalStore) : null,
            checksumSha256: customPublishMeta.sha256 || null,
            fileRef: inSessionFolder ? { sessionDate: pubDate, sessionUid: sUid, name: fileToUpload.name } : null,
            file: fileToUpload,
            sessionDate: pubDate,
            sessionUid: sUid,
            title: ($("lsR2TitleInput")?.value || "Bhajan Session").trim(),
            storageKey: ($("lsR2KeyInput")?.value || "").trim(),
            durationSeconds: durationSec,
            timestamps: capturedTimestamps,
            isPublished: true,
            notifyDevotees: Boolean($("lsR2NotifyDevoteesCheck")?.checked),
            artifactRole: "final_master",
            csrfToken,
            signal: r2UploadAbort.signal,
            onProgress: (info) => {
              if (progressFill) progressFill.style.width = `${info.pct || 0}%`;
              if (statusText) statusText.textContent = info.message || "";
            }
          });
          showStudioMessage(
            `Published "${pubResult.audio.title}" to Cloudflare R2 for ${pubResult.audio.session_date} with ` +
            `${pubResult.timestampCount} bhajan timestamps` +
            (typeof pubResult.linkedTimestampCount === "number"
              ? ` (${pubResult.linkedTimestampCount} linked to that day's plan` +
                (pubResult.linkedTimestampCount < pubResult.timestampCount
                  ? `; ${pubResult.timestampCount - pubResult.linkedTimestampCount} titles did not match a planned bhajan)`
                  : ")")
              : "") +
            "!",
            false
          );
          unexportedRecordingGuard = false;
          if (journalStore) {
            await journalStore.update((j, c) => J.recordPublish(j, {
              key: pubResult.storageKey,
              url: pubResult.audioUrl,
              audioId: pubResult.audio && pubResult.audio.id,
              title: pubResult.audio && pubResult.audio.title,
              timestampCount: pubResult.timestampCount,
              linkedCount: pubResult.linkedTimestampCount,
              sha256: pubResult.checksumSha256,
              file: fileToUpload.name
            }, c));
            await journalStore.flush();
          }
          if (window.LiveStudioDaw && typeof window.LiveStudioDaw.markExportedClean === "function") {
            window.LiveStudioDaw.markExportedClean();
          }
          // The finishing row (R7.6) marks Upload done; nothing listens to it but that guide.
          window.dispatchEvent(new CustomEvent("ls:final-mix-published"));
        } catch (err) {
          if (journalStore) await journalStore.flush().catch(() => { });
          if (statusText) statusText.textContent = err.message;
          showStudioMessage(err.cancelled ? err.message : "Cloudflare R2 Publish failed: " + err.message, !err.cancelled);
        } finally {
          r2UploadAbort = null;
          if (cancelBtn) cancelBtn.classList.add("ls-is-hidden");
          btn.disabled = false;
          updateResourceStrip();
        }
      };
    }
    if ($("lsCancelR2UploadBtn")) {
      $("lsCancelR2UploadBtn").onclick = function () {
        if (!r2UploadAbort) return;
        this.disabled = true;
        if ($("lsR2StatusText")) $("lsR2StatusText").textContent = "Cancelling the upload...";
        r2UploadAbort.abort();
      };
    }

    if ($("lsRetryQueuedUploadsBtn")) {
      $("lsRetryQueuedUploadsBtn").onclick = async function () {
        if (!window.LiveStudioRecorder || typeof window.LiveStudioRecorder.retryPendingUploads !== "function") return;
        const btn = this;
        btn.disabled = true;
        try {
          const J = window.LiveStreamSessionJournal;
          const activeUid = (lastRecordedResult && lastRecordedResult.projectUid) || window.LiveStudioRecorder.getState().projectUid || null;
          const results = await window.LiveStudioRecorder.retryPendingUploads({
            // A file in the session folder that is open now is read from the SSD (no copy was kept).
            resolveFile: async (item) => (item.fileRef && item.fileRef.sessionUid === activeUid
              ? window.LiveStudioRecorder.readFileFromSessionDir(item.fileRef.name)
              : null),
            journalFor: async (item) => {
              if (!J || !item.fileRef || item.fileRef.sessionUid !== activeUid) return null;
              const store = await window.LiveStudioRecorder.sessionJournal({ sessionDate: item.sessionDate, sessionUid: item.sessionUid });
              return store ? J.uploadAdapter(store) : null;
            },
            csrfToken,
            onProgress: (info) => {
              if ($("lsR2ProgressWrap")) $("lsR2ProgressWrap").style.display = "block";
              if ($("lsR2ProgressFill")) $("lsR2ProgressFill").style.width = `${info.pct || 0}%`;
              if ($("lsR2StatusText")) $("lsR2StatusText").textContent = info.message || "";
            }
          });
          const okCount = results.filter((r) => r.success).length;
          showStudioMessage(
            okCount > 0
              ? `Retried & published ${okCount} queued upload(s) to Cloudflare R2!`
              : "No queued uploads completed (check connection or re-select file).",
            okCount === 0
          );
        } catch (err) {
          showStudioMessage("Retry queued uploads failed: " + err.message, true);
        } finally {
          updateResourceStrip();
        }
      };
    }

    window.addEventListener("online", () => {
      updateResourceStrip();
      const pending = window.LiveStudioRecorder ? window.LiveStudioRecorder.getPendingUploads() : [];
      if (pending.length > 0 && $("lsR2StatusText")) {
        $("lsR2StatusText").textContent = `Connection restored — ${pending.length} queued upload(s) ready. Click Retry Queued.`;
      }
    });

    // The header decorations pause while the studio is busy (the audio engine running, on air, recording, DAW
    // playback) or hidden: see .ls-decor-paused in live-stream-studio.css. With the engine running the meters draw
    // 30 frames a second, and every running decoration added style work to each of them (audit P7.4).
    function syncDecorPause() {
      const recording = Boolean(window.LiveStudioRecorder && window.LiveStudioRecorder.isRecording());
      const dawPlaying = Boolean(
        window.LiveStudioDaw && typeof window.LiveStudioDaw.isPlaying === "function" && window.LiveStudioDaw.isPlaying()
      );
      const busy = isLive || recording || dawPlaying || Boolean(audioCtx) || document.visibilityState === "hidden";
      const root = document.documentElement;
      if (root && root.classList) root.classList.toggle("ls-decor-paused", busy);
    }
    syncDecorPause();
    pageLifecycle.setInterval(syncDecorPause, 1000);
    pageLifecycle.listen(document, "visibilitychange", syncDecorPause);

    pageLifecycle.listen(window, "pagehide", () => {
      broadcast.dispose();
      pageLifecycle.dispose();
      // Release the status event stream too, so a page in the back/forward cache holds no
      // connection to the server.
      if (eventSource) {
        try {
          eventSource.close();
        } catch (_) { }
        eventSource = null;
      }
    });

    window.LiveStudioBridge = {
      // Observable studio state (broadcast, recording, engine, config) for UI components.
      store: studioStore,
      getTimestamps: () => capturedTimestamps.slice(),
      setTimestamps: (nextList) => {
        capturedTimestamps = Array.isArray(nextList) ? nextList.slice() : [];
        saveTimestampsToLocal();
        renderTimestampsEditor();
      },
      // file null: disarm Upload (a session was opened in the DAW, or its render is gone). meta carries the
      // render's session (sessionDate, sessionUid), the quality gate and the checksum.
      setReadyPublishFile: (file, durationSec, meta = {}) => {
        if (!file) {
          customPublishFile = null;
          publishDurationSec = 0;
          customPublishMeta = {};
          if ($("lsPublishR2Btn")) $("lsPublishR2Btn").disabled = true;
          if ($("lsR2KeyInput")) $("lsR2KeyInput").value = "";
          if ($("lsR2CustomFileInput")) $("lsR2CustomFileInput").value = "";
          if ($("lsR2SourceLabel")) {
            $("lsR2SourceLabel").textContent = "No final mix for this session yet: render it in the DAW, preview it, then press Upload.";
          }
          return;
        }
        customPublishFile = file;
        publishDurationSec = Number(durationSec) || 0;
        customPublishMeta = Object.assign({}, meta || {});
        if (file) {
          const extMatch = file.name.toLowerCase().match(/\.(mp3|wav|flac|m4a|aac|opus|ogg)$/);
          const artifactName = `final-master.${extMatch ? extMatch[1] : "mp3"}`;
          if ($("lsR2SourceLabel")) {
            const gate = customPublishMeta.gate;
            $("lsR2SourceLabel").textContent =
              `Final mix ready: ${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB). ` +
              (gate ? `Quality checks: ${gate.summary} ` : "") + "Preview it, then press Upload.";
          }
          if ($("lsR2KeyInput")) {
            $("lsR2KeyInput").value = resolveStructuredR2Key(artifactName, customPublishMeta);
          }
          if ($("lsPublishR2Btn")) $("lsPublishR2Btn").disabled = false;
        }
      },
      getActiveFxConfig: () => JSON.parse(JSON.stringify(activeConfig)),
      getSessionDate: () => ($("lsSessionDateInput")?.value || boot.sessionDate || "").trim(),
      // The plan of the current session date, and switching to a recording's own date (DAW edits).
      getSessionBhajans: () => bhajansList.map((b) => Object.assign({}, b)),
      adoptSessionDate: (date) => adoptSessionDate(date),
      getSessionMeta: () => ({
        sessionDate: ($("lsSessionDateInput")?.value || boot.sessionDate || "").trim(),
        title: ($("lsR2TitleInput")?.value || $("lsTitleInput")?.value || "Bhajan Session").trim(),
        r2Key: ($("lsR2KeyInput")?.value || "").trim(),
        projectUid:
          sessionUidForDate(($("lsSessionDateInput")?.value || boot.sessionDate || "").trim()) ||
          (window.LiveStudioRecorder && typeof window.LiveStudioRecorder.getState === "function"
            ? window.LiveStudioRecorder.getState().projectUid
            : null)
      }),
      getSelectedDirHandleName: () =>
        window.LiveStudioRecorder && typeof window.LiveStudioRecorder.getState === "function"
          ? window.LiveStudioRecorder.getState().folderName
          : null,
      getInputChannelCatalog: () => getActiveChannelCatalog(),
      getInputRouting: () => ({
        ch1: activeConfig.ch1InputSource,
        ch2: activeConfig.ch2InputSource
      }),
      isBridgeStandby: () => bridgeStandbyMode,
      getLivePinLevels: () => ({ ...livePinLevels }),
      subscribeRawMultiChannel: (fn) => {
        if (typeof fn !== "function") return;
        rawMcSubscribers.add(fn);
        syncBridgeMultichannelTap();
      },
      unsubscribeRawMultiChannel: (fn) => {
        rawMcSubscribers.delete(fn);
        syncBridgeMultichannelTap();
      },
      setMultichannelTapEnabled: (enabled) => {
        if (!enabled) rawMcSubscribers.clear();
        syncBridgeMultichannelTap();
      },
      startTrackAutoDetect: async (onDetected, targetLabel) => {
        stopInputAutoDetect(true);
        const isBridgeMonitoring = Boolean(
          (asioSocket && asioSocket.readyState === 1) ||
          (bridgeMonitorSocket && bridgeMonitorSocket.readyState === 1)
        );
        if (!audioCtx && !isBridgeMonitoring) {
          await probeLocalAudioBridge(true);
        }
        inputLearnState = {
          targetBus: "daw-track",
          startedAt: Date.now(),
          streakPin: -1,
          streakCount: 0,
          onDetected,
          timer: setTimeout(() => {
            if (inputLearnState && inputLearnState.targetBus === "daw-track") {
              stopInputAutoDetect(true);
              showStudioMessage(
                `No live signal detected for ${targetLabel || "DAW Track"} within 7s.`,
                true
              );
            }
          }, 7000)
        };
        renderLivePinDetectionUi(true);
      },
      stopTrackAutoDetect: () => stopInputAutoDetect(true),
      cleanHardwareDeviceLabel,
      buildDetectedChannelCatalog,
      getBhajans: () => bhajansList.slice()
    };

    let lastBridgeFreeAt = 0;
    let bridgeFreeBytes = null;
    async function updateResourceStrip() {
      const recState =
        window.LiveStudioRecorder && typeof window.LiveStudioRecorder.getState === "function"
          ? window.LiveStudioRecorder.getState()
          : {};
      if ($("lsResEngineLoad")) {
        const backendLbl = activeSourceMode === "asio" ? "ASIO/Bridge" : activeSourceMode === "file" ? "Test File" : "WASAPI";
        const srTxt = audioCtx ? `${Math.round(audioCtx.sampleRate / 100) / 10}k` : "48k";
        const latMs = audioCtx && Number.isFinite(audioCtx.baseLatency) ? ` ${(audioCtx.baseLatency * 1000).toFixed(1)}ms` : "";
        $("lsResEngineLoad").textContent = audioCtx ? `${backendLbl} (${srTxt}${latMs})` : "Idle";
      }
      if ($("lsResXruns")) {
        const ingestDrops = ingestTelemetry ? (ingestTelemetry.underruns || 0) + (ingestTelemetry.overflows || 0) : 0;
        const drops = (recState.droppedFrames || 0) + (asioXruns || 0) + ingestDrops + (recState.writeErrorCount || 0);
        $("lsResXruns").textContent = String(drops);
      }
      // Recording into the bridge's folder: that drive's free space (it showed the browser's quota on C:; audit
      // P7.5). Asked of the bridge at most every 10 s.
      const summary = window.LiveStudioRecorder && typeof window.LiveStudioRecorder.getStorageSummary === "function"
        ? window.LiveStudioRecorder.getStorageSummary()
        : null;
      if ($("lsResDiskFree") && summary && summary.mode === "bridge_folder" && bridgeStorage && bridgeStorage.isOpen()) {
        if (Date.now() - lastBridgeFreeAt > 10000) {
          lastBridgeFreeAt = Date.now();
          try {
            const info = await bridgeStorage.refreshInfo();
            if (info && info.storage && Number.isFinite(Number(info.storage.freeBytes))) bridgeFreeBytes = Number(info.storage.freeBytes);
          } catch (_) { }
        }
        const free = Number.isFinite(bridgeFreeBytes) ? bridgeFreeBytes : summary.bridgeFreeBytes;
        $("lsResDiskFree").textContent = Number.isFinite(free)
          ? `${(free / 1073741824).toFixed(1)} GB free (bridge folder)`
          : "Bridge folder";
      } else if ($("lsResDiskFree")) {
        if (window.LiveStudioRecorder && typeof window.LiveStudioRecorder.getDiskEstimate === "function") {
          try {
            const disk = await window.LiveStudioRecorder.getDiskEstimate();
            if (disk && disk.supported && Number.isFinite(disk.availableBytes)) {
              const gb = (disk.availableBytes / (1024 * 1024 * 1024)).toFixed(1);
              $("lsResDiskFree").textContent = recState.folderName ? `${gb} GB (${recState.folderName})` : `${gb} GB free (browser, C:)`;
            } else {
              $("lsResDiskFree").textContent = recState.folderName || "Fallback";
            }
          } catch (_) {
            $("lsResDiskFree").textContent = recState.folderName || "Fallback";
          }
        } else {
          $("lsResDiskFree").textContent = recState.folderName || "Fallback";
        }
      }
      const persistedPending = window.LiveStudioRecorder && typeof window.LiveStudioRecorder.getPendingUploads === "function"
        ? window.LiveStudioRecorder.getPendingUploads().length
        : 0;
      const qCount = Math.max(Number(recState.offlineQueueCount || 0), persistedPending);
      if ($("lsResPendingUploads")) {
        $("lsResPendingUploads").textContent = qCount > 0 ? `${qCount} queued` : (isLive ? "Live Streaming" : "0 queued");
      }
      if ($("lsQueuedCountBadge")) $("lsQueuedCountBadge").textContent = String(qCount);
      if ($("lsRetryQueuedUploadsBtn")) $("lsRetryQueuedUploadsBtn").disabled = qCount === 0;
      if ($("lsResHeap") && window.performance && window.performance.memory) {
        const mb = Math.round(window.performance.memory.usedJSHeapSize / (1024 * 1024));
        $("lsResHeap").textContent = `${mb} MB`;
      }
    }

    pageLifecycle.setInterval(updateResourceStrip, 2500);
    updateResourceStrip();

    if ($("lsDawAutoLoadRecBtn")) {
      $("lsDawAutoLoadRecBtn").onclick = () => {
        if (lastRecordedResult) openRecordingInDaw(lastRecordedResult, $("lsDawAutoLoadRecBtn"));
      };
    }

    function setProcTab(tabName) {
      activeProcTab = tabName || "vocal";
      document.querySelectorAll("[data-proc-tab-btn]").forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.procTabBtn === activeProcTab);
      });
      document.querySelectorAll(".ls-vstrip[data-proc-tab]").forEach((strip) => {
        strip.classList.toggle("is-active-strip", strip.dataset.procTab === activeProcTab);
      });
      document.querySelectorAll("[data-proc-pane]").forEach((pane) => {
        pane.classList.toggle("ls-is-hidden", pane.dataset.procPane !== activeProcTab);
      });
      drawChannelProcCanvas();
    }

    document.querySelectorAll("[data-proc-tab-btn]").forEach((btn) => {
      btn.addEventListener("click", () => setProcTab(btn.dataset.procTabBtn));
    });
    document.querySelectorAll(".ls-vstrip[data-proc-tab]").forEach((strip) => {
      strip.addEventListener("click", (ev) => {
        if (ev && ev.target && ev.target.closest("button, select, input, label, a")) return;
        setProcTab(strip.dataset.procTab);
      });
    });

    function openDeepDspDrawer(spec) {
      const mod = $("lsChannelProcModule");
      if (mod) mod.classList.remove("ls-is-hidden");
      const raw = String(spec || activeProcTab || "vocal");
      const parts = raw.split(":");
      setProcTab(parts[0] || "vocal");
      if (parts.length === 2 && (parts[0] === "vocal" || parts[0] === "inst")) {
        setChSubTab(raw);
      }
      window.requestAnimationFrame(() => drawChannelProcCanvas());
    }

    document.querySelectorAll("[data-open-dsp]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openDeepDspDrawer(el.dataset.openDsp);
      });
    });

    if ($("lsToggleDeepDspBtn")) {
      $("lsToggleDeepDspBtn").addEventListener("click", () => {
        const mod = $("lsChannelProcModule");
        if (!mod) return;
        const willOpen = mod.classList.contains("ls-is-hidden");
        mod.classList.toggle("ls-is-hidden", !willOpen);
        $("lsToggleDeepDspBtn").classList.toggle("is-toggled", willOpen);
        if (willOpen) window.requestAnimationFrame(() => drawChannelProcCanvas());
      });
    }
    if ($("lsCloseDeepDspBtn")) {
      $("lsCloseDeepDspBtn").addEventListener("click", () => {
        const mod = $("lsChannelProcModule");
        if (mod) mod.classList.add("ls-is-hidden");
        $("lsToggleDeepDspBtn")?.classList.remove("is-toggled");
      });
    }

    function setChSubTab(pair) {
      const parts = String(pair || "").split(":");
      if (parts.length !== 2) return;
      const ch = parts[0];
      const tab = parts[1];
      activeChSubTabs[ch] = tab;
      document.querySelectorAll(`[data-ch-subtab^="${ch}:"]`).forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.chSubtab === pair);
      });
      document.querySelectorAll(`[data-ch-subpane^="${ch}:"]`).forEach((pane) => {
        pane.classList.toggle("ls-is-hidden", pane.dataset.chSubpane !== pair);
      });
      drawChannelProcCanvas();
    }

    document.querySelectorAll("[data-ch-subtab]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setChSubTab(btn.dataset.chSubtab);
      });
    });

    function setLiveWorkspaceFocus(sectionName) {
      const target = sectionName || "all";
      document.querySelectorAll("[data-live-ws-btn]").forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.liveWsBtn === target);
      });
      document.querySelectorAll("[data-live-section]").forEach((el) => {
        el.classList.toggle("ls-ws-hidden", target !== "all" && el.dataset.liveSection !== target);
      });
      window.requestAnimationFrame(() => {
        drawEqAndSpectrum();
        drawChannelProcCanvas();
        if (typeof syncRotaryVisuals === "function") syncRotaryVisuals();
      });
    }

    document.querySelectorAll("[data-live-ws-btn]").forEach((btn) => {
      btn.addEventListener("click", () => setLiveWorkspaceFocus(btn.dataset.liveWsBtn));
    });
    window.addEventListener("ls-select-live-ws", (ev) => {
      setLiveWorkspaceFocus((ev && ev.detail && ev.detail.section) || "all");
    });

    function wireEqCanvasInteraction() {
      const canvas = $("lsEqSpectrumCanvas");
      if (!canvas) return;
      const bands = [
        { key: "b80", freq: 80, sliderId: "lsMaster80", valId: "lsMaster80Val", def: 0.5 },
        { key: "b250", freq: 250, sliderId: "lsMaster250", valId: "lsMaster250Val", def: -1.5 },
        { key: "b1k", freq: 1000, sliderId: "lsMaster1k", valId: "lsMaster1kVal", def: 0 },
        { key: "b3k5", freq: 3500, sliderId: "lsMaster3k5", valId: "lsMaster3k5Val", def: 1.5 },
        { key: "b10k", freq: 10000, sliderId: "lsMaster10k", valId: "lsMaster10kVal", def: 1.0 }
      ];
      let draggingBand = null;

      function getCoords(ev) {
        const rect = canvas.getBoundingClientRect();
        const w = canvas.width || 720;
        const h = canvas.height || 164;
        return {
          x: ((ev.clientX - rect.left) / Math.max(1, rect.width)) * w,
          y: ((ev.clientY - rect.top) / Math.max(1, rect.height)) * h,
          w,
          h
        };
      }

      canvas.addEventListener("pointerdown", (ev) => {
        const pos = getCoords(ev);
        const logRange = Math.log10(18000 / 20);
        let closest = null;
        let closestDist = 26;
        bands.forEach((b) => {
          const bx = (Math.log10(b.freq / 20) / logRange) * pos.w;
          const curDb = activeConfig.master.bypass ? 0 : Number(activeConfig.master[b.key] || 0);
          const by = pos.h * 0.5 - (curDb / 15) * (pos.h * 0.38);
          const dist = Math.hypot(pos.x - bx, pos.y - by);
          if (dist < closestDist) {
            closestDist = dist;
            closest = b;
          }
        });
        if (closest) {
          draggingBand = closest;
          if (typeof canvas.setPointerCapture === "function") {
            try { canvas.setPointerCapture(ev.pointerId); } catch (_) { }
          }
        }
      });

      canvas.addEventListener("pointermove", (ev) => {
        if (!draggingBand) return;
        const pos = getCoords(ev);
        const rawDb = ((pos.h * 0.5 - pos.y) / (pos.h * 0.38)) * 15;
        const snappedDb = Math.max(-12, Math.min(12, Math.round(rawDb * 2) / 2));
        activeConfig.master[draggingBand.key] = snappedDb;
        activeConfig.master.bypass = false;
        const slider = $(draggingBand.sliderId);
        const lbl = $(draggingBand.valId);
        if (slider) slider.value = String(snappedDb);
        if (lbl) lbl.textContent = `${snappedDb} dB`;
        applyConfigToGraph();
        drawEqAndSpectrum();
      });

      const endDrag = () => { draggingBand = null; };
      canvas.addEventListener("pointerup", endDrag);
      canvas.addEventListener("pointercancel", endDrag);

      canvas.addEventListener("dblclick", (ev) => {
        const pos = getCoords(ev);
        const logRange = Math.log10(18000 / 20);
        let closest = bands[0];
        let best = Infinity;
        bands.forEach((b) => {
          const bx = (Math.log10(b.freq / 20) / logRange) * pos.w;
          const d = Math.abs(pos.x - bx);
          if (d < best) { best = d; closest = b; }
        });
        if (best < 40) {
          activeConfig.master[closest.key] = 0;
          syncUiFromConfig();
        }
      });
    }
    wireEqCanvasInteraction();

    function setRecTab(tabName) {
      const target = tabName || "ssd";
      document.querySelectorAll("[data-rec-tab-btn]").forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.recTabBtn === target);
      });
      document.querySelectorAll("[data-rec-pane]").forEach((pane) => {
        pane.classList.toggle("ls-is-hidden", pane.dataset.recPane !== target);
      });
    }

    document.querySelectorAll("[data-rec-tab-btn]").forEach((btn) => {
      btn.addEventListener("click", () => setRecTab(btn.dataset.recTabBtn));
    });

    function polarToCartesian(cx, cy, r, deg) {
      const rad = ((deg - 90) * Math.PI) / 180;
      return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
    }

    function describeArc(cx, cy, r, startDeg, endDeg) {
      if (Math.abs(endDeg - startDeg) < 0.5) return "";
      const lo = Math.min(startDeg, endDeg);
      const hi = Math.max(startDeg, endDeg);
      const start = polarToCartesian(cx, cy, r, lo);
      const end = polarToCartesian(cx, cy, r, hi);
      const largeArc = hi - lo > 180 ? 1 : 0;
      return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
    }

    function syncRotaryVisuals() {
      document.querySelectorAll("svg.ls-rotary-svg[data-rotary-for]").forEach((svg) => {
        const input = $(svg.dataset.rotaryFor);
        if (!input) return;
        const min = Number(input.min ?? 0);
        const max = Number(input.max ?? 100);
        const val = Number(input.value ?? min);
        const norm = Math.max(0, Math.min(1, (val - min) / Math.max(1e-6, max - min)));
        const angle = -135 + norm * 270;

        const needle = svg.querySelector(".ls-rotary-needle");
        if (needle) {
          const tip = polarToCartesian(20, 20, 11.5, angle);
          needle.setAttribute("x1", "20");
          needle.setAttribute("y1", "20");
          needle.setAttribute("x2", tip.x.toFixed(2));
          needle.setAttribute("y2", tip.y.toFixed(2));
        }
        const arc = svg.querySelector(".ls-rotary-arc");
        if (arc) {
          const startAngle = min < 0 && max > 0 ? 0 : -135;
          arc.setAttribute("d", describeArc(20, 20, 15, startAngle, angle));
        }
      });
      if ($("lsReverbDecayChip") && $("lsReverbDecay")) {
        $("lsReverbDecayChip").textContent = `Decay ${Number($("lsReverbDecay").value || 1.4).toFixed(1)}s`;
      }
      if ($("lsConsoleMasterDbVal") && $("lsMasterGain") && (!nodes || !masterTelem.kwRing.length)) {
        const gRatio = Math.max(0.001, Number($("lsMasterGain").value || 100) / 100);
        const gDb = 20 * Math.log10(gRatio);
        setText($("lsConsoleMasterDbVal"), `${gDb >= 0 ? "+" : ""}${gDb.toFixed(1)} dB`);
      }
    }

    function wireRotaryKnobs() {
      document.querySelectorAll("svg.ls-rotary-svg[data-rotary-for]").forEach((svg) => {
        const input = $(svg.dataset.rotaryFor);
        if (!input) return;
        input.addEventListener("input", syncRotaryVisuals);

        let dragging = false;
        let startY = 0;
        let startVal = 0;

        svg.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          dragging = true;
          startY = ev.clientY;
          startVal = Number(input.value ?? 0);
          svg.classList.add("is-dragging");
        });
        window.addEventListener("mousemove", (ev) => {
          if (!dragging) return;
          const min = Number(input.min ?? 0);
          const max = Number(input.max ?? 100);
          const step = Number(input.step) || 1;
          const span = max - min;
          const raw = startVal + ((startY - ev.clientY) / 110) * span;
          const snapped = Math.round(raw / step) * step;
          const clamped = Math.max(min, Math.min(max, Number(snapped.toFixed(3))));
          if (Number(input.value) !== clamped) {
            input.value = String(clamped);
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
        });
        window.addEventListener("mouseup", () => {
          if (!dragging) return;
          dragging = false;
          svg.classList.remove("is-dragging");
        });
        svg.addEventListener("dblclick", (ev) => {
          ev.stopPropagation();
          const defVal =
            input.id === "lsReverbDecay"
              ? 1.4
              : input.id === "lsVocalGain"
                ? 112
                : input.id === "lsInstGain" || input.id === "lsMasterGain"
                  ? 100
                  : 0;
          input.value = String(defVal);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      });
      syncRotaryVisuals();
    }
    wireRotaryKnobs();

    const redrawOnThemeChange = () => {
      window.requestAnimationFrame(() => {
        drawEqAndSpectrum();
        drawChannelProcCanvas();
      });
    };
    window.addEventListener("themechange", redrawOnThemeChange);

    // Subtle pointer parallax depth inside atmospheric header
    const cosmicHeader = $("lsCosmicHeader");
    if (cosmicHeader) {
      cosmicHeader.addEventListener("pointermove", (ev) => {
        const rect = cosmicHeader.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const px = (((ev.clientX - rect.left) / rect.width) - 0.5) * 2;
        const py = (((ev.clientY - rect.top) / rect.height) - 0.5) * 2;
        cosmicHeader.style.setProperty("--px", px.toFixed(3));
        cosmicHeader.style.setProperty("--py", py.toFixed(3));
      });
      cosmicHeader.addEventListener("pointerleave", () => {
        cosmicHeader.style.setProperty("--px", "0");
        cosmicHeader.style.setProperty("--py", "0");
      });
    }

    const studioRoot = document.querySelector(".ls-studio-wrap");

    // Header artwork can fold away for more workspace; the choice is remembered on this laptop.
    const compactBtn = $("lsHeaderCompactBtn");
    if (compactBtn && studioRoot) {
      const applyCompactHeader = (on) => {
        studioRoot.classList.toggle("is-header-compact", on);
        compactBtn.setAttribute("aria-pressed", on ? "true" : "false");
        const label = on ? "Show the header artwork" : "Collapse the header artwork";
        compactBtn.title = label;
        compactBtn.setAttribute("aria-label", label);
      };
      let compactHeader = studioRoot.classList.contains("is-header-compact");
      try {
        compactHeader = localStorage.getItem("bp-studio-header-compact") === "1";
      } catch (_) { }
      applyCompactHeader(compactHeader);
      compactBtn.addEventListener("click", () => {
        compactHeader = !compactHeader;
        applyCompactHeader(compactHeader);
        try {
          localStorage.setItem("bp-studio-header-compact", compactHeader ? "1" : "0");
        } catch (_) { }
        window.dispatchEvent(new Event("resize"));
      });
    }

    // Slider fills: every .ls-range paints its filled part from --fill, kept in step with its value.
    // Values also change without an input event (presets, imports, undo, re-rendered DAW strips),
    // so a light sweep re-syncs them while the page is visible.
    const syncRangeFill = (el) => {
      const min = el.min === "" ? 0 : Number(el.min);
      const max = el.max === "" ? 100 : Number(el.max);
      const span = max - min;
      const pct = span > 0 ? ((Number(el.value) - min) / span) * 100 : 0;
      const fill = `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
      if (el.__lsFill !== fill) {
        el.__lsFill = fill;
        el.style.setProperty("--fill", fill);
      }
    };
    if (studioRoot) {
      studioRoot.addEventListener("input", (ev) => {
        const t = ev.target;
        if (t && t.classList && t.classList.contains("ls-range")) syncRangeFill(t);
      });
      const syncAllRangeFills = () => studioRoot.querySelectorAll("input.ls-range").forEach(syncRangeFill);
      syncAllRangeFills();
      window.setInterval(() => {
        if (!document.hidden) syncAllRangeFills();
      }, 400);
    }
    window.addEventListener("resize", redrawOnThemeChange);
    if (typeof MutationObserver === "function") {
      const themeObs = new MutationObserver(redrawOnThemeChange);
      themeObs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "class"]
      });
      if (document.body) {
        themeObs.observe(document.body, {
          attributes: true,
          attributeFilter: ["data-theme", "class"]
        });
      }
    }

    function syncFolderStatusUi() {
      const lbl = $("lsRecFolderLabel");
      if (!lbl || !window.LiveStudioRecorder) return;
      const summary = window.LiveStudioRecorder.getStorageSummary
        ? window.LiveStudioRecorder.getStorageSummary()
        : { mode: window.LiveStudioRecorder.getDirectoryName() ? "user_folder" : "memory", folderName: window.LiveStudioRecorder.getDirectoryName() };
      if (summary.mode === "bridge_folder") {
        const free = Number.isFinite(summary.bridgeFreeBytes) ? ` · ${(summary.bridgeFreeBytes / 1073741824).toFixed(1)} GB free` : "";
        lbl.textContent = `Recordings folder (audio bridge): ${summary.bridgeFolderPath || "BhajanPlanner"}${free}`;
      } else if (summary.folderName) {
        lbl.textContent = `SSD Folder Ready: ${summary.folderName}`;
      } else if (summary.savedPendingName) {
        lbl.textContent = `Previous folder "${summary.savedPendingName}" (click Choose Folder to re-grant) — Default SSD Vault active`;
      } else if (summary.mode === "opfs_vault") {
        lbl.textContent = `Default SSD Vault active (${summary.vaultPath || "BhajanPlanner/Recordings"}) — or Choose Folder`;
      } else {
        lbl.textContent = "Browser RAM capture (auto-downloads on stop) — Choose Folder for direct SSD";
      }
    }

    onBridgeStorageChanged = async (state) => {
      syncFolderStatusUi();
      updateResourceStrip();
      refreshVaultRecoveryBanner();
      if (!state || !state.connected) return;
      const info = state.info || {};
      if (info.storage && info.storage.lowSpace && Number.isFinite(info.storage.freeBytes)) {
        showStudioMessage(
          `Only ${(info.storage.freeBytes / 1073741824).toFixed(1)} GB free in the recordings folder: a 3-hour session needs about 4 GB.`,
          true
        );
      }
      // A recording the bridge kept running while this page was closed or crashed: take it over.
      const rec = info.recording;
      const R = window.LiveStudioRecorder;
      if (rec && rec.state === "recording" && R && !R.isRecording()) {
        try {
          await R.adoptExternalRecording(rec);
          unexportedRecordingGuard = true;
          clearInterval(recStatsTimer);
          recStatsTimer = setInterval(updateRecorderUi, 500);
          updateRecorderUi();
          showStudioMessage(
            `The audio bridge is still recording "${rec.sessionUid}" (${formatTsMmSs(rec.seconds || 0)} so far). It keeps recording; press Stop Recording to finish it.`,
            false
          );
        } catch (_) { }
      }
    };

    async function refreshVaultRecoveryBanner() {
      const banner = $("lsVaultRecoveryBanner");
      const txtEl = $("lsVaultRecoveryText");
      if (!banner || !window.LiveStudioRecorder || typeof window.LiveStudioRecorder.listVaultSessions !== "function") {
        return;
      }
      try {
        const sessions = await window.LiveStudioRecorder.listVaultSessions();
        if (!sessions || sessions.length === 0) {
          banner.classList.add("ls-is-hidden");
          return;
        }
        const curDate = ($("lsSessionDateInput")?.value || boot.sessionDate || "").trim();
        const latest = sessions.find((s) => s.sessionDate === curDate) || sessions[0];
        const mb = (latest.totalBytes / (1024 * 1024)).toFixed(1);
        const parts = [];
        if (latest.hasCh1) parts.push("Ch1 WAV");
        if (latest.hasCh2) parts.push("Ch2 WAV");
        if (latest.hasMaster) parts.push("MP3");
        if (txtEl) {
          txtEl.textContent = `${latest.sessionDate} · ${formatTsMmSs(latest.durationSeconds)} · ${mb} MB (${parts.join(" + ")})` +
            (latest.journalStatus ? ` · ${latest.journalStatus.label}` : "");
          txtEl.title = latest.journalStatus && latest.journalStatus.next ? latest.journalStatus.next : "";
        }
        banner.classList.remove("ls-is-hidden");

        const openBtn = $("lsVaultRecoverDawBtn");
        const dlBtn = $("lsVaultDownloadBtn");
        const delBtn = $("lsVaultDeleteBtn");

        if (openBtn) {
          openBtn.onclick = async () => {
            // Opening it switches the session the recorder works on: not while another one is still opening.
            if (window.LiveStudioDaw && typeof window.LiveStudioDaw.isOpening === "function" && window.LiveStudioDaw.isOpening()) {
              showStudioMessage("A session is still opening in the DAW. Wait for it to finish.", true);
              return;
            }
            openBtn.disabled = true;
            try {
              // The DAW's pending edits go into the session open until now, before it switches.
              if (window.LiveStudioDaw && typeof window.LiveStudioDaw.flushAutosave === "function") {
                await window.LiveStudioDaw.flushAutosave();
              }
              const loaded = await window.LiveStudioRecorder.loadVaultSession(latest.dirNameDate, latest.dirNameUid);
              lastRecordedResult = loaded;
              await adoptSessionDate(loaded.sessionDate);
              if (loaded.timestamps && loaded.timestamps.length > 0 && capturedTimestamps.length === 0) {
                capturedTimestamps = loaded.timestamps.slice();
                saveTimestampsToLocal();
                renderTimestampsEditor();
              }
              if ($("lsDawAutoLoadRecBtn")) {
                $("lsDawAutoLoadRecBtn").disabled = !(loaded.dryCh1File || loaded.dryCh2File || loaded.masterFile);
              }
              if (window.LiveStudioDaw && typeof window.LiveStudioDaw.openFromRecording === "function") {
                if ((await window.LiveStudioDaw.openFromRecording(loaded)) === false) return;
              }
              showStudioMessage(`Recovered recording "${latest.sessionUid}" from the ${latest.storage === "user_folder" ? "chosen SSD folder" : "Default SSD Vault"} into the DAW (session date ${loaded.sessionDate}).`, false);
            } catch (err) {
              showStudioMessage("Failed to recover vault session: " + err.message, true);
            } finally {
              openBtn.disabled = false;
            }
          };
        }

        if (dlBtn) {
          dlBtn.onclick = async () => {
            dlBtn.disabled = true;
            try {
              // Read only: saving copies does not change the session the DAW works on.
              const loaded = await window.LiveStudioRecorder.loadVaultSession(latest.dirNameDate, latest.dirNameUid, undefined, { open: false });
              triggerStemDownloads(loaded.fallbackDownloads || []);
              unexportedRecordingGuard = false;
              showStudioMessage(`Saving ${loaded.fallbackDownloads.length} recovered file(s) from SSD Vault to Downloads...`, false);
            } catch (err) {
              showStudioMessage("Failed to export vault stems: " + err.message, true);
            } finally {
              dlBtn.disabled = false;
            }
          };
        }

        if (delBtn) {
          // Never in one click, never while live or recording, and never erased: the session moves to the
          // Deleted folder next to Recordings, from where it can be moved back.
          const R = window.LiveStudioRecorder;
          const busyNow = () => Boolean(isLive || (R && R.isRecording()) || (R && R.isStreamCopyActive && R.isStreamCopyActive()));
          delBtn.disabled = busyNow();
          delBtn.title = delBtn.disabled
            ? "Not while recording or live."
            : "Move this recording to the Deleted folder (asks first).";
          delBtn.onclick = () => {
            if (busyNow()) {
              showStudioMessage("A recording cannot be deleted while the studio is recording or live.", true);
              return;
            }
            const box = $("lsVaultDeleteConfirm");
            const text = $("lsVaultDeleteConfirmText");
            if (!box || !text) return;
            const gb = latest.totalBytes / 1073741824;
            const size = gb >= 1 ? `${gb.toFixed(2)} GB` : `${(latest.totalBytes / 1048576).toFixed(1)} MB`;
            const where = latest.storage === "opfs_vault" ? "the browser's own storage" : "the recordings folder";
            text.textContent = `Delete the recording of ${latest.sessionDate} (${latest.sessionUid}, ${formatTsMmSs(latest.durationSeconds)}, ${size})? ` +
              `These stems may be the only copy. It moves to the Deleted folder in ${where}, from where it can be moved back.`;
            box.classList.remove("ls-is-hidden");
            const yes = $("lsVaultDeleteConfirmBtn");
            const no = $("lsVaultDeleteCancelBtn");
            if (no) {
              no.onclick = () => box.classList.add("ls-is-hidden");
              no.focus();
            }
            if (yes) {
              yes.onclick = async () => {
                yes.disabled = true;
                try {
                  if (busyNow()) throw new Error("the studio started recording or went live.");
                  const res = await R.deleteVaultSession(latest.dirNameDate, latest.dirNameUid);
                  box.classList.add("ls-is-hidden");
                  await refreshVaultRecoveryBanner();
                  showStudioMessage(
                    res && res.movedTo
                      ? `Moved the recording ${latest.sessionUid} to ${res.movedTo}.`
                      : `The recording ${latest.sessionUid} was not found any more.`,
                    false
                  );
                } catch (err) {
                  showStudioMessage("The recording was not deleted: " + err.message, true);
                } finally {
                  yes.disabled = false;
                }
              };
            }
          };
        }
      } catch (_) { }
    }
    window.refreshVaultRecoveryBanner = refreshVaultRecoveryBanner;

    if (window.LiveStudioRecorder && typeof window.LiveStudioRecorder.restoreSavedDirectory === "function") {
      window.LiveStudioRecorder.restoreSavedDirectory().then((restored) => {
        syncFolderStatusUi();
        updateResourceStrip();
        // sessions (and crash parts) in the restored SSD folder join the recovery list
        if (restored && restored.restored) refreshVaultRecoveryBanner();
      });
    } else {
      syncFolderStatusUi();
    }
    refreshVaultRecoveryBanner();

    function getStudioProtectionStatus() {
      const recActive = Boolean(window.LiveStudioRecorder && window.LiveStudioRecorder.isRecording());
      const dawDirty = Boolean(
        window.LiveStudioDaw &&
        typeof window.LiveStudioDaw.hasUnsavedChanges === "function" &&
        window.LiveStudioDaw.hasUnsavedChanges()
      );
      const reasons = [];
      if (isLive) reasons.push("Live broadcast is currently ON AIR");
      if (recActive) reasons.push("Multitrack recording is actively writing stems");
      if (!recActive && unexportedRecordingGuard) reasons.push("Recorded session stems have not been published or saved");
      if (dawDirty) reasons.push("DAW project has unexported edits");
      // Work that a reload or a closed tab would cut off half-way (audit P7.12).
      if (r2UploadAbort) reasons.push("The final mix is being uploaded to Cloudflare R2");
      if (window.LiveStudioDaw && typeof window.LiveStudioDaw.isRendering === "function" && window.LiveStudioDaw.isRendering()) {
        reasons.push("The final mix is being rendered");
      }
      if (stoppingRecording) reasons.push("The recording is being saved");

      const recState = window.LiveStudioRecorder && typeof window.LiveStudioRecorder.getState === "function"
        ? window.LiveStudioRecorder.getState()
        : {};
      const canSaveStems = Boolean(
        !recActive &&
        lastRecordedResult &&
        Array.isArray(lastRecordedResult.fallbackDownloads) &&
        lastRecordedResult.fallbackDownloads.length > 0
      );
      return {
        protected: reasons.length > 0,
        reasons,
        recActive,
        canSaveStems,
        vaultBacked: recState.storageBackend === "opfs_vault" || Boolean(lastRecordedResult && lastRecordedResult.savedToDefaultVault)
      };
    }

    function armStudioHistoryGuard() {
      if (historyGuardArmed || !window.history || typeof window.history.pushState !== "function") return;
      try {
        window.history.pushState({ bpStudioGuard: true }, "", window.location.href);
        historyGuardArmed = true;
      } catch (_) { }
    }
    window.armStudioHistoryGuard = armStudioHistoryGuard;

    function triggerGuardPulse() {
      const dialog = $("lsRefreshGuardDialog");
      if (!dialog) return;
      dialog.classList.remove("is-locked-pulse");
      void dialog.offsetWidth;
      dialog.classList.add("is-locked-pulse");
    }

    function applyScreenFreeze(freeze) {
      const htmlEl = document.documentElement;
      const bodyEl = document.body;
      if (freeze) {
        if (htmlEl) htmlEl.classList.add("ls-screen-frozen");
        if (bodyEl) bodyEl.classList.add("ls-screen-frozen");
        frozenInertElements = [];
        const candidates = document.querySelectorAll(
          ".sidebar, .topbar, .ls-console-topbar, #lsResourceStrip, #lsIoRibbonDetails, #lsTabLivePane, #lsTabDawPane"
        );
        candidates.forEach((el) => {
          if (!el || el.closest("#lsRefreshGuardDialog")) return;
          frozenInertElements.push({
            el,
            prevInert: Boolean(el.inert),
            prevAriaHidden: el.getAttribute("aria-hidden")
          });
          el.inert = true;
          el.setAttribute("aria-hidden", "true");
        });
      } else {
        if (htmlEl) htmlEl.classList.remove("ls-screen-frozen");
        if (bodyEl) bodyEl.classList.remove("ls-screen-frozen");
        frozenInertElements.forEach((entry) => {
          try {
            entry.el.inert = entry.prevInert;
            if (entry.prevAriaHidden === null) {
              entry.el.removeAttribute("aria-hidden");
            } else {
              entry.el.setAttribute("aria-hidden", entry.prevAriaHidden);
            }
          } catch (_) { }
        });
        frozenInertElements = [];
      }
    }

    function trapGuardWheelTouch(ev) {
      if (!refreshGuardOpen) return;
      ev.preventDefault();
      ev.stopPropagation();
    }

    function trapGuardKeydown(ev) {
      if (!refreshGuardOpen) return;
      const dialog = $("lsRefreshGuardDialog");
      const actionsBox = $("lsRefreshGuardActions");
      const key = String(ev.key || "");

      if (key === "Tab" && actionsBox) {
        const focusables = Array.from(actionsBox.querySelectorAll("button:not(:disabled)")).filter(
          (b) => b.style.display !== "none"
        );
        if (focusables.length > 0) {
          const idx = focusables.indexOf(document.activeElement);
          let nextIdx;
          if (ev.shiftKey) {
            nextIdx = idx <= 0 ? focusables.length - 1 : idx - 1;
          } else {
            nextIdx = idx === -1 || idx >= focusables.length - 1 ? 0 : idx + 1;
          }
          ev.preventDefault();
          ev.stopPropagation();
          focusables[nextIdx].focus();
          return;
        }
      }

      if ((key === "Enter" || ev.code === "Space") && dialog && document.activeElement && dialog.contains(document.activeElement)) {
        return;
      }

      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      triggerGuardPulse();
    }

    function closeRefreshGuardModal() {
      const dialog = $("lsRefreshGuardDialog");
      refreshGuardOpen = false;
      pendingGuardAction = null;
      applyScreenFreeze(false);
      window.removeEventListener("wheel", trapGuardWheelTouch, true);
      window.removeEventListener("touchmove", trapGuardWheelTouch, true);
      window.removeEventListener("keydown", trapGuardKeydown, true);
      if (dialog) {
        try {
          if (typeof dialog.close === "function" && dialog.open) dialog.close();
        } catch (_) { }
        dialog.removeAttribute("open");
      }
    }

    function openRefreshGuardModal(actionInfo) {
      const status = getStudioProtectionStatus();
      if (!status.protected) return false;

      const dialog = $("lsRefreshGuardDialog");
      if (!dialog) return false;

      pendingGuardAction = actionInfo || { actionType: "reload" };
      const titleEl = $("lsRefreshGuardTitle");
      const descEl = $("lsRefreshGuardDesc");
      const metaEl = $("lsRefreshGuardMeta");
      const saveBtn = $("lsGuardSaveStemsBtn");
      const leaveBtn = $("lsGuardConfirmLeaveBtn");

      const isLeave = pendingGuardAction.actionType === "navigate" || pendingGuardAction.actionType === "back";
      if (titleEl) {
        titleEl.textContent = status.recActive
          ? "Recording In Progress — Screen Locked"
          : (isLive ? "Live Broadcast ON AIR — Screen Locked" : "Unsaved Session Work — Confirm Refresh");
      }
      if (descEl) {
        descEl.textContent = status.recActive
          ? "You attempted to refresh or leave while recording. Stems are streaming to Default SSD Vault, but refreshing now will stop capture. Screen interaction is frozen until you choose an option:"
          : "You attempted to refresh or leave before publishing or closing this session. Screen interaction is frozen until you choose an option:";
      }
      if (metaEl) {
        const recStats = window.LiveStudioRecorder && window.LiveStudioRecorder.getStats ? window.LiveStudioRecorder.getStats() : null;
        const statsLine = status.recActive && recStats
          ? `Captured so far: ${formatTsMmSs(recStats.elapsedSeconds)} (${(recStats.totalBytes / (1024 * 1024)).toFixed(2)} MB)\n`
          : (status.vaultBacked ? "Safe copy stored in Default SSD Vault (BhajanPlanner/Recordings).\n" : "");
        metaEl.textContent = statsLine + status.reasons.join(" · ");
      }
      if (saveBtn) {
        saveBtn.style.display = status.canSaveStems ? "inline-flex" : "none";
      }
      if (leaveBtn) {
        leaveBtn.textContent = isLeave ? "Discard & Leave Page" : "Discard & Refresh Anyway";
      }

      refreshGuardOpen = true;
      applyScreenFreeze(true);
      window.addEventListener("wheel", trapGuardWheelTouch, { passive: false, capture: true });
      window.addEventListener("touchmove", trapGuardWheelTouch, { passive: false, capture: true });
      window.addEventListener("keydown", trapGuardKeydown, true);

      try {
        if (typeof dialog.showModal === "function") {
          if (!dialog.open) dialog.showModal();
        } else {
          dialog.setAttribute("open", "open");
        }
      } catch (_) {
        dialog.setAttribute("open", "open");
      }
      $("lsGuardStayBtn")?.focus();
      return true;
    }

    const guardDialog = $("lsRefreshGuardDialog");
    if (guardDialog) {
      guardDialog.addEventListener("cancel", (ev) => {
        ev.preventDefault();
        triggerGuardPulse();
      });
      guardDialog.addEventListener("click", (ev) => {
        if (ev.target === guardDialog) {
          ev.preventDefault();
          triggerGuardPulse();
        }
      });
    }

    if ($("lsGuardStayBtn")) {
      $("lsGuardStayBtn").onclick = () => {
        closeRefreshGuardModal();
        showStudioMessage("Stayed in Studio — recording and session state preserved.", false);
      };
    }

    if ($("lsGuardSaveStemsBtn")) {
      $("lsGuardSaveStemsBtn").onclick = () => {
        if (lastRecordedResult && Array.isArray(lastRecordedResult.fallbackDownloads) && lastRecordedResult.fallbackDownloads.length > 0) {
          triggerStemDownloads(lastRecordedResult.fallbackDownloads);
          unexportedRecordingGuard = false;
          closeRefreshGuardModal();
          showStudioMessage(`Triggered Download of ${lastRecordedResult.fallbackDownloads.length} session file(s). Stayed safely in Studio!`, false);
        } else {
          closeRefreshGuardModal();
        }
      };
    }

    if ($("lsGuardConfirmLeaveBtn")) {
      $("lsGuardConfirmLeaveBtn").onclick = async () => {
        const action = pendingGuardAction || { actionType: "reload" };
        bypassUnloadOnce = true;
        unexportedRecordingGuard = false;
        if (window.LiveStudioRecorder && window.LiveStudioRecorder.isRecording()) {
          try {
            await window.LiveStudioRecorder.stopRecording(capturedTimestamps);
          } catch (_) { }
        }
        closeRefreshGuardModal();
        if (action.actionType === "navigate" && action.targetUrl) {
          window.location.href = action.targetUrl;
        } else if (action.actionType === "back") {
          window.history.back();
        } else {
          window.location.reload();
        }
      };
    }

    const interceptRefreshKey = (ev) => {
      if (refreshGuardOpen) return;
      const key = String(ev.key || "").toLowerCase();
      const isReloadKey = key === "f5" || ((ev.ctrlKey || ev.metaKey) && key === "r");
      if (!isReloadKey) return;
      if (getStudioProtectionStatus().protected) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        openRefreshGuardModal({ actionType: "reload" });
      }
    };

    const interceptLinkNav = (ev) => {
      if (refreshGuardOpen) return;
      const anchor = ev.target && ev.target.closest ? ev.target.closest("a[href]") : null;
      if (!anchor || anchor.hasAttribute("download")) return;
      if (anchor.closest("#lsRefreshGuardDialog")) return;
      const href = anchor.getAttribute("href") || "";
      if (!href || href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("blob:") || anchor.target === "_blank") {
        return;
      }
      if (getStudioProtectionStatus().protected) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        openRefreshGuardModal({ actionType: "navigate", targetUrl: anchor.href });
      }
    };

    window.addEventListener("keydown", interceptRefreshKey, true);
    document.addEventListener("click", interceptLinkNav, true);
    try {
      if (window.parent && window.parent !== window && window.parent.location.origin === window.location.origin) {
        window.parent.addEventListener("keydown", interceptRefreshKey, true);
        window.parent.document.addEventListener("click", interceptLinkNav, true);
      }
    } catch (_) { }

    window.addEventListener("popstate", () => {
      if (bypassUnloadOnce) return;
      if (getStudioProtectionStatus().protected) {
        armStudioHistoryGuard();
        openRefreshGuardModal({ actionType: "back" });
      }
    });

    window.addEventListener("beforeunload", (ev) => {
      if (bypassUnloadOnce) return;
      const status = getStudioProtectionStatus();
      if (status.protected) {
        ev.preventDefault();
        ev.returnValue = "";
        openRefreshGuardModal({ actionType: "reload" });
      }
    });

    drawEqAndSpectrum();
    setProcTab("vocal");
    setRecTab("ssd");
    loadTimestampsFromLocal();
    renderTimestampsEditor();
    updateRecorderUi();

    // Subscribe to server SSE so listener count stays live even before WS ping
    if (typeof EventSource === "function") {
      eventSource = new EventSource("/api/live-stream/events");
      eventSource.addEventListener("status", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          streamState = data;
          const cnt = $("lsListenerCount");
          if (cnt) cnt.textContent = String(data.listenerCount || 0);
        } catch (_) { }
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", wireStudioEvents);
  } else {
    wireStudioEvents();
  }
})(window, document);
