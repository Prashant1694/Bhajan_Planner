/**
 * Multitrack Post-Production DAW UI, Dynamic Tracks, Modular Per-Track FX Rack,
 * Live Preview & Offline MP3 Mastering Renderer
 */
(function (window, document) {
  "use strict";

  const Engine = window.LiveStreamDawEngine;
  const Dsp = window.LiveStreamDsp;
  const UiKit = window.LiveStudioUiKit;
  const DawMedia = window.LiveStudioDawMedia;

  const state = Engine ? Engine.createInitialState() : null;
  // The DAW project file. project.json in the same folder is the recorder's raw-recording manifest.
  const DAW_PROJECT_FILENAME = "daw-project.json";
  const sourceBuffers = {}; // sourceId -> { ch1, ch2, stereo, peaks1, peaks2, duration, sampleRate, hasTwoTracks }

  let decodeCtx = null;
  let previewCtx = null;
  let activePreviewNodes = [];
  let activePreviewGraph = null;
  // The mix engine (FX core) renders preview, export and freeze alike, so the export is the mix that was
  // heard. The Web Audio graph further down is the fallback: shuttle speeds other than 1x, or a project the
  // engine cannot take (MixEngine.canRender). localStorage "bpDawClassicEngine" = "1" forces the fallback.
  const MixEngine = window.LiveStreamMixEngine || null;
  const Mixer = window.LiveStreamMixer || null;
  const Vst3 = window.LiveStreamVst3 || null;
  const MasterStream = window.LiveStreamMasterStream || null;
  // Phase 10: the export's tracks rendered by workers on other cores, bit for bit the same mix.
  const ParallelMix = window.LiveStreamParallelMix || null;
  // Phase 8, Finish Session: the session journal, export formats and sinks, the quality gate, markers.
  const Journal = window.LiveStreamSessionJournal || null;
  const FinishSession = window.LiveStreamFinishSession || null;
  const Markers = window.LiveStreamMarkers || null;
  const QualityGate = window.LiveStreamQualityGate || null;
  const ExportSinks = window.LiveStreamExportSinks || null;
  let hydrateManifestImpl = null; // hydrateAndApplyManifest, set when the DAW wires its controls
  let referenceTrack = null; // the live stream copy lined up with the stems (A/B)
  let vst3PrefixCache = { key: "", prefix: {} };
  let lastExportCores = 1; // how many cores the last export's mix used (Phase 10, the parallel mix)
  let vst3Rendering = false;
  let enginePreview = null;
  let lastRenderUsedMixEngine = false;
  let isPlaying = false;
  // The session openFromRecording is opening: one at a time (audit P7.2).
  let openingSession = null;
  let playStartTimelineSec = 0;
  let playStartCtxTime = 0;
  let playheadSec = 0;
  let previewRaf = null;

  let zoomLevel = 1;
  let laneHeightPx = 156;
  let waveScale = 1;
  let activeTool = "time"; // "move" | "razor" | "slip" | "time"
  let activeLeftTab = "files"; // "files" | "fx" | "props"
  let activeCenterMode = "multitrack"; // "multitrack" | "mixer"
  let activeDawWorkspace = "arrange"; // "arrange" | "recording" | "mixing" | "mastering"
  let activeInspTab = "track"; // "track" | "fx" | "sends"
  let shuttleSpeed = 1.0;
  let razorHoverSec = null;
  let razorHoverAll = false;
  let clipDragState = null;
  let isNavDragging = false;
  let shuttleReverseRaf = 0;
  let selectedClipId = null;
  const selectedClipIds = new Set();
  let selectedFxSlotId = null;
  let pendingLoadTrackId = null;
  let selectionStart = null;
  let selectionEnd = null;
  let showAutomation = false;
  let activeAutoLane = "gain";
  let snapEnabled = false;
  let clipboardClips = [];
  let historyMenuOpen = false;
  const waveformMemoryCache = new Map();
  const frozenTrackBuffers = {}; // trackId -> { audioBuf, pyramid }

  let lastRenderedMp3Url = null;
  let lastRenderedFile = null;
  // P1.15: the project's revision last written to the session folder (autosave, save or render). Edits
  // are saved there by themselves a few seconds after they stop (local only, never uploaded).
  let savedRevision = 0;
  let autosaveTimer = null;
  let autosaveKey = null; // the session the pending autosave belongs to
  let lastProjectMeta = null; // localFiles / exportSettings of the last render, kept by the autosaves
  const AUTOSAVE_DELAY_MS = 4000;
  let isRendering = false;
  let isDraggingSelection = false;
  let isScrubbingPlayhead = false;
  let isSlipDragging = false;
  let draggingAutoPoint = null;
  let dragAnchorSec = 0;
  let slipAccumSec = 0;
  let isRecording = false;
  let recSession = null;
  let learningTrackId = null;
  const dawTrackMetersDb = {};
  let dawMeterRaf = 0;
  let dawRawFeedActive = false;
  let dawFallbackStream = null;
  let dawFallbackCtx = null;
  let dawFallbackNode = null;
  let dawMonitorCtx = null;
  const dawMonitorTrackChains = new Map();
  const dawAnalyserScratch = new Float32Array(256);

  function setAuditionTool(toolName) {
    const allowed = ["move", "razor", "slip", "time"];
    activeTool = allowed.includes(toolName) ? toolName : "time";
    const labels = {
      move: "MOVE TOOL (V)",
      razor: "RAZOR TOOL (R) · Shift=All",
      slip: "SLIP TOOL (Y)",
      time: "TIME SELECTION (T)"
    };
    const badge = $("lsDawActiveToolBadge");
    if (badge) badge.textContent = labels[activeTool];
    const btnMap = {
      move: $("lsDawToolMoveBtn"),
      razor: $("lsDawToolRazorBtn"),
      slip: $("lsDawToolSlipBtn"),
      time: $("lsDawToolTimeBtn")
    };
    Object.keys(btnMap).forEach((k) => {
      if (btnMap[k]) btnMap[k].classList.toggle("is-active", k === activeTool);
    });
    const canvas = $("lsDawCanvas");
    if (canvas) {
      canvas.style.cursor = activeTool === "razor" ? "col-resize" : (activeTool === "slip" ? "ew-resize" : (activeTool === "move" ? "grab" : "crosshair"));
    }
    if (activeTool !== "razor") {
      razorHoverSec = null;
      drawCanvas();
    }
  }

  function setAuditionLeftTab(tabName) {
    const valid = ["files", "fx", "props"];
    activeLeftTab = valid.includes(tabName) ? tabName : "files";
    document.querySelectorAll("[data-au-left-tab]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.auLeftTab === activeLeftTab);
    });
    document.querySelectorAll("[data-au-left-pane]").forEach((pane) => {
      pane.classList.toggle("ls-is-hidden", pane.dataset.auLeftPane !== activeLeftTab);
    });
  }

  function setAuditionCenterMode(modeName) {
    activeCenterMode = modeName === "mixer" ? "mixer" : "multitrack";
    if ($("lsDawModeMultitrackBtn")) $("lsDawModeMultitrackBtn").classList.toggle("is-active", activeCenterMode === "multitrack");
    if ($("lsDawModeMixerBtn")) $("lsDawModeMixerBtn").classList.toggle("is-active", activeCenterMode === "mixer");
    if ($("lsDawMultitrackView")) $("lsDawMultitrackView").classList.toggle("ls-is-hidden", activeCenterMode === "mixer");
    if ($("lsDawMixerView")) $("lsDawMixerView").classList.toggle("ls-is-hidden", activeCenterMode !== "mixer");
    if (activeCenterMode === "mixer") renderMixerConsole();
  }

  function formatGainDb(pctVal) {
    const g = Number(pctVal ?? 100);
    if (g <= 0.5) return "-∞ dB";
    const db = 20 * Math.log10(g / 100);
    return `${db >= 0 ? "+" : ""}${db.toFixed(1)}dB`;
  }

  function formatPanLabel(panVal) {
    return UiKit.formatPanLabel(panVal);
  }

  function syncRangeDigits() {
    const el = $("lsDawRangeDigits");
    if (!el) return;
    if (selectionStart != null && selectionEnd != null && Math.abs(selectionEnd - selectionStart) >= 0.05) {
      const a = Math.min(selectionStart, selectionEnd);
      const b = Math.max(selectionStart, selectionEnd);
      el.textContent = `In ${formatTimecode(a, false)} · Out ${formatTimecode(b, false)} · Δ ${(b - a).toFixed(1)}s`;
    } else {
      el.textContent = `In --:-- · Out --:--`;
    }
  }

  function renderMediaBin() {
    const list = $("lsDawMediaBinList");
    if (!list || !state) return;
    const sources = Object.values(state.sources || {});
    if (sources.length === 0) {
      list.innerHTML = `<div class="ls-au-empty-note">No audio files loaded yet. Open a recording or drop audio onto any track.</div>`;
      return;
    }
    list.innerHTML = "";
    sources.forEach((src) => {
      const row = document.createElement("div");
      row.className = "ls-au-media-item";
      const info = document.createElement("div");
      info.style.minWidth = "0";
      const nm = document.createElement("div");
      nm.className = "ls-au-media-name";
      nm.textContent = src.name || src.id;
      nm.title = src.name || src.id;
      const meta = document.createElement("div");
      meta.className = "ls-au-media-meta";
      meta.textContent = `${formatTimecode(src.duration || 0, false)} · ${Math.round((src.sampleRate || 48000) / 1000)}kHz${src.hasTwoTracks ? " · Dual" : ""}`;
      info.appendChild(nm);
      info.appendChild(meta);

      const insBtn = document.createElement("button");
      insBtn.type = "button";
      insBtn.className = "ls-btn-mini";
      insBtn.textContent = "+ Insert";
      insBtn.title = `Insert ${src.name} onto selected track at playhead`;
      insBtn.onclick = () => {
        const targetTr = state.selectedTrackId && state.selectedTrackId !== "master"
          ? state.selectedTrackId
          : (state.tracks[0] && state.tracks[0].id);
        const clip = Engine.appendClip(state, {
          sourceId: src.id,
          trackId: targetTr,
          timelineOffsetSec: playheadSec,
          label: src.name || "Clip",
          duration: src.duration
        });
        syncClipSelection(clip.id);
        updateAllDawUi();
      };
      row.appendChild(info);
      row.appendChild(insBtn);
      list.appendChild(row);
    });
  }

  function renderMixerConsole() {
    const host = $("lsDawMixerStrips");
    if (!host || !state) return;
    host.innerHTML = "";
    const catalog = window.LiveStudioBridge && typeof window.LiveStudioBridge.getInputChannelCatalog === "function"
      ? window.LiveStudioBridge.getInputChannelCatalog()
      : [];

    state.tracks.forEach((tr, idx) => {
      const roleClass = idx === 0 || tr.role === "ch1" ? " is-ch1-vocal" : " is-ch2-inst";
      const strip = document.createElement("div");
      strip.className = `ls-au-mixer-strip${roleClass}${state.selectedTrackId === tr.id ? " is-selected" : ""}`;
      strip.style.borderTopColor = resolveProTrackColor(tr, idx);
      strip.onclick = (ev) => {
        if (ev.target.closest("button,input,select")) return;
        Engine.selectTrack(state, tr.id);
        renderTrackHeaders();
        renderMixerConsole();
        renderFxRack();
        renderRightTrackInspector();
      };

      const title = document.createElement("div");
      title.className = "ls-daw-track-title";
      title.style.textAlign = "center";
      title.textContent = tr.name;

      const inpSel = document.createElement("select");
      inpSel.className = "ls-daw-track-input-select";
      const nOpt = document.createElement("option");
      nOpt.value = "none";
      nOpt.textContent = "In: None";
      inpSel.appendChild(nOpt);
      catalog.forEach((c) => {
        const o = document.createElement("option");
        o.value = c.id;
        o.textContent = c.label;
        inpSel.appendChild(o);
      });
      inpSel.value = catalog.some((c) => String(c.id) === String(tr.inputSource)) ? String(tr.inputSource) : "none";
      inpSel.onchange = () => {
        Engine.updateTrackProps(state, tr.id, { inputSource: inpSel.value });
        renderTrackHeaders();
        renderRightTrackInspector();
        syncDawHardwareFeedState();
      };

      const badgeRow = document.createElement("div");
      badgeRow.className = "ls-btn-row";
      badgeRow.style.justifyContent = "center";
      [
        { lbl: "M", cls: tr.mute ? " is-muted-active" : "", prop: "mute", val: !tr.mute },
        { lbl: "S", cls: tr.solo ? " is-solo-active" : "", prop: "solo", val: !tr.solo },
        { lbl: "R", cls: tr.recordArmed ? " is-rec-armed" : "", prop: "recordArmed", val: !tr.recordArmed },
        { lbl: "I", cls: tr.inputMonitor ? " is-mon-active" : "", prop: "inputMonitor", val: !tr.inputMonitor }
      ].forEach((b) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `ls-btn-mini ls-au-trk-badge${b.cls}`;
        btn.textContent = b.lbl;
        btn.onclick = () => {
          Engine.updateTrackProps(state, tr.id, { [b.prop]: b.val });
          renderTrackHeaders();
          renderMixerConsole();
          renderRightTrackInspector();
          syncLivePreviewTracks();
          syncDawHardwareFeedState();
        };
        badgeRow.appendChild(btn);
      });

      // Pan Control Row
      const panWrap = document.createElement("div");
      panWrap.className = "ls-au-mixer-pan-row";
      const panLabel = document.createElement("span");
      panLabel.className = "ls-slider-label";
      panLabel.textContent = "Pan";
      const panSlider = document.createElement("input");
      panSlider.type = "range";
      panSlider.className = "ls-range";
      panSlider.min = "-100";
      panSlider.max = "100";
      panSlider.value = String(tr.pan ?? 0);
      const panValEl = document.createElement("span");
      panValEl.className = "ls-daw-track-val";
      panValEl.textContent = formatPanLabel(tr.pan ?? 0);
      panSlider.oninput = () => {
        Engine.updateTrackProps(state, tr.id, { pan: Number(panSlider.value) });
        panValEl.textContent = formatPanLabel(tr.pan);
        renderTrackHeaders();
        syncLivePreviewTracks();
        syncDawMonitorParams();
      };
      panWrap.appendChild(panLabel);
      panWrap.appendChild(panSlider);
      panWrap.appendChild(panValEl);

      // Fader + Live Track Meter Cluster
      const faderBay = document.createElement("div");
      faderBay.className = "ls-au-mixer-fader-bay";
      const faderWrap = document.createElement("div");
      faderWrap.className = "ls-au-mixer-fader-wrap";
      const volSlider = document.createElement("input");
      volSlider.type = "range";
      volSlider.className = "ls-range";
      volSlider.style.width = "104px";
      volSlider.style.transform = "rotate(-90deg)";
      volSlider.min = "0";
      volSlider.max = "180";
      volSlider.value = String(tr.gain ?? 100);
      const dbRead = document.createElement("div");
      dbRead.className = "ls-daw-track-val";
      dbRead.style.textAlign = "center";
      dbRead.textContent = formatGainDb(tr.gain ?? 100);
      volSlider.oninput = () => {
        Engine.updateTrackProps(state, tr.id, { gain: Number(volSlider.value) });
        dbRead.textContent = formatGainDb(tr.gain);
        renderTrackHeaders();
        syncLivePreviewTracks();
        syncDawMonitorParams();
      };
      faderWrap.appendChild(volSlider);

      const meterTrack = document.createElement("div");
      meterTrack.className = "ls-daw-track-meter ls-au-mixer-meter";
      const meterFill = document.createElement("div");
      meterFill.className = "ls-daw-track-meter-fill";
      meterTrack.appendChild(meterFill);

      faderBay.appendChild(faderWrap);
      faderBay.appendChild(meterTrack);

      const fxBtn = document.createElement("button");
      fxBtn.type = "button";
      fxBtn.className = "ls-btn-mini";
      fxBtn.textContent = `FX (${(tr.fxRack || []).length})`;
      fxBtn.onclick = () => {
        Engine.selectTrack(state, tr.id);
        setAuditionLeftTab("fx");
        renderFxRack();
      };

      strip.appendChild(title);
      strip.appendChild(inpSel);
      strip.appendChild(badgeRow);
      strip.appendChild(panWrap);
      strip.appendChild(faderBay);
      strip.appendChild(dbRead);
      strip.appendChild(fxBtn);
      host.appendChild(strip);
    });

    if (state.masterTrack) {
      const m = state.masterTrack;
      const mStrip = document.createElement("div");
      mStrip.className = `ls-au-mixer-strip is-master${state.selectedTrackId === "master" ? " is-selected" : ""}`;
      mStrip.onclick = () => {
        Engine.selectTrack(state, "master");
        setAuditionLeftTab("fx");
        renderFxRack();
        renderMixerConsole();
      };
      const mTitle = document.createElement("div");
      mTitle.className = "ls-daw-track-title";
      mTitle.style.textAlign = "center";
      mTitle.textContent = "Master Bus";
      const mSliderWrap = document.createElement("div");
      mSliderWrap.className = "ls-au-mixer-fader-wrap";
      const mFader = document.createElement("input");
      mFader.type = "range";
      mFader.className = "ls-range";
      mFader.style.width = "104px";
      mFader.style.transform = "rotate(-90deg)";
      mFader.min = "0";
      mFader.max = "180";
      mFader.value = String(m.gain ?? 100);
      const mDb = document.createElement("div");
      mDb.className = "ls-daw-track-val";
      mDb.style.textAlign = "center";
      mDb.textContent = formatGainDb(m.gain ?? 100);
      mFader.oninput = () => {
        Engine.updateTrackProps(state, "master", { gain: Number(mFader.value) });
        mDb.textContent = formatGainDb(m.gain);
        syncLivePreviewTracks();
      };
      mSliderWrap.appendChild(mFader);
      const mFx = document.createElement("button");
      mFx.type = "button";
      mFx.className = "ls-btn-mini";
      mFx.textContent = `Master FX (${(m.fxRack || []).length})`;
      mStrip.appendChild(mTitle);
      mStrip.appendChild(mSliderWrap);
      mStrip.appendChild(mDb);
      mStrip.appendChild(mFx);
      host.appendChild(mStrip);
    }
  }

  function drawNavigatorCanvas() {
    const nav = $("lsDawNavigatorCanvas");
    const wrap = $("lsDawCanvasWrap");
    if (!nav || !state || !Engine) return;
    const w = Math.max(200, nav.parentElement ? nav.parentElement.clientWidth : 600);
    const h = 24;
    const dpr = window.devicePixelRatio || 1;
    nav.style.width = `${w}px`;
    nav.style.height = `${h}px`;
    if (nav.width !== Math.floor(w * dpr) || nav.height !== Math.floor(h * dpr)) {
      nav.width = Math.floor(w * dpr);
      nav.height = Math.floor(h * dpr);
    }
    const ctx = nav.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const pal = getStudioPalette();
    ctx.fillStyle = pal.canvasBg;
    ctx.fillRect(0, 0, w, h);

    const layout = Engine.computeTimelineLayout(state.clips);
    const totalDur = Math.max(10, layout.totalDuration);
    layout.items.forEach((it) => {
      const x0 = (it.timelineStart / totalDur) * w;
      const cw = Math.max(2, (it.duration / totalDur) * w);
      const isCh2 = it.clip && it.clip.trackId === "track-2";
      ctx.fillStyle = colorWithAlpha(isCh2 ? pal.instWave : pal.vocalWave, 0.55);
      ctx.fillRect(x0, isCh2 ? Math.round(h * 0.5) : 4, cw, Math.max(4, Math.round(h * 0.34)));
    });
    (state.markers || []).forEach((m) => {
      const mx = (m.start_seconds / totalDur) * w;
      ctx.fillStyle = pal.success;
      ctx.fillRect(mx - 1, 1, 2, h - 2);
    });
    if (wrap && wrap.scrollWidth > 0) {
      const viewStart = (wrap.scrollLeft / wrap.scrollWidth) * w;
      const viewW = Math.max(16, (wrap.clientWidth / wrap.scrollWidth) * w);
      ctx.fillStyle = colorWithAlpha(pal.gold, 0.16);
      ctx.fillRect(viewStart, 1, Math.min(w - viewStart, viewW), h - 2);
      ctx.strokeStyle = pal.gold;
      ctx.lineWidth = 1.4;
      ctx.strokeRect(viewStart + 0.5, 1.5, Math.min(w - viewStart - 1, Math.max(10, viewW - 1)), h - 3);
    }
    const px = Math.min(w - 1, Math.max(0, (playheadSec / totalDur) * w));
    ctx.fillStyle = pal.playhead;
    ctx.fillRect(px, 0, 1.8, h);
  }

  function stopShuttleReverse() {
    if (shuttleReverseRaf) {
      window.cancelAnimationFrame(shuttleReverseRaf);
      shuttleReverseRaf = 0;
    }
  }

  function syncShuttleBadge() {
    const b = $("lsDawShuttleBadge");
    if (!b) return;
    if (!isPlaying && !shuttleReverseRaf) {
      b.textContent = "1.0×";
      return;
    }
    b.textContent = shuttleSpeed < 0 ? `${shuttleSpeed.toFixed(1)}× ◀◀` : `${shuttleSpeed.toFixed(1)}×`;
  }

  function stepShuttle(dir) {
    if (!state) return;
    if (dir < 0) {
      const prevSpeed = shuttleSpeed;
      stopPreviewPlayback(false);
      const revs = [-1, -2, -4];
      const nextIdx = revs.indexOf(prevSpeed);
      shuttleSpeed = nextIdx >= 0 ? revs[Math.min(revs.length - 1, nextIdx + 1)] : -1;
      let lastMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const stepRev = () => {
        if (shuttleSpeed >= 0) {
          stopShuttleReverse();
          syncShuttleBadge();
          return;
        }
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const dt = Math.min(0.1, Math.max(0, (now - lastMs) / 1000));
        lastMs = now;
        playheadSec = Math.max(0, playheadSec - dt * Math.abs(shuttleSpeed));
        const layout = Engine.computeTimelineLayout(state.clips);
        updateTransportReadout(layout.totalDuration);
        drawCanvas();
        if (playheadSec <= 0) {
          shuttleSpeed = 1.0;
          stopShuttleReverse();
          syncShuttleBadge();
          return;
        }
        shuttleReverseRaf = window.requestAnimationFrame(stepRev);
      };
      syncShuttleBadge();
      shuttleReverseRaf = window.requestAnimationFrame(stepRev);
      return;
    }
    stopShuttleReverse();
    const fwds = [1, 1.5, 2, 3];
    if (!isPlaying || shuttleSpeed <= 0) {
      shuttleSpeed = 1.0;
    } else {
      const idx = fwds.indexOf(shuttleSpeed);
      shuttleSpeed = idx >= 0 ? fwds[Math.min(fwds.length - 1, idx + 1)] : 1.5;
    }
    startPreviewPlayback();
    syncShuttleBadge();
  }

  function resolveTrackPinRoute(spec) {
    const s = String(spec == null ? "none" : spec).trim().toLowerCase();
    if (!s || s === "none" || s === "off" || s === "-1") return { mode: "none", pins: [] };
    if (s === "stereo") return { mode: "stereo", pins: [0, 1] };
    if (s.startsWith("stereo:")) {
      const p = s.split(":").slice(1);
      return { mode: "stereo", pins: [Number(p[0]) || 0, Number(p[1]) || 1] };
    }
    const idx = Number(s);
    if (Number.isInteger(idx) && idx >= 0) return { mode: "mono", pins: [idx] };
    return { mode: "none", pins: [] };
  }

  function syncClipSelection(primaryId, additive = false) {
    if (!additive) selectedClipIds.clear();
    if (primaryId) {
      if (additive && selectedClipIds.has(primaryId) && selectedClipIds.size > 1) {
        selectedClipIds.delete(primaryId);
        selectedClipId = Array.from(selectedClipIds)[0] || null;
      } else {
        selectedClipIds.add(primaryId);
        selectedClipId = primaryId;
      }
    } else if (!additive) {
      selectedClipId = null;
    }
  }

  function $(id) {
    return document.getElementById(id);
  }

  function colorWithAlpha(col, alpha) {
    return UiKit.colorWithAlpha(col, alpha);
  }

  // Read from the CSS once per theme: every timeline draw read it again (a style recalculation each time; audit P7.8).
  let dawPaletteCache = null;
  let dawPaletteKey = "";
  function getStudioPalette() {
    const html = document.documentElement;
    const body = document.body;
    const key = `${html.getAttribute("data-theme") || ""}|${html.className}|${body ? `${body.getAttribute("data-theme") || ""}|${body.className}` : ""}`;
    if (dawPaletteCache && key === dawPaletteKey) return dawPaletteCache;
    dawPaletteKey = key;
    dawPaletteCache = readDawPaletteNow();
    return dawPaletteCache;
  }

  function readDawPaletteNow() {
    return UiKit.readStudioPalette({
      panel: ["--studio-panel", "#101521"],
      canvasBg: ["--studio-canvas-bg", "#060810"],
      rulerBg: ["--studio-ruler-bg", "#0e1320"],
      laneA: ["--studio-lane-a", "#0a0e18"],
      laneB: ["--studio-lane-b", "#0d121f"],
      laneSelected: ["--studio-lane-selected", "#141a2e"],
      border: ["--studio-border", "rgba(255, 255, 255, 0.06)"],
      grid: ["--studio-grid", "rgba(255, 255, 255, 0.06)"],
      gridZero: ["--studio-grid-zero", "rgba(245, 185, 66, 0.24)"],
      text: ["--studio-text", "#f3f5f8"],
      textSecondary: ["--studio-text-secondary", "#b6c2da"],
      textMuted: ["--studio-text-muted", "#7885a6"],
      accent: ["--studio-accent", "#8b5cf6"],
      accentSecondary: ["--studio-accent-secondary", "#22d3ee"],
      vocalWave: ["--studio-vocal-wave", "#f5b942"],
      instWave: ["--studio-inst-wave", "#22d3ee"],
      gold: ["--studio-gold", "#f5b942"],
      playhead: ["--studio-playhead", "#f5b942"],
      warn: ["--studio-warn", "#f59e0b"],
      danger: ["--studio-danger", "#ef4444"],
      success: ["--studio-success", "#22c55e"]
    });
  }

  function prepareHiDpiCanvas(canvas, fallbackW, fallbackH) {
    return UiKit.prepareHiDpiCanvas(canvas, fallbackW, fallbackH);
  }

  // Decoding and making buffers need no audio device: an OfflineAudioContext (a realtime one held the device and
  // an audio thread for the page's whole life; audit P7.9).
  function getDecodeContext() {
    if (!decodeCtx) {
      const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      decodeCtx = Offline ? new Offline(2, 1, 48000) : new Ctx({ sampleRate: 48000 });
    }
    return decodeCtx;
  }

  // Decoded audio that no clip uses (on the timeline or in an undo or redo step) is let go, with its source.
  function pruneUnusedSources() {
    const used = new Set();
    const note = (clips) => (clips || []).forEach((c) => {
      if (c && c.sourceId) used.add(c.sourceId);
    });
    note(state.clips);
    (state.undoStack || []).forEach((step) => note(step.clips));
    (state.redoStack || []).forEach((step) => note(step.clips));
    Object.keys(sourceBuffers).forEach((id) => {
      if (!used.has(id)) delete sourceBuffers[id];
    });
    Object.keys(state.sources || {}).forEach((id) => {
      if (!used.has(id)) delete state.sources[id];
    });
  }

  // The live stream copy of the session that was open: its audio element and object URL go with it.
  function releaseReferenceTrack() {
    const r = referenceTrack;
    referenceTrack = null;
    if (!r) return;
    if (r.timer) window.clearInterval(r.timer);
    if (r.audioEl) {
      try {
        r.audioEl.pause();
        r.audioEl.removeAttribute("src");
        r.audioEl.load();
      } catch { }
    }
    if (r.url) URL.revokeObjectURL(r.url);
  }

  // Opening another session lets the previous one's audio go (audit P7.9): its decoded stems stayed in memory
  // (about 1.4 GB for two hours) beside the new ones, B lined the live copy up against them, and a frozen track
  // played the old session's render. Its undo steps go too: they name audio that is no longer loaded.
  function forgetPreviousSessionAudio() {
    if (isPlaying) stopPreviewPlayback();
    Object.keys(frozenTrackBuffers).forEach((id) => {
      delete frozenTrackBuffers[id];
    });
    (state.tracks || []).forEach((tr) => {
      if (tr.frozen) tr.frozen = false;
    });
    state.clips = [];
    state.undoStack = [];
    state.redoStack = [];
    pruneUnusedSources();
  }

  function formatTimecode(sec, includeTenths) {
    const s = Math.max(0, Number(sec) || 0);
    const cfg = state && state.timelineConfig ? state.timelineConfig : null;
    if (cfg && cfg.rulerMode === "bars") {
      const bpm = Math.max(30, Number(cfg.bpm) || 96);
      const bpb = Math.max(2, Number(cfg.beatsPerBar) || 4);
      const totalBeats = (s * bpm) / 60;
      const bar = Math.floor(totalBeats / bpb) + 1;
      const beat = Math.floor(totalBeats % bpb) + 1;
      const sub = Math.floor((totalBeats - Math.floor(totalBeats)) * 4) + 1;
      return includeTenths ? `${bar}.${beat}.${sub}` : `${bar}:${beat}`;
    }
    if (cfg && cfg.rulerMode === "samples") {
      const sr = Math.max(8000, Number(cfg.sampleRate) || 48000);
      return `${Math.round(s * sr).toLocaleString()} smp`;
    }
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = Math.floor(s % 60);
    const tenths = Math.floor((s - Math.floor(s)) * 10);
    const base =
      h > 0
        ? `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`
        : `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    return includeTenths ? `${base}.${tenths}` : base;
  }

  /**
   * Pure-JS RIFF/WAV fallback decoder for 16-bit PCM, 24-bit PCM, and 32-bit IEEE Float WAVs.
   */
  function decodeWavFallback(...args) {
    return DawMedia.decodeWavFallback(...args);
  }

  // ---- Stems at half the memory (Phase 9) ----
  // A stem on the 16-bit grid (this laptop's interface) is held as 16-bit integers (DawMedia.CompactPcm):
  // half the memory of float32, and the mix is bit-identical. localStorage.bpDawFloatStems = "1" decodes
  // stems to float32 AudioBuffers as before.
  async function decodeStemFile(file, onProgress) {
    if (DawMedia && typeof DawMedia.decodeWavCompact === "function" && window.localStorage.getItem("bpDawFloatStems") !== "1") {
      const compact = await DawMedia.decodeWavCompact(file, { sampleRate: getDecodeContext().sampleRate, onProgress });
      if (compact) return compact;
    }
    return decodeAudioFile(file, onProgress);
  }

  // A source channel's samples and their scale, for code that reads them in place.
  const stemData = (buf) => (!buf ? new Float32Array(0) : buf.compact ? buf.data : buf.getChannelData(0));
  const stemScale = (buf) => (buf && buf.compact ? buf.scale : 1);

  // A Web Audio buffer for the old fallback graph (a CompactPcm makes one on first use).
  function webAudioBuffer(buf) {
    if (!buf || !buf.compact) return buf;
    return buf.asAudioBuffer((channels, length, sampleRate) => new AudioBuffer({ numberOfChannels: channels, length, sampleRate }));
  }

  // True peak of [s0, s1) of a source's first channel, in pieces for a compact stem (no whole float copy).
  function truePeakDbInRange(buf, s0, s1) {
    if (!Dsp || typeof Dsp.measureTruePeakDb !== "function") return -6;
    if (!buf.compact) return Dsp.measureTruePeakDb(buf.getChannelData(0).subarray(s0, s1));
    let peak = -Infinity;
    const step = 1 << 20;
    for (let a = s0; a < s1; a += step) {
      // a little overlap so the oversampled peak at a piece boundary is not missed
      const piece = buf.toFloat32(Math.max(s0, a - 64), Math.min(s1, a + step));
      peak = Math.max(peak, Dsp.measureTruePeakDb(piece));
    }
    return peak;
  }

  // Buffers decoded from WAV files by the DAW's own decoder (not the browser's, which may resample).
  const directWavBuffers = new WeakSet();

  async function decodeAudioFile(file, onProgress) {
    const ctx = getDecodeContext();
    if (!file || !(file.size > 44)) {
      throw new Error(`"${file && file.name}" has no audio samples (${file ? file.size : 0} bytes).`);
    }
    // WAV stems are read in slices straight into the AudioBuffer, so a long session is never held in
    // memory as a file (plus a copy) on top of its decoded audio.
    const direct = await DawMedia.decodeWavProgressive(file, ctx, { onProgress });
    if (direct) {
      directWavBuffers.add(direct); // an export worker can read these same samples from the file
      return direct;
    }
    const buf = await file.arrayBuffer();
    try {
      const cloned = buf.slice(0);
      return await ctx.decodeAudioData(cloned);
    } catch (err) {
      const fallback = decodeWavFallback(buf, ctx);
      if (fallback) return fallback;
      throw err;
    }
  }

  function extractPeaks(...args) {
    return DawMedia.extractPeaks(...args);
  }

  function buildWaveformPyramid(...args) {
    return DawMedia.buildWaveformPyramid(...args);
  }

  function pickPyramidTier(pyramid, fallbackPeaks, pxWidth) {
    return DawMedia.pickPyramidTier(pyramid, fallbackPeaks, pxWidth, zoomLevel);
  }

  async function persistWaveformPyramid(stemKey, pyramid) {
    if (!window.LiveStudioRecorder || typeof window.LiveStudioRecorder.saveWaveformCache !== "function" || !pyramid) {
      return;
    }
    try {
      await window.LiveStudioRecorder.saveWaveformCache(stemKey, {
        coarse: { min: Array.from(pyramid.coarse.min), max: Array.from(pyramid.coarse.max) },
        medium: { min: Array.from(pyramid.medium.min), max: Array.from(pyramid.medium.max) }
      });
    } catch (_) { }
  }

  async function getOrBuildPyramid(floatArray, cacheKey, scale = 1) {
    if (cacheKey && waveformMemoryCache.has(cacheKey)) {
      return waveformMemoryCache.get(cacheKey);
    }
    if (cacheKey && window.LiveStudioRecorder && typeof window.LiveStudioRecorder.loadWaveformCache === "function") {
      try {
        const cached = await window.LiveStudioRecorder.loadWaveformCache(cacheKey);
        if (cached && cached.coarse && cached.medium && Array.isArray(cached.coarse.max)) {
          const pyr = {
            coarse: { min: Float32Array.from(cached.coarse.min), max: Float32Array.from(cached.coarse.max) },
            medium: { min: Float32Array.from(cached.medium.min), max: Float32Array.from(cached.medium.max) },
            fine: floatArray && floatArray.length ? extractPeaks(floatArray, 24000, scale) : { min: Float32Array.from(cached.medium.min), max: Float32Array.from(cached.medium.max) }
          };
          waveformMemoryCache.set(cacheKey, pyr);
          return pyr;
        }
      } catch (_) { }
    }
    const pyr = buildWaveformPyramid(floatArray, scale);
    if (cacheKey) {
      waveformMemoryCache.set(cacheKey, pyr);
      persistWaveformPyramid(cacheKey, pyr);
    }
    return pyr;
  }

  function setStatusNotice(text, isError) {
    const el = $("lsDawStatusText");
    if (!el) return;
    el.textContent = text || "";
    el.style.color = isError ? "var(--studio-danger, #dc4148)" : "var(--studio-text-secondary, #5c677a)";
  }

  function pushMarkersToStudioBridge() {
    if (!state || !window.LiveStudioBridge) return;
    window.LiveStudioBridge.setTimestamps(
      // Whole seconds (as the server stores them): a start rounded down and an end rounded up keep the
      // whole bhajan inside its timestamp.
      state.markers.map((m) => Object.assign({
        submission_id: m.submission_id || null,
        bhajan_title: m.bhajan_title,
        singer_name: m.singer_name || "Samiti Singer",
        deity: m.deity || "",
        start_seconds: Math.floor(Number(m.start_seconds) || 0)
      }, m.end_seconds != null ? { end_seconds: Math.ceil(Number(m.end_seconds)) } : {}, m.suggested ? { suggested: true } : {}))
    );
  }

  function pullMarkersFromStudioBridge() {
    if (!state || !window.LiveStudioBridge) return;
    const current = window.LiveStudioBridge.getTimestamps();
    Engine.setMarkers(state, current);
  }

  async function loadDualStemFiles(ch1File, ch2File, label) {
    if (!state || !Engine) return;
    if (!ch1File && !ch2File) return;

    setStatusNotice("Decoding multitrack audio for waveform editor...", false);
    try {
      const done = [0, 0];
      const count = (ch1File ? 1 : 0) + (ch2File ? 1 : 0);
      let shownPct = -1;
      const progress = (i) => (frac) => {
        done[i] = frac;
        const pct = Math.floor(((done[0] + done[1]) / count) * 100);
        if (pct >= shownPct + 5) {
          shownPct = pct;
          setStatusNotice(`Reading the session's stems... ${pct}%`, false);
        }
      };
      const [buf1, buf2] = await Promise.all([
        ch1File ? decodeStemFile(ch1File, progress(0)) : Promise.resolve(null),
        ch2File ? decodeStemFile(ch2File, progress(1)) : Promise.resolve(null)
      ]);

      const primary = buf1 || buf2;
      const dur = Math.max(buf1 ? buf1.duration : 0, buf2 ? buf2.duration : 0);
      const srcId = Engine.addSource(state, {
        name: label || (ch1File ? ch1File.name : ch2File.name),
        duration: dur,
        sampleRate: primary.sampleRate,
        hasTwoTracks: true
      });

      const ck1 = ch1File ? `${ch1File.name}_${ch1File.size}_${ch1File.lastModified || 0}_ch1` : `${srcId}_ch1`;
      const ck2 = ch2File ? `${ch2File.name}_${ch2File.size}_${ch2File.lastModified || 0}_ch2` : `${srcId}_ch2`;
      const [pyr1, pyr2] = await Promise.all([
        getOrBuildPyramid(stemData(buf1), ck1, stemScale(buf1)),
        getOrBuildPyramid(stemData(buf2), ck2, stemScale(buf2))
      ]);

      sourceBuffers[srcId] = {
        hasTwoTracks: true,
        ch1: buf1,
        ch2: buf2,
        stereo: null,
        duration: dur,
        sampleRate: primary.sampleRate,
        peaks1: pyr1.medium,
        peaks2: pyr2.medium,
        pyramid1: pyr1,
        pyramid2: pyr2,
        // where the stems came from: export workers read them from there themselves (no copy in memory)
        files: { ch1: buf1 ? ch1File : null, ch2: buf2 ? ch2File : null }
      };

      const clip = Engine.appendClip(state, {
        sourceId: srcId,
        label: label || "Recorded Session",
        duration: dur
      });
      syncClipSelection(clip.id);
      playheadSec = 0;
      updateAllDawUi();
      setStatusNotice(
        `Loaded 2-track session (${formatTimecode(dur)}). Drag to select dead air, S to split, Delete to ripple-cut.`,
        false
      );
      return srcId;
    } catch (err) {
      setStatusNotice("Could not decode WAV/audio stems: " + err.message, true);
      return null;
    }
  }

  async function loadSingleAudioFile(file, appendMode, targetTrackId) {
    if (!state || !Engine || !file) return;
    setStatusNotice(`Decoding "${file.name}"...`, false);
    try {
      const audioBuf = await decodeAudioFile(file);
      if (!appendMode && !targetTrackId) {
        state.clips = [];
        pruneUnusedSources();
      }
      const srcId = Engine.addSource(state, {
        name: file.name,
        duration: audioBuf.duration,
        sampleRate: audioBuf.sampleRate,
        hasTwoTracks: false
      });

      const leftData = audioBuf.getChannelData(0);
      const rightData = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : leftData;
      const ckBase = `${file.name}_${file.size}_${file.lastModified || 0}`;
      const [pyr1, pyr2] = await Promise.all([
        getOrBuildPyramid(leftData, `${ckBase}_L`),
        getOrBuildPyramid(rightData, `${ckBase}_R`)
      ]);

      sourceBuffers[srcId] = {
        hasTwoTracks: false,
        ch1: null,
        ch2: null,
        stereo: audioBuf,
        duration: audioBuf.duration,
        sampleRate: audioBuf.sampleRate,
        peaks1: pyr1.medium,
        peaks2: pyr2.medium,
        pyramid1: pyr1,
        pyramid2: pyr2,
        // a WAV can be read again by an export worker; other formats were decoded by the browser only
        files: /\.wav$/i.test(file.name || "") ? { stereo: file } : null
      };

      const clip = Engine.appendClip(state, {
        sourceId: srcId,
        trackId: targetTrackId || null,
        timelineOffsetSec: targetTrackId ? 0 : null,
        label: file.name.replace(/\.[^.]+$/, ""),
        duration: audioBuf.duration,
        crossfadePrevSec: appendMode && !targetTrackId ? 0.3 : 0
      });
      syncClipSelection(clip.id);
      if (targetTrackId) Engine.selectTrack(state, targetTrackId);
      updateAllDawUi();
      setStatusNotice(
        `${targetTrackId ? "Loaded onto track" : (appendMode ? "Joined" : "Loaded")} "${file.name}" (${formatTimecode(audioBuf.duration)}).`,
        false
      );
    } catch (err) {
      setStatusNotice("Failed to decode file: " + err.message, true);
    }
  }

  function mixEngineBlockers(sampleRate) {
    if (!MixEngine || !Mixer) return ["The mix engine is not loaded."];
    try {
      if (window.localStorage && window.localStorage.getItem("bpDawClassicEngine") === "1") return ["Classic engine forced."];
    } catch (_) { }
    return MixEngine.canRender(state, sourceBuffers, sampleRate);
  }

  function frozenForEngine() {
    const out = {};
    state.tracks.forEach((tr) => {
      if (tr.frozen && frozenTrackBuffers[tr.id] && frozenTrackBuffers[tr.id].audioBuf) out[tr.id] = frozenTrackBuffers[tr.id].audioBuf;
    });
    return out;
  }

  function projectTailSeconds() {
    if (Mixer) return Mixer.tailSeconds(state);
    return Dsp && typeof Dsp.computeRackTailSeconds === "function" ? Dsp.computeRackTailSeconds(state.tracks, state.masterTrack) : 1.5;
  }

  // Total frames the mix engine renders for the whole timeline (clips plus effect tails).
  function projectRenderFrames(layout, sampleRate) {
    return Math.ceil((layout.totalDuration + projectTailSeconds()) * sampleRate);
  }

  /**
   * VST3 slots are processed by the audio bridge ahead of the mix (LiveStreamVst3.renderExternalFx). The
   * result is kept until the project changes. For an export a slot that cannot be rendered stops the
   * export unless the user agrees to bypass it; a preview just says so.
   */
  // A long session's preview renders its VST3 slots for a window from where Play was pressed (the export
  // streams the whole session through them instead, see masterRendererFactory).
  const PREVIEW_VST3_WINDOW_SEC = 600;
  const PREVIEW_VST3_PREROLL_SEC = 10;
  let vst3PreviewWindow = null; // { start, end } frames, when the preview's VST3 audio covers only a window

  async function resolveVst3Prefix(sampleRate, frames, options) {
    const o = options || {};
    const frozen = frozenForEngine();
    vst3PreviewWindow = null;
    if (!Vst3 || Vst3.listExternalSlots(state, frozen).length === 0) return {};
    let startFrame = 0;
    let span = frames;
    if (!o.forExport && frames > PREVIEW_VST3_WINDOW_SEC * sampleRate) {
      const at = Math.round((Number(o.fromSec) || 0) * sampleRate);
      const cached = vst3PrefixCache.window;
      const fp = `${Vst3.projectFingerprint(state, frames)}:${sampleRate}`;
      // still inside the window rendered last time, with half a minute to go: keep it
      if (cached && vst3PrefixCache.key.startsWith(fp) && at >= cached.start && at < cached.end - 30 * sampleRate) {
        vst3PreviewWindow = cached;
        return vst3PrefixCache.prefix;
      }
      startFrame = Math.max(0, at - PREVIEW_VST3_PREROLL_SEC * sampleRate);
      span = Math.min(frames - startFrame, PREVIEW_VST3_WINDOW_SEC * sampleRate);
    }
    const key = `${Vst3.projectFingerprint(state, frames)}:${sampleRate}:${startFrame}:${span}`;
    if (vst3PrefixCache.key === key) {
      vst3PreviewWindow = vst3PrefixCache.window;
      return vst3PrefixCache.prefix;
    }
    const link = window.LiveStudioBridgeLink ? window.LiveStudioBridgeLink.storage() : null;
    const minutes = Math.max(1, Math.round(span / sampleRate / 60));
    setStatusNotice(span < frames
      ? `Rendering VST3 effects through the audio bridge for the next ${minutes} minute${minutes === 1 ? "" : "s"} of preview...`
      : "Rendering VST3 effects through the audio bridge...", false);
    vst3Rendering = true;
    let res;
    try {
      res = await Vst3.renderExternalFx({
        state,
        sources: sourceBuffers,
        sampleRate,
        startFrame,
        frames: span,
        frozen,
        client: link ? Vst3.createVst3Client(link) : null,
        onProgress: o.onProgress
      });
    } finally {
      vst3Rendering = false;
    }
    const windowInfo = startFrame > 0 || span < frames ? { start: startFrame, end: startFrame + span } : null;
    vst3PreviewWindow = windowInfo;
    if (!o.forExport && res.failed.length === 0) {
      setStatusNotice(windowInfo
        ? `VST3 effects ready for ${formatTimecode(windowInfo.start / sampleRate)} to ${formatTimecode(windowInfo.end / sampleRate)} (the preview renders a long session in ${PREVIEW_VST3_WINDOW_SEC / 60}-minute windows; the export streams all of it).`
        : "VST3 effects ready.", false);
    }
    if (res.failed.length > 0) {
      const list = res.failed.map((f) => `${f.name}: ${f.error}`).join("; ");
      if (o.forExport && !(await UiKit.confirmInPage(`These VST3 effects could not be rendered and would be left out of the file:\n\n${list}\n\nExport without them?`, {
        title: "Export without these effects?",
        okLabel: "Export without them"
      }))) {
        throw new Error("Export cancelled: VST3 effects were not available.");
      }
      setStatusNotice(`VST3 bypassed (${list})`, true);
      return res.prefix;
    }
    vst3PrefixCache = { key, prefix: res.prefix, window: windowInfo };
    return res.prefix;
  }

  /**
   * Preview through the mix engine: the mix is rendered a fraction of a second ahead in small chunks and
   * queued back to back on the audio clock. Returns false when the engine cannot take this project.
   */
  function startEnginePreview(layout, prefix) {
    const ctx = previewCtx;
    const sr = ctx.sampleRate;
    if (mixEngineBlockers(sr).length > 0) return false;
    let renderer;
    try {
      renderer = MixEngine.createMixRenderer({ state: () => state, sources: sourceBuffers, sampleRate: sr, frozen: frozenForEngine(), prefix: prefix || {} });
      renderer.seek(Math.round(playheadSec * sr));
    } catch (err) {
      console.warn("[DAW] Mix engine preview unavailable, using the Web Audio graph:", err);
      return false;
    }
    const CHUNK = 4096;
    const HORIZON_SEC = 0.3;
    const timelineEnd = Math.ceil(layout.totalDuration * sr);
    // a long session's VST3 audio covers a window: the preview stops at its end (Play renders the next one)
    const windowEnd = vst3PreviewWindow && vst3PreviewWindow.end < timelineEnd ? vst3PreviewWindow.end : 0;
    const endFrame = windowEnd || timelineEnd;
    const out = ctx.createGain();
    if (referenceTrack && referenceTrack.active) out.gain.value = 0; // A/B: the stream copy is playing instead
    out.connect(ctx.destination);
    const masterAnalyser = ctx.createAnalyser();
    masterAnalyser.fftSize = 256;
    out.connect(masterAnalyser);
    const session = { renderer, out, timer: 0, nextTime: ctx.currentTime + 0.06, meters: {}, stopped: false, underruns: 0 };
    playStartTimelineSec = playheadSec;
    playStartCtxTime = session.nextTime;
    const pump = () => {
      if (session.stopped) return;
      if (session.nextTime < ctx.currentTime + 0.005) {
        // Fell behind (a busy page): resume slightly ahead and keep the playhead honest.
        const late = ctx.currentTime + 0.03 - session.nextTime;
        session.nextTime += late;
        playStartCtxTime += late;
        session.underruns += 1;
      }
      while (session.nextTime < ctx.currentTime + HORIZON_SEC && renderer.position < endFrame) {
        const buf = ctx.createBuffer(2, CHUNK, sr);
        renderer.renderInto(buf.getChannelData(0), buf.getChannelData(1), 0, CHUNK);
        const node = ctx.createBufferSource();
        node.buffer = buf;
        node.connect(out);
        node.start(session.nextTime);
        node.onended = () => {
          const at = activePreviewNodes.indexOf(node);
          if (at >= 0) activePreviewNodes.splice(at, 1);
        };
        activePreviewNodes.push(node);
        session.nextTime += CHUNK / sr;
      }
      if (windowEnd && renderer.position >= windowEnd && !session.windowStop) {
        session.windowStop = window.setTimeout(() => {
          if (enginePreview !== session) return;
          stopPreviewPlayback(true);
          playheadSec = windowEnd / sr;
          drawCanvas();
          setStatusNotice(`The VST3 preview covers ${PREVIEW_VST3_WINDOW_SEC / 60} minutes at a time: press Play to go on from ${formatTimecode(playheadSec)}.`, false);
        }, Math.max(0, (session.nextTime - ctx.currentTime) * 1000));
      }
      const peaks = renderer.readMeters();
      Object.keys(peaks).forEach((id) => {
        const pk = Math.max(peaks[id][0], peaks[id][1]);
        if (pk > (session.meters[id] || 0)) session.meters[id] = pk;
      });
    };
    try {
      pump();
    } catch (err) {
      console.warn("[DAW] Mix engine preview failed, using the Web Audio graph:", err);
      try { out.disconnect(); } catch (_) { }
      return false;
    }
    session.timer = window.setInterval(() => {
      try {
        pump();
      } catch (err) {
        console.error("[DAW] Mix engine preview stopped:", err);
        stopPreviewPlayback(true);
        setStatusNotice("Preview stopped: " + err.message, true);
      }
    }, 25);
    enginePreview = session;
    activePreviewGraph = { ctx, engine: session, trackBuses: new Map(), masterChain: null, masterAnalyser };
    return true;
  }

  // Edits made while the engine preview plays (faders, effect knobs, routing, clips) are picked up here.
  function refreshEnginePreview() {
    if (!enginePreview) return;
    try {
      enginePreview.renderer.refresh();
    } catch (err) {
      stopPreviewPlayback(true);
      setStatusNotice("Preview stopped: " + err.message, true);
    }
  }

  function getTrackGainValue(track, anySolo) {
    if (!track) return 1;
    if (track.mute || (anySolo && !track.solo)) return 0;
    return Math.max(0, Number(track.gain ?? 100) / 100);
  }

  function syncLivePreviewTracks() {
    if (!activePreviewGraph || !state) return;
    if (activePreviewGraph.engine) { refreshEnginePreview(); return; }
    const anySolo = state.tracks.some((t) => Boolean(t.solo));
    if (activePreviewGraph.masterInTrim && state.masterTrack) {
      const mTrim = Math.pow(10, (Number(state.masterTrack.inputTrimDb) || 0) / 20);
      activePreviewGraph.masterInTrim.gain.setTargetAtTime(mTrim, activePreviewGraph.ctx.currentTime, 0.015);
    }
    state.tracks.forEach((tr) => {
      const bus = activePreviewGraph.trackBuses.get(tr.id);
      if (!bus) return;
      const g = getTrackGainValue(tr, anySolo);
      const pan = Math.max(-1, Math.min(1, Number(tr.pan || 0) / 100));
      if (bus.inNode && bus.inNode.gain) {
        bus.inNode.gain.setTargetAtTime(tr.polarity ? -1 : 1, activePreviewGraph.ctx.currentTime, 0.015);
      }
      bus.gainNode.gain.setTargetAtTime(g, activePreviewGraph.ctx.currentTime, 0.015);
      if (bus.pannerNode && bus.pannerNode.pan) {
        bus.pannerNode.pan.setTargetAtTime(pan, activePreviewGraph.ctx.currentTime, 0.015);
      }
    });
  }

  function syncDawMonitorParams() {
    if (!dawMonitorCtx || !state || dawMonitorTrackChains.size === 0) return;
    const anySolo = state.tracks.some((t) => Boolean(t.solo));
    const now = dawMonitorCtx.currentTime;
    state.tracks.forEach((tr) => {
      const m = dawMonitorTrackChains.get(tr.id);
      if (!m) return;
      if (m.inGain && m.inGain.gain) m.inGain.gain.setTargetAtTime(tr.polarity ? -1 : 1, now, 0.015);
      if (m.gainNode && m.gainNode.gain) m.gainNode.gain.setTargetAtTime(getTrackGainValue(tr, anySolo), now, 0.015);
      if (m.pannerNode && m.pannerNode.pan) {
        m.pannerNode.pan.setTargetAtTime(Math.max(-1, Math.min(1, Number(tr.pan || 0) / 100)), now, 0.015);
      }
    });
  }

  function teardownDawMonitors() {
    dawMonitorTrackChains.forEach((m) => {
      try {
        if (m.procNode) {
          m.procNode.onaudioprocess = null;
          m.procNode.disconnect();
        }
        if (m.inGain) m.inGain.disconnect();
        if (m.gainNode) m.gainNode.disconnect();
        if (m.pannerNode) m.pannerNode.disconnect();
      } catch (_) { }
    });
    dawMonitorTrackChains.clear();
  }

  function rebuildDawMonitors() {
    if (!state) return;
    const monitored = state.tracks.filter(
      (tr) => tr.role !== "master" && tr.inputMonitor && tr.inputSource && tr.inputSource !== "none"
    );
    if (monitored.length === 0) {
      teardownDawMonitors();
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!dawMonitorCtx || dawMonitorCtx.state === "closed") {
      dawMonitorCtx = new Ctx({ sampleRate: 48000, latencyHint: "interactive" });
      // Console Dynamics on a track needs the strip worklet in this context too; rebuild once loaded.
      if (anyRackUsesStripDsp()) {
        ensureStripDspWorklet(dawMonitorCtx).then((ok) => {
          if (ok && dawMonitorCtx) rebuildDawMonitors();
        });
      }
    }
    if (dawMonitorCtx.state === "suspended") {
      dawMonitorCtx.resume().catch(() => { });
    }
    teardownDawMonitors();
    const anySolo = state.tracks.some((t) => Boolean(t.solo));
    monitored.forEach((tr) => {
      const cap = 16384;
      const ringL = new Float32Array(cap);
      const ringR = new Float32Array(cap);
      const monObj = {
        trackId: tr.id,
        routeSpec: tr.inputSource,
        ringL,
        ringR,
        cap,
        writePos: 0,
        readPos: 0,
        buffered: 0,
        procNode: null,
        inGain: dawMonitorCtx.createGain(),
        gainNode: dawMonitorCtx.createGain(),
        pannerNode: typeof dawMonitorCtx.createStereoPanner === "function" ? dawMonitorCtx.createStereoPanner() : null
      };
      monObj.inGain.gain.value = tr.polarity ? -1 : 1;
      monObj.gainNode.gain.value = getTrackGainValue(tr, anySolo);
      if (monObj.pannerNode) monObj.pannerNode.pan.value = Math.max(-1, Math.min(1, Number(tr.pan || 0) / 100));

      const proc = dawMonitorCtx.createScriptProcessor(512, 0, 2);
      proc.onaudioprocess = (ev) => {
        const outL = ev.outputBuffer.getChannelData(0);
        const outR = ev.outputBuffer.getChannelData(1);
        const n = outL.length;
        for (let i = 0; i < n; i++) {
          if (monObj.buffered > 0) {
            outL[i] = monObj.ringL[monObj.readPos];
            outR[i] = monObj.ringR[monObj.readPos];
            monObj.readPos = (monObj.readPos + 1) % monObj.cap;
            monObj.buffered -= 1;
          } else {
            outL[i] = 0;
            outR[i] = 0;
          }
        }
      };
      monObj.procNode = proc;
      let cursor = proc.connect(monObj.inGain).connect(monObj.gainNode);
      if (monObj.pannerNode) cursor = cursor.connect(monObj.pannerNode);
      if (Dsp && typeof Dsp.buildModularFxChain === "function") {
        const fx = Dsp.buildModularFxChain(dawMonitorCtx, tr.fxRack || []);
        cursor.connect(fx.input);
        fx.output.connect(dawMonitorCtx.destination);
      } else {
        cursor.connect(dawMonitorCtx.destination);
      }
      dawMonitorTrackChains.set(tr.id, monObj);
    });
  }

  function ensureFallbackMicFeed(enable) {
    if (!enable) {
      if (dawFallbackNode) {
        try {
          dawFallbackNode.onaudioprocess = null;
          dawFallbackNode.disconnect();
        } catch (_) { }
        dawFallbackNode = null;
      }
      if (dawFallbackStream) {
        dawFallbackStream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) { }
        });
        dawFallbackStream = null;
      }
      return Promise.resolve(false);
    }
    if (dawFallbackStream) return Promise.resolve(true);
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      return Promise.resolve(false);
    }
    return navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 2 },
        sampleRate: { ideal: 48000 },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    }).then((stream) => {
      dawFallbackStream = stream;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!dawFallbackCtx || dawFallbackCtx.state === "closed") {
        dawFallbackCtx = new Ctx({ sampleRate: 48000 });
      }
      const src = dawFallbackCtx.createMediaStreamSource(stream);
      const proc = dawFallbackCtx.createScriptProcessor(2048, 2, 2);
      const muteOut = dawFallbackCtx.createGain();
      muteOut.gain.value = 0;
      proc.onaudioprocess = (ev) => {
        const ch0 = new Float32Array(ev.inputBuffer.getChannelData(0));
        const ch1 = ev.inputBuffer.numberOfChannels > 1
          ? new Float32Array(ev.inputBuffer.getChannelData(1))
          : new Float32Array(ch0);
        onDawRawMultiChannelPacket({
          channels: [ch0, ch1],
          frames: ch0.length,
          sampleRate: dawFallbackCtx.sampleRate || 48000
        });
      };
      src.connect(proc).connect(muteOut).connect(dawFallbackCtx.destination);
      dawFallbackNode = proc;
      return true;
    }).catch(() => false);
  }

  function onDawRawMultiChannelPacket(pkt) {
    if (!pkt || !Array.isArray(pkt.channels) || pkt.channels.length === 0 || !state) return;
    const chList = pkt.channels;
    const nf = pkt.frames || chList[0].length;
    if (nf <= 0) return;

    state.tracks.forEach((tr) => {
      if (tr.role === "master") return;
      const rt = resolveTrackPinRoute(tr.inputSource);
      if (rt.mode === "none") return;
      let pk = 0;
      rt.pins.forEach((p) => {
        const arr = chList[p];
        if (!arr) return;
        for (let i = 0; i < nf; i++) {
          const a = arr[i] < 0 ? -arr[i] : arr[i];
          if (a > pk) pk = a;
        }
      });
      dawTrackMetersDb[tr.id] = pk > 1e-5 ? 20 * Math.log10(pk) : -96;

      const mon = dawMonitorTrackChains.get(tr.id);
      if (mon) {
        const aL = chList[rt.pins[0]] || null;
        const aR = rt.mode === "stereo" ? (chList[rt.pins[1]] || aL) : aL;
        if (aL) {
          for (let i = 0; i < nf; i++) {
            mon.ringL[mon.writePos] = aL[i];
            mon.ringR[mon.writePos] = aR ? aR[i] : aL[i];
            mon.writePos = (mon.writePos + 1) % mon.cap;
            if (mon.buffered < mon.cap) mon.buffered += 1;
            else mon.readPos = (mon.readPos + 1) % mon.cap;
          }
        }
      }
    });

    if (isRecording && recSession) {
      recSession.sampleRate = pkt.sampleRate || recSession.sampleRate || 48000;
      recSession.tracks.forEach((rec) => {
        const rt = rec.route;
        const srcL = chList[rt.pins[0]];
        if (!srcL) return;
        const copyL = new Float32Array(nf);
        copyL.set(srcL.subarray(0, nf));
        rec.chunksL.push(copyL);
        let copyR = null;
        if (rt.mode === "stereo" && chList[rt.pins[1]]) {
          copyR = new Float32Array(nf);
          copyR.set(chList[rt.pins[1]].subarray(0, nf));
          rec.chunksR.push(copyR);
        }
        rec.totalFrames += nf;
        let blkPk = 0;
        for (let i = 0; i < nf; i++) {
          const v = copyL[i] < 0 ? -copyL[i] : copyL[i];
          if (v > blkPk) blkPk = v;
        }
        rec.peakAcc = Math.max(rec.peakAcc || 0, blkPk);
        rec.peakFrames = (rec.peakFrames || 0) + nf;
        if (rec.peakFrames >= 1024) {
          rec.livePeaks.push(Math.min(1, rec.peakAcc));
          rec.peakAcc = 0;
          rec.peakFrames = 0;
        }
      });
    }
  }

  function startDawTrackMeterRaf() {
    if (dawMeterRaf) return;
    const step = () => {
      const needRun = isPlaying || isRecording || dawRawFeedActive || dawMonitorTrackChains.size > 0;
      const mL = $("lsDawTransportMeterL");
      const mR = $("lsDawTransportMeterR");
      const mDb = $("lsDawTransportPeakDb");
      if (!needRun || !state) {
        dawMeterRaf = 0;
        document.querySelectorAll("[data-daw-meter-id]").forEach((el) => {
          el.style.height = "0%";
        });
        if (mL) mL.style.width = "0%";
        if (mR) mR.style.width = "0%";
        if (mDb) mDb.textContent = "-∞ dB";
        return;
      }
      state.tracks.forEach((tr) => {
        const fillEl = document.querySelector(`[data-daw-meter-id="${tr.id}"]`);
        if (!fillEl) return;
        let db = -96;
        const bus = activePreviewGraph && activePreviewGraph.trackBuses
          ? activePreviewGraph.trackBuses.get(tr.id)
          : null;
        const engineMeters = isPlaying && activePreviewGraph && activePreviewGraph.engine ? activePreviewGraph.engine.meters : null;
        if (engineMeters) {
          const pk = engineMeters[tr.id] || 0;
          if (pk > 1e-5) db = 20 * Math.log10(pk);
          engineMeters[tr.id] = pk * 0.8;
        }
        if (isPlaying && bus && bus.analyserNode && typeof bus.analyserNode.getFloatTimeDomainData === "function") {
          bus.analyserNode.getFloatTimeDomainData(dawAnalyserScratch);
          let pk = 0;
          for (let i = 0; i < dawAnalyserScratch.length; i++) {
            const a = dawAnalyserScratch[i] < 0 ? -dawAnalyserScratch[i] : dawAnalyserScratch[i];
            if (a > pk) pk = a;
          }
          if (pk > 1e-5) db = 20 * Math.log10(pk);
        }
        if ((tr.recordArmed || tr.inputMonitor || isRecording) && dawTrackMetersDb[tr.id] != null) {
          db = Math.max(db, dawTrackMetersDb[tr.id]);
        }
        const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
        fillEl.style.height = `${pct.toFixed(1)}%`;
        if (dawTrackMetersDb[tr.id] != null) {
          dawTrackMetersDb[tr.id] = Math.max(-96, dawTrackMetersDb[tr.id] - 2.2);
        }
      });

      let masterDb = -96;
      const mAn = activePreviewGraph && activePreviewGraph.masterAnalyser;
      if (isPlaying && mAn && typeof mAn.getFloatTimeDomainData === "function") {
        mAn.getFloatTimeDomainData(dawAnalyserScratch);
        let pk = 0;
        for (let i = 0; i < dawAnalyserScratch.length; i++) {
          const a = dawAnalyserScratch[i] < 0 ? -dawAnalyserScratch[i] : dawAnalyserScratch[i];
          if (a > pk) pk = a;
        }
        if (pk > 1e-5) masterDb = 20 * Math.log10(pk);
      } else {
        Object.keys(dawTrackMetersDb).forEach((tid) => {
          if (dawTrackMetersDb[tid] > masterDb) masterDb = dawTrackMetersDb[tid];
        });
      }
      const mPct = Math.max(0, Math.min(100, ((masterDb + 60) / 60) * 100));
      if (mL) mL.style.width = `${mPct.toFixed(1)}%`;
      if (mR) mR.style.width = `${Math.max(0, mPct * 0.98).toFixed(1)}%`;
      if (mDb) mDb.textContent = masterDb <= -59.5 ? "-∞ dB" : `${masterDb.toFixed(1)} dB`;

      dawMeterRaf = window.requestAnimationFrame(step);
    };
    dawMeterRaf = window.requestAnimationFrame(step);
  }

  function syncDawHardwareFeedState() {
    if (!state) return;
    const needFeed = isRecording || state.tracks.some(
      (tr) => tr.role !== "master" && (tr.recordArmed || tr.inputMonitor) && tr.inputSource && tr.inputSource !== "none"
    );
    const bridgeStandby = Boolean(
      window.LiveStudioBridge &&
      typeof window.LiveStudioBridge.isBridgeStandby === "function" &&
      window.LiveStudioBridge.isBridgeStandby()
    );

    if (needFeed && !dawRawFeedActive) {
      dawRawFeedActive = true;
      if (!bridgeStandby && window.LiveStudioBridge && typeof window.LiveStudioBridge.subscribeRawMultiChannel === "function") {
        window.LiveStudioBridge.subscribeRawMultiChannel(onDawRawMultiChannelPacket);
      } else {
        ensureFallbackMicFeed(true);
      }
    } else if (!needFeed && dawRawFeedActive) {
      dawRawFeedActive = false;
      if (window.LiveStudioBridge && typeof window.LiveStudioBridge.unsubscribeRawMultiChannel === "function") {
        window.LiveStudioBridge.unsubscribeRawMultiChannel(onDawRawMultiChannelPacket);
      }
      ensureFallbackMicFeed(false);
    }

    rebuildDawMonitors();
    if (needFeed) startDawTrackMeterRaf();
  }

  function concatFloat32Chunks(...args) {
    return DawMedia.concatFloat32Chunks(...args);
  }

  async function startDawMultitrackRecording() {
    if (!state || !Engine || isRecording) return;
    let armed = state.tracks.filter(
      (tr) => tr.role !== "master" && tr.recordArmed && tr.inputSource && tr.inputSource !== "none"
    );
    if (armed.length === 0) {
      const sel = Engine.getTrackById(state, state.selectedTrackId);
      if (sel && sel.role !== "master" && sel.inputSource && sel.inputSource !== "none") {
        Engine.updateTrackProps(state, sel.id, { recordArmed: true });
        armed = [sel];
        renderTrackHeaders();
      } else {
        setStatusNotice("Assign a hardware Input channel and arm a track ('R') before recording.", true);
        return;
      }
    }

    const isStandby = Boolean(
      window.LiveStudioBridge &&
      typeof window.LiveStudioBridge.isBridgeStandby === "function" &&
      window.LiveStudioBridge.isBridgeStandby()
    );
    if (isStandby) {
      const okMic = await ensureFallbackMicFeed(true);
      if (!okMic) {
        setStatusNotice("Audio Bridge is in Standby and no browser microphone is authorized. Connect an interface or grant mic permission.", true);
        return;
      }
    }

    const recStartSec = playheadSec;
    const trackMap = new Map();
    armed.forEach((tr) => {
      trackMap.set(tr.id, {
        track: tr,
        route: resolveTrackPinRoute(tr.inputSource),
        chunksL: [],
        chunksR: [],
        totalFrames: 0,
        livePeaks: [],
        peakAcc: 0,
        peakFrames: 0
      });
    });

    recSession = {
      startTimelineSec: recStartSec,
      startedPerfMs: typeof performance !== "undefined" ? performance.now() : Date.now(),
      sampleRate: 48000,
      tracks: trackMap,
      rafId: 0
    };
    isRecording = true;
    const recBtn = $("lsDawRecordBtn");
    if (recBtn) recBtn.classList.add("is-recording");

    syncDawHardwareFeedState();

    if (state.clips.length > 0) {
      await startPreviewPlayback();
    }

    const tickRec = () => {
      if (!isRecording || !recSession) return;
      const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const elapsed = Math.max(0, (nowMs - recSession.startedPerfMs) / 1000);
      playheadSec = recSession.startTimelineSec + elapsed;
      const layout = Engine.computeTimelineLayout(state.clips);
      updateTransportReadout(Math.max(layout.totalDuration || 0, playheadSec));
      drawCanvas();
      recSession.rafId = window.requestAnimationFrame(tickRec);
    };
    recSession.rafId = window.requestAnimationFrame(tickRec);
    setStatusNotice(`Recording ${armed.length} armed track(s) at ${formatTimecode(recStartSec)}... Click Rec or Stop to finish.`, false);
  }

  async function stopDawMultitrackRecording() {
    if (!isRecording || !recSession) return;
    isRecording = false;
    window.cancelAnimationFrame(recSession.rafId);
    const session = recSession;
    recSession = null;
    const recBtn = $("lsDawRecordBtn");
    if (recBtn) recBtn.classList.remove("is-recording");
    if (isPlaying) stopPreviewPlayback();
    syncDawHardwareFeedState();

    const sr = session.sampleRate || 48000;
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const tmpCtx = OfflineCtx ? new OfflineCtx(1, 1, sr) : null;
    let addedClips = 0;

    for (const [, rec] of session.tracks.entries()) {
      if (!rec.totalFrames) continue;
      const tr = rec.track;
      const isStereo = rec.route.mode === "stereo" && rec.chunksR.length > 0;
      const left = concatFloat32Chunks(rec.chunksL, rec.totalFrames);
      const right = isStereo ? concatFloat32Chunks(rec.chunksR, rec.totalFrames) : null;
      const durSec = rec.totalFrames / sr;
      const clipLabel = `${tr.name.replace(/\s+/g, " ")} Take`;

      if (window.LiveStreamWavUtils && typeof window.LiveStreamWavUtils.encodeStereoWavBuffer === "function") {
        try {
          const wavBytes = window.LiveStreamWavUtils.encodeStereoWavBuffer({
            left,
            right,
            sampleRate: sr,
            bitDepth: 24,
            dither: false
          });
          if (window.LiveStudioRecorder && typeof window.LiveStudioRecorder.saveArtifactFile === "function") {
            const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
            const fname = `${tr.id}-${stamp}.wav`;
            await window.LiveStudioRecorder.saveArtifactFile(fname, new Blob([wavBytes], { type: "audio/wav" }));
          }
        } catch (_) { }
      }

      if (tmpCtx) {
        const audioBuf = tmpCtx.createBuffer(isStereo ? 2 : 1, rec.totalFrames, sr);
        audioBuf.getChannelData(0).set(left);
        if (isStereo && right) audioBuf.getChannelData(1).set(right);
        const [pyr1, pyr2] = await Promise.all([
          getOrBuildPyramid(left, `${tr.id}_${Date.now()}_L`),
          getOrBuildPyramid(right || left, `${tr.id}_${Date.now()}_R`)
        ]);
        const srcId = Engine.addSource(state, {
          name: clipLabel,
          duration: durSec,
          sampleRate: sr,
          hasTwoTracks: false
        });
        sourceBuffers[srcId] = {
          hasTwoTracks: false,
          ch1: null,
          ch2: null,
          stereo: audioBuf,
          duration: durSec,
          sampleRate: sr,
          peaks1: pyr1.medium,
          peaks2: pyr2.medium,
          pyramid1: pyr1,
          pyramid2: pyr2
        };
        const clip = Engine.appendClip(state, {
          sourceId: srcId,
          trackId: tr.id,
          timelineOffsetSec: session.startTimelineSec,
          label: clipLabel,
          duration: durSec,
          crossfadePrevSec: 0
        });
        syncClipSelection(clip.id);
        addedClips += 1;
      }
    }

    updateAllDawUi();
    setStatusNotice(
      addedClips > 0
        ? `Recorded ${addedClips} track clip(s) onto the DAW timeline.`
        : "Recording stopped (no audio frames received — check active input or Bridge connection).",
      addedClips === 0
    );
  }

  // A preview context left running after playback keeps the audio device and its thread busy: it is suspended
  // after 20 s without playback (audit P7.9). Play resumes it.
  let previewIdleTimer = 0;
  let previewSuspending = null;
  function schedulePreviewIdleSuspend() {
    window.clearTimeout(previewIdleTimer);
    previewIdleTimer = window.setTimeout(() => {
      previewIdleTimer = 0;
      if (!previewCtx || isPlaying || previewCtx.state !== "running") return;
      previewSuspending = previewCtx.suspend().catch(() => { }).then(() => {
        previewSuspending = null;
      });
    }, 20000);
  }

  function stopPreviewPlayback(resetShuttle = true) {
    isPlaying = false;
    schedulePreviewIdleSuspend();
    window.cancelAnimationFrame(previewRaf);
    stopShuttleReverse();
    if (resetShuttle) shuttleSpeed = 1.0;
    activePreviewNodes.forEach((n) => {
      try {
        n.stop();
        n.disconnect();
      } catch (_) { }
    });
    activePreviewNodes = [];
    activePreviewGraph = null;
    if (referenceTrack && referenceTrack.audioEl) referenceTrack.audioEl.pause();
    if (enginePreview) {
      enginePreview.stopped = true;
      window.clearInterval(enginePreview.timer);
      try { enginePreview.out.disconnect(); } catch (_) { }
      enginePreview = null;
    }
    const playBtn = $("lsDawPlayBtn");
    if (playBtn) {
      const lbl = playBtn.querySelector(".ls-play-label");
      if (lbl) lbl.textContent = "Play";
      else playBtn.textContent = "Play";
      playBtn.classList.remove("is-toggled");
    }
    syncShuttleBadge();
    drawCanvas();
  }

  /**
   * Pre-render a single track offline (its clips + clipGain automation + full JS FX rack including gate & Linear-Phase FIR).
   */
  async function renderSingleTrackBufferOffline(track, totalDuration, sampleRate = 48000) {
    const dur = Math.max(0.25, Number(totalDuration) || 0.25);
    const totalFrames = Math.ceil(dur * sampleRate);
    if (mixEngineBlockers(sampleRate).length === 0) {
      const stem = await MixEngine.renderTrackStem({ state, sources: sourceBuffers, sampleRate, trackId: track.id, frames: totalFrames });
      const stemBuf = getDecodeContext().createBuffer(2, totalFrames, sampleRate);
      stemBuf.getChannelData(0).set(stem.left);
      stemBuf.getChannelData(1).set(stem.right);
      return { audioBuf: stemBuf, left: stem.left, right: stem.right };
    }
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const offline = new OfflineCtx(2, totalFrames, sampleRate);
    const trackIn = offline.createGain();
    trackIn.gain.value = track && track.polarity ? -1 : 1;
    trackIn.connect(offline.destination);

    const layout = Engine.computeTimelineLayout(state.clips);
    const clipAutoPts = (track.automation && track.automation.clipGain) || [];
    for (let i = 0; i < layout.items.length; i += 1) {
      const it = layout.items[i];
      const c = it.clip;
      const srcBufObj = sourceBuffers[c.sourceId];
      if (!srcBufObj) continue;

      let buf = null;
      if (c.trackId) {
        if (c.trackId !== track.id) continue;
        buf = srcBufObj.stereo || srcBufObj.ch1 || srcBufObj.ch2;
      } else if (srcBufObj.hasTwoTracks) {
        if (track.role === "ch1") buf = srcBufObj.ch1;
        else if (track.role === "ch2") buf = srcBufObj.ch2;
      } else if (track.role === "ch1" || state.tracks[0]?.id === track.id) {
        buf = srcBufObj.stereo;
      }
      if (!buf) continue;

      const s = offline.createBufferSource();
      s.buffer = webAudioBuffer(buf);
      const clipGainLin = Math.pow(10, (Number(c.gainDb) || 0) / 20);
      const envGain = offline.createGain();
      const prevIt = i > 0 && !c.trackId ? layout.items[i - 1] : null;
      const nextIt = i + 1 < layout.items.length && !c.trackId ? layout.items[i + 1] : null;
      const fi = Math.max(Number(c.fadeInSec) || 0, it.effectiveCrossfade || 0);
      const fo = Math.max(Number(c.fadeOutSec) || 0, nextIt && nextIt.effectiveCrossfade ? nextIt.effectiveCrossfade : 0);
      void prevIt;

      if (fi > 0.01) {
        envGain.gain.setValueAtTime(0.0001, it.timelineStart);
        envGain.gain.linearRampToValueAtTime(clipGainLin, it.timelineStart + fi);
      } else {
        envGain.gain.setValueAtTime(clipGainLin, it.timelineStart);
      }
      if (fo > 0.01) {
        const foStart = Math.max(it.timelineStart + fi, it.timelineEnd - fo);
        envGain.gain.setValueAtTime(clipGainLin, foStart);
        envGain.gain.linearRampToValueAtTime(0.0001, it.timelineEnd);
      }

      if (clipAutoPts.length > 0 && typeof Engine.evaluateAutomation === "function") {
        const autoGainNode = offline.createGain();
        const cnt = 128;
        const curve = new Float32Array(cnt);
        for (let k = 0; k < cnt; k += 1) {
          const t = it.timelineStart + (k / (cnt - 1)) * it.duration;
          curve[k] = Math.pow(10, Engine.evaluateAutomation(clipAutoPts, t, 0) / 20);
        }
        try {
          autoGainNode.gain.setValueCurveAtTime(curve, it.timelineStart, Math.max(0.05, it.duration));
        } catch (_) {
          autoGainNode.gain.setValueAtTime(curve[0], it.timelineStart);
        }
        s.connect(envGain).connect(autoGainNode).connect(trackIn);
      } else {
        s.connect(envGain).connect(trackIn);
      }
      s.start(it.timelineStart, c.sourceStart, it.duration);
    }

    const dryBuf = await offline.startRendering();
    const rawL = new Float32Array(dryBuf.getChannelData(0));
    const rawR = dryBuf.numberOfChannels > 1 ? new Float32Array(dryBuf.getChannelData(1)) : new Float32Array(rawL);

    let outL = rawL;
    let outR = rawR;
    if (Dsp && typeof Dsp.processFxRackOffline === "function" && Array.isArray(track.fxRack) && track.fxRack.length > 0) {
      const fxRes = Dsp.processFxRackOffline(rawL, rawR, track.fxRack, sampleRate);
      outL = fxRes.left;
      outR = fxRes.right || fxRes.left;
    }

    const fxMixPts = (track.automation && track.automation.fxWetDry) || [];
    if (fxMixPts.length > 0 && typeof Engine.evaluateAutomation === "function") {
      for (let i = 0; i < outL.length; i += 1) {
        const wet = Math.max(0, Math.min(1, Engine.evaluateAutomation(fxMixPts, i / sampleRate, 100) / 100));
        outL[i] = rawL[i] * (1 - wet) + outL[i] * wet;
        outR[i] = rawR[i] * (1 - wet) + outR[i] * wet;
      }
    }

    const ctx = getDecodeContext();
    const finalBuf = ctx.createBuffer(2, outL.length, sampleRate);
    finalBuf.getChannelData(0).set(outL);
    finalBuf.getChannelData(1).set(outR);
    return { audioBuf: finalBuf, left: outL, right: outR };
  }

  async function freezeOrUnfreezeTrack(track) {
    if (!track || !state || !Engine) return;
    if (track.frozen) {
      delete frozenTrackBuffers[track.id];
      Engine.updateTrackProps(state, track.id, { frozen: false });
      updateAllDawUi();
      if (isPlaying) startPreviewPlayback();
      setStatusNotice(`Unfroze "${track.name}" — live FX rack re-enabled.`, false);
      return;
    }
    const layout = Engine.computeTimelineLayout(state.clips);
    if (layout.totalDuration <= 0.1) {
      setStatusNotice("Load audio before freezing a track.", true);
      return;
    }
    setStatusNotice(`Freezing "${track.name}" offline...`, false);
    try {
      const res = await renderSingleTrackBufferOffline(track, layout.totalDuration + 1.5, 48000);
      frozenTrackBuffers[track.id] = { audioBuf: res.audioBuf, pyramid: buildWaveformPyramid(res.left) };
      Engine.updateTrackProps(state, track.id, { frozen: true });
      updateAllDawUi();
      if (isPlaying) startPreviewPlayback();
      setStatusNotice(`Froze "${track.name}" (${(track.fxRack || []).length} FX rendered to RAM stem).`, false);
    } catch (err) {
      setStatusNotice("Freeze failed: " + err.message, true);
    }
  }

  async function bounceTrackToNewStem(track) {
    if (!track || !state || !Engine) return;
    const layout = Engine.computeTimelineLayout(state.clips);
    if (layout.totalDuration <= 0.1) {
      setStatusNotice("Load audio before bouncing a track.", true);
      return;
    }
    setStatusNotice(`Bouncing "${track.name}" to new stem track...`, false);
    try {
      const res = await renderSingleTrackBufferOffline(track, layout.totalDuration + 1.5, 48000);
      const srcId = Engine.addSource(state, {
        name: `${track.name} (Bounce)`,
        duration: res.audioBuf.duration,
        sampleRate: 48000,
        hasTwoTracks: false
      });
      const pyrL = buildWaveformPyramid(res.left);
      const pyrR = buildWaveformPyramid(res.right);
      sourceBuffers[srcId] = {
        hasTwoTracks: false,
        ch1: null,
        ch2: null,
        stereo: res.audioBuf,
        duration: res.audioBuf.duration,
        sampleRate: 48000,
        peaks1: pyrL.medium,
        peaks2: pyrR.medium,
        pyramid1: pyrL,
        pyramid2: pyrR
      };
      const newTrack = Engine.addTrack(state, { name: `${track.name} Bounce` });
      const clip = Engine.appendClip(state, {
        sourceId: srcId,
        trackId: newTrack.id,
        timelineOffsetSec: 0,
        label: `${track.name} Stem`,
        duration: res.audioBuf.duration
      });
      syncClipSelection(clip.id);
      updateAllDawUi();
      setStatusNotice(`Bounced "${track.name}" onto "${newTrack.name}".`, false);
    } catch (err) {
      setStatusNotice("Bounce failed: " + err.message, true);
    }
  }

  /**
   * Build the complete multi-track Web Audio routing graph with per-track Gain, Pan,
   * custom modular FX chains, insert latency compensation, optional Live Studio FX bus, and Master Bus FX rack.
   * Works seamlessly in both AudioContext (live preview) and OfflineAudioContext (MP3/WAV render).
   */
  function buildDawAudioGraph(ctx, overridePreRenderedTracks = null) {
    const anySolo = state.tracks.some((t) => Boolean(t.solo));
    const masterChain = Dsp
      ? Dsp.buildModularFxChain(ctx, state.masterTrack ? state.masterTrack.fxRack : [])
      : null;

    const masterInTrim = ctx.createGain();
    masterInTrim.gain.value = Math.pow(10, (Number(state.masterTrack?.inputTrimDb) || 0) / 20);

    const masterOut = ctx.createGain();
    masterOut.gain.value = Math.max(0, Number(state.masterTrack?.gain ?? 100) / 100);
    const masterAnalyser = typeof ctx.createAnalyser === "function" ? ctx.createAnalyser() : null;
    if (masterAnalyser) {
      masterAnalyser.fftSize = 256;
      masterOut.connect(masterAnalyser);
    }

    // The live console sound comes from each track's Console EQ / Dynamics slots (see
    // importLiveMixerSettingsIntoTracks), never from a second hidden copy of the live chain.
    if (masterChain) {
      masterInTrim.connect(masterChain.input);
      masterChain.output.connect(masterOut).connect(ctx.destination);
    } else {
      masterInTrim.connect(masterOut).connect(ctx.destination);
    }

    const trackLatencies = new Map();
    let maxLatencySamples = 0;
    state.tracks.forEach((tr) => {
      const preRendered = Boolean(
        (tr.frozen && frozenTrackBuffers[tr.id]) ||
        (overridePreRenderedTracks && overridePreRenderedTracks[tr.id])
      );
      const lat = !preRendered && Dsp && typeof Dsp.getFxRackLatencySamples === "function"
        ? Dsp.getFxRackLatencySamples(tr.fxRack || [], ctx.sampleRate || 48000)
        : 0;
      trackLatencies.set(tr.id, { preRendered, lat });
      if (lat > maxLatencySamples) maxLatencySamples = lat;
    });

    const trackBuses = new Map();
    const roleTrackMap = {};

    state.tracks.forEach((tr) => {
      const meta = trackLatencies.get(tr.id) || { preRendered: false, lat: 0 };
      const inNode = ctx.createGain();
      inNode.gain.value = tr.polarity ? -1 : 1;
      const gainNode = ctx.createGain();
      gainNode.gain.value = getTrackGainValue(tr, anySolo);

      const pannerNode = typeof ctx.createStereoPanner === "function" ? ctx.createStereoPanner() : null;
      if (pannerNode) {
        pannerNode.pan.value = Math.max(-1, Math.min(1, Number(tr.pan || 0) / 100));
      }

      const fxChain = !meta.preRendered && Dsp ? Dsp.buildModularFxChain(ctx, tr.fxRack || []) : null;
      const analyserNode = typeof ctx.createAnalyser === "function" ? ctx.createAnalyser() : null;
      if (analyserNode) analyserNode.fftSize = 256;

      let destTarget;
      if (masterChain || masterInTrim) {
        destTarget = masterInTrim;
      } else {
        destTarget = masterOut;
      }

      let latencyCompNode = null;
      if (maxLatencySamples > meta.lat && typeof ctx.createDelay === "function") {
        latencyCompNode = ctx.createDelay(1.0);
        latencyCompNode.delayTime.value = (maxLatencySamples - meta.lat) / (ctx.sampleRate || 48000);
      }

      let cursor = inNode.connect(gainNode);
      if (pannerNode) cursor = cursor.connect(pannerNode);
      if (fxChain) {
        cursor.connect(fxChain.input);
        cursor = fxChain.output;
      }
      if (analyserNode) cursor.connect(analyserNode);
      if (latencyCompNode) {
        cursor.connect(latencyCompNode).connect(destTarget);
      } else {
        cursor.connect(destTarget);
      }

      const bus = { id: tr.id, inNode, gainNode, pannerNode, fxChain, analyserNode, preRendered: meta.preRendered };
      trackBuses.set(tr.id, bus);
      if (tr.role && !roleTrackMap[tr.role]) {
        roleTrackMap[tr.role] = bus;
      }
    });

    const firstBus = trackBuses.values().next().value;
    return {
      ctx,
      trackBuses,
      ch1Bus: roleTrackMap.ch1 || firstBus,
      ch2Bus: roleTrackMap.ch2 || firstBus,
      masterChain,
      masterInTrim,
      masterOut,
      masterAnalyser
    };
  }

  function scheduleTrackAutomation(ctx, graph, startTimelineSec, endTimelineSec, ctxStartTime) {
    if (!Engine || !state || typeof Engine.evaluateAutomation !== "function") return;
    const anySolo = state.tracks.some((t) => Boolean(t.solo));
    const span = Math.max(0.05, endTimelineSec - startTimelineSec);
    const sampleCount = Math.min(4096, Math.max(256, Math.ceil(span * 100)));

    function buildCurve(points, fallbackVal, transformFn) {
      const out = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        const t = startTimelineSec + (i / (sampleCount - 1)) * span;
        const raw = Engine.evaluateAutomation(points, t, fallbackVal);
        out[i] = transformFn ? transformFn(raw) : raw;
      }
      return out;
    }

    function applyParamCurve(param, curve) {
      if (!param) return;
      try {
        param.setValueCurveAtTime(curve, ctxStartTime, span);
      } catch (_) {
        param.setValueAtTime(curve[0], ctxStartTime);
      }
    }

    state.tracks.forEach((tr) => {
      const bus = graph.trackBuses.get(tr.id);
      if (!bus || !tr.automation) return;
      const gainPts = tr.automation.gain || [];
      if (gainPts.length > 0 && bus.gainNode && bus.gainNode.gain) {
        const baseScale = tr.mute || (anySolo && !tr.solo) ? 0 : 1;
        applyParamCurve(bus.gainNode.gain, buildCurve(gainPts, tr.gain ?? 100, (v) => Math.max(0, (v / 100) * baseScale)));
      }
      const panPts = tr.automation.pan || [];
      if (panPts.length > 0 && bus.pannerNode && bus.pannerNode.pan) {
        applyParamCurve(bus.pannerNode.pan, buildCurve(panPts, tr.pan ?? 0, (v) => Math.max(-1, Math.min(1, v / 100))));
      }
      if (!bus.fxChain || !bus.fxChain.slots) return;
      const slotList = tr.fxRack || [];

      const eqPts = tr.automation.eqPresenceDb || [];
      if (eqPts.length > 0) {
        const eqSlot = slotList.find((s) => s.enabled !== false && s.type === "eq");
        const h = eqSlot && bus.fxChain.slots.get(eqSlot.id);
        if (h && h.automationTargets && h.automationTargets.eqPresenceGain) {
          applyParamCurve(h.automationTargets.eqPresenceGain, buildCurve(eqPts, eqSlot.params?.b3k5 ?? 0, (v) => Math.max(-18, Math.min(18, v))));
        }
      }

      const compPts = tr.automation.compThreshold || [];
      if (compPts.length > 0) {
        const compSlot = slotList.find((s) => s.enabled !== false && s.type === "compressor");
        const h = compSlot && bus.fxChain.slots.get(compSlot.id);
        if (h && h.automationTargets && h.automationTargets.compThreshold) {
          applyParamCurve(h.automationTargets.compThreshold, buildCurve(compPts, compSlot.params?.threshold ?? -18, (v) => Math.max(-60, Math.min(0, v))));
        }
      }

      const revPts = tr.automation.reverbSend || [];
      if (revPts.length > 0) {
        const revSlot = slotList.find((s) => s.enabled !== false && s.type === "reverb");
        const h = revSlot && bus.fxChain.slots.get(revSlot.id);
        if (h && h.automationTargets && h.automationTargets.reverbReturnGain) {
          applyParamCurve(h.automationTargets.reverbReturnGain, buildCurve(revPts, revSlot.params?.wet ?? 16, (v) => (Math.max(0, Math.min(100, v)) / 100) * 0.85));
        }
      }

      const wetPts = tr.automation.fxWetDry || [];
      if (wetPts.length > 0) {
        slotList.forEach((slot) => {
          if (!slot || slot.enabled === false) return;
          const h = bus.fxChain.slots.get(slot.id);
          if (h && h.automationTargets) {
            applyParamCurve(h.automationTargets.wetActiveGain, buildCurve(wetPts, slot.wetDry ?? 100, (v) => Math.max(0, Math.min(1, v / 100))));
            applyParamCurve(h.automationTargets.dryBypassGain, buildCurve(wetPts, slot.wetDry ?? 100, (v) => 1 - Math.max(0, Math.min(1, v / 100))));
          }
        });
      }
    });
  }

  function schedulePreRenderedTrackBuffer(ctx, bus, audioBuf, startAtTimelineSec, ctxStartTime) {
    if (!ctx || !bus || !audioBuf) return [];
    if (audioBuf.duration <= startAtTimelineSec + 0.01) return [];
    const s = ctx.createBufferSource();
    s.buffer = audioBuf;
    s.connect(bus.inNode);
    s.start(ctxStartTime, Math.max(0, startAtTimelineSec), audioBuf.duration - Math.max(0, startAtTimelineSec));
    return [s];
  }

  function scheduleClipIntoContext(ctx, graph, item, prevItem, nextItem, startAtTimelineSec, ctxStartTime, playbackRate = 1.0) {
    const c = item.clip;
    const srcBufObj = sourceBuffers[c.sourceId];
    if (!srcBufObj) return [];

    const rate = Math.max(0.25, Math.min(4.0, Number(playbackRate) || 1.0));
    const created = [];
    const clipStart = item.timelineStart;
    const clipEnd = item.timelineEnd;
    if (clipEnd <= startAtTimelineSec) return created;

    const overlapStart = Math.max(clipStart, startAtTimelineSec);
    const when = ctxStartTime + (overlapStart - startAtTimelineSec) / rate;
    const clipSkipOffset = overlapStart - clipStart;
    const srcOffset = c.sourceStart + clipSkipOffset;
    const playDur = clipEnd - overlapStart;
    if (playDur <= 0.01) return created;

    const clipLinearGain = Math.pow(10, (Number(c.gainDb) || 0) / 20);
    const fadeIn = Math.max(Number(c.fadeInSec) || 0, item.effectiveCrossfade || 0) / rate;
    const fadeOut = Math.max(
      Number(c.fadeOutSec) || 0,
      nextItem && nextItem.effectiveCrossfade ? nextItem.effectiveCrossfade : 0
    ) / rate;

    const absClipStart = ctxStartTime + (clipStart - startAtTimelineSec) / rate;
    const absClipEnd = ctxStartTime + (clipEnd - startAtTimelineSec) / rate;

    function createEnvelopeGain(targetNode) {
      const gainNode = ctx.createGain();
      if (fadeIn > 0.01) {
        gainNode.gain.setValueAtTime(0.0001, Math.max(ctxStartTime, absClipStart));
        gainNode.gain.linearRampToValueAtTime(clipLinearGain, absClipStart + fadeIn);
      } else {
        gainNode.gain.setValueAtTime(clipLinearGain, Math.max(ctxStartTime, when));
      }

      if (fadeOut > 0.01) {
        const fadeOutStart = Math.max(absClipStart + fadeIn, absClipEnd - fadeOut);
        gainNode.gain.setValueAtTime(clipLinearGain, Math.max(ctxStartTime, fadeOutStart));
        gainNode.gain.linearRampToValueAtTime(0.0001, absClipEnd);
      }

      const trackForAuto = c.trackId ? Engine.getTrackById(state, c.trackId) : state.tracks[0];
      const clipAutoPts = trackForAuto && trackForAuto.automation && trackForAuto.automation.clipGain;
      if (Array.isArray(clipAutoPts) && clipAutoPts.length > 0 && typeof Engine.evaluateAutomation === "function") {
        const autoNode = ctx.createGain();
        const cnt = 128;
        const curve = new Float32Array(cnt);
        for (let i = 0; i < cnt; i += 1) {
          const t = overlapStart + (i / (cnt - 1)) * playDur;
          curve[i] = Math.pow(10, Engine.evaluateAutomation(clipAutoPts, t, 0) / 20);
        }
        try {
          autoNode.gain.setValueCurveAtTime(curve, when, Math.max(0.05, playDur / rate));
        } catch (_) {
          autoNode.gain.setValueAtTime(curve[0], when);
        }
        gainNode.connect(autoNode).connect(targetNode);
      } else {
        gainNode.connect(targetNode);
      }
      return gainNode;
    }

    if (c.trackId) {
      const targetBus = graph.trackBuses.get(c.trackId) || graph.ch1Bus;
      if (!targetBus || targetBus.preRendered) return created;
      const buf = srcBufObj.stereo || srcBufObj.ch1 || srcBufObj.ch2;
      if (!buf) return created;
      const s = ctx.createBufferSource();
      s.buffer = webAudioBuffer(buf);
      if (s.playbackRate) s.playbackRate.value = rate;
      const env = createEnvelopeGain(targetBus.inNode);
      s.connect(env);
      s.start(when, srcOffset, playDur);
      created.push(s);
      return created;
    }

    if (srcBufObj.hasTwoTracks) {
      if (srcBufObj.ch1 && graph.ch1Bus && !graph.ch1Bus.preRendered) {
        const s1 = ctx.createBufferSource();
        s1.buffer = webAudioBuffer(srcBufObj.ch1);
        if (s1.playbackRate) s1.playbackRate.value = rate;
        const merger1 = ctx.createChannelMerger(2);
        const env1 = createEnvelopeGain(graph.ch1Bus.inNode);
        s1.connect(merger1, 0, 0);
        s1.connect(merger1, 0, 1);
        merger1.connect(env1);
        s1.start(when, srcOffset, playDur);
        created.push(s1);
      }
      if (srcBufObj.ch2 && graph.ch2Bus && !graph.ch2Bus.preRendered) {
        const s2 = ctx.createBufferSource();
        s2.buffer = webAudioBuffer(srcBufObj.ch2);
        if (s2.playbackRate) s2.playbackRate.value = rate;
        const merger2 = ctx.createChannelMerger(2);
        const env2 = createEnvelopeGain(graph.ch2Bus.inNode);
        s2.connect(merger2, 0, 0);
        s2.connect(merger2, 0, 1);
        merger2.connect(env2);
        s2.start(when, srcOffset, playDur);
        created.push(s2);
      }
    } else if (srcBufObj.stereo && graph.ch1Bus && !graph.ch1Bus.preRendered) {
      const s = ctx.createBufferSource();
      s.buffer = srcBufObj.stereo;
      if (s.playbackRate) s.playbackRate.value = rate;
      const env = createEnvelopeGain(graph.ch1Bus.inNode);
      s.connect(env);
      s.start(when, srcOffset, playDur);
      created.push(s);
    }

    return created;
  }

  // Loads the shared DSP + strip processor into an AudioContext / OfflineAudioContext once.
  const stripDspLoads = new WeakMap();
  function ensureStripDspWorklet(ctx) {
    if (!ctx || !ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== "function") return Promise.resolve(false);
    if (ctx.__bpStripDspReady) return Promise.resolve(true);
    if (!stripDspLoads.has(ctx)) {
      stripDspLoads.set(
        ctx,
        ctx.audioWorklet
          .addModule("/js/live-stream-dsp.js?v=7.7")
          .then(() => ctx.audioWorklet.addModule("/js/live-stream-worklet.js?v=2.4"))
          .then(() => {
            ctx.__bpStripDspReady = true;
            return true;
          })
          .catch((err) => {
            console.warn("[DAW] Strip DSP worklet failed to load:", err);
            return false;
          })
      );
    }
    return stripDspLoads.get(ctx);
  }

  function rackUsesStripDsp(rack) {
    return Array.isArray(rack) && rack.some((s) => s && s.enabled !== false && s.type === "console_dynamics");
  }

  function anyRackUsesStripDsp() {
    return (
      state.tracks.some((t) => rackUsesStripDsp(t.fxRack)) ||
      rackUsesStripDsp(state.masterTrack && state.masterTrack.fxRack)
    );
  }

  async function startPreviewPlayback() {
    if (!state || state.clips.length === 0) return;
    stopPreviewPlayback(false);

    const layout = Engine.computeTimelineLayout(state.clips);
    if (layout.totalDuration <= 0.05) return;
    const loopReg = state.loopRegion || {};
    const loopActive = Boolean(loopReg.enabled && loopReg.endSec > loopReg.startSec + 0.1);
    if (loopActive && (playheadSec < loopReg.startSec || playheadSec >= loopReg.endSec - 0.05)) {
      playheadSec = loopReg.startSec;
    } else if (playheadSec >= layout.totalDuration - 0.05) {
      playheadSec = 0;
    }

    const rate = shuttleSpeed > 0 ? Math.max(0.25, Math.min(4.0, shuttleSpeed)) : 1.0;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!previewCtx) {
      previewCtx = new Ctx({ sampleRate: 48000 });
    }
    window.clearTimeout(previewIdleTimer);
    if (previewSuspending) await previewSuspending;
    if (previewCtx.state === "suspended") {
      await previewCtx.resume();
    }
    let viaEngine = false;
    if (rate === 1 && mixEngineBlockers(previewCtx.sampleRate).length === 0) {
      if (vst3Rendering) return;
      let vstPrefix = {};
      try {
        vstPrefix = await resolveVst3Prefix(previewCtx.sampleRate, projectRenderFrames(layout, previewCtx.sampleRate), { fromSec: playheadSec });
      } catch (err) {
        setStatusNotice("VST3 effects could not be rendered: " + err.message, true);
      }
      viaEngine = startEnginePreview(layout, vstPrefix);
    }
    if (!viaEngine) {
    // Console Dynamics slots run the live strip processor; without it preview would skip them.
    if (anyRackUsesStripDsp() && !(await ensureStripDspWorklet(previewCtx))) {
      setStatusNotice("Console Dynamics could not load in this browser; preview plays it unprocessed (export still applies it).", true);
    }

    const graph = buildDawAudioGraph(previewCtx);
    activePreviewGraph = graph;

    playStartTimelineSec = playheadSec;
    playStartCtxTime = previewCtx.currentTime + 0.04;

    scheduleTrackAutomation(previewCtx, graph, playStartTimelineSec, layout.totalDuration, playStartCtxTime);

    state.tracks.forEach((tr) => {
      if (tr.frozen && frozenTrackBuffers[tr.id] && frozenTrackBuffers[tr.id].audioBuf) {
        const bus = graph.trackBuses.get(tr.id);
        activePreviewNodes.push(...schedulePreRenderedTrackBuffer(previewCtx, bus, frozenTrackBuffers[tr.id].audioBuf, playStartTimelineSec, playStartCtxTime));
      }
    });

    for (let i = 0; i < layout.items.length; i++) {
      const item = layout.items[i];
      const prevItem = i > 0 && !item.clip.trackId ? layout.items[i - 1] : null;
      const nextItem = i + 1 < layout.items.length && !item.clip.trackId ? layout.items[i + 1] : null;
      const nodesCreated = scheduleClipIntoContext(
        previewCtx,
        graph,
        item,
        prevItem,
        nextItem,
        playStartTimelineSec,
        playStartCtxTime,
        rate
      );
      activePreviewNodes.push(...nodesCreated);
    }
    }

    isPlaying = true;
    const playBtn = $("lsDawPlayBtn");
    if (playBtn) {
      const lbl = playBtn.querySelector(".ls-play-label");
      if (lbl) lbl.textContent = "Pause";
      else playBtn.textContent = "Pause";
      playBtn.classList.add("is-toggled");
    }
    syncShuttleBadge();

    const tick = () => {
      if (!isPlaying || !previewCtx) return;
      const elapsed = Math.max(0, previewCtx.currentTime - playStartCtxTime) * rate;
      playheadSec = Math.min(layout.totalDuration, playStartTimelineSec + elapsed);
      updateTransportReadout(layout.totalDuration);
      if (isRecording) {
        drawCanvas();
      } else {
        placePlayhead();
        const navNow = performance.now();
        if (navNow - lastNavigatorDrawAt > 100) {
          lastNavigatorDrawAt = navNow;
          drawNavigatorCanvas();
        }
      }
      const wrap = $("lsDawCanvasWrap");
      if (wrap && zoomLevel > 1) {
        const pxPlay = (playheadSec / Math.max(10, layout.totalDuration)) * wrap.scrollWidth;
        if (pxPlay > wrap.scrollLeft + wrap.clientWidth * 0.85 || pxPlay < wrap.scrollLeft) {
          wrap.scrollLeft = Math.max(0, pxPlay - wrap.clientWidth * 0.25);
        }
      }
      if (loopActive && playheadSec >= Math.min(layout.totalDuration, loopReg.endSec)) {
        playheadSec = loopReg.startSec;
        startPreviewPlayback();
        return;
      }
      if (activePreviewGraph) {
        const track = Engine.getTrackById(state, state.selectedTrackId);
        const chain = state.selectedTrackId === "master"
          ? activePreviewGraph.masterChain
          : (activePreviewGraph.trackBuses.get(state.selectedTrackId) || {}).fxChain;
        const slot = track && (track.fxRack || []).find((s) => s.id === selectedFxSlotId);
        let h = slot && chain && chain.slots ? chain.slots.get(slot.id) : null;
        if (slot && activePreviewGraph.engine) {
          const m = activePreviewGraph.engine.renderer.slotMeter(state.selectedTrackId, slot.id);
          h = m ? { getReductionDb: () => m.grDb } : null;
        }
        if (h && typeof h.getReductionDb === "function") {
          const gr = Math.min(0, h.getReductionDb() || 0);
          const barEl = $("lsDawCompGrBar") || $("lsDawLimiterGrBar");
          const valEl = $("lsDawCompGrVal") || $("lsDawLimiterGrVal");
          const grW = `${Math.max(0, Math.min(100, (Math.abs(gr) / 18) * 100)).toFixed(1)}%`;
          if (barEl && barEl.style.width !== grW) barEl.style.width = grW;
          if (valEl && valEl.textContent !== `${gr.toFixed(1)} dB`) valEl.textContent = `${gr.toFixed(1)} dB`;
        }
      }
      if (playheadSec >= layout.totalDuration) {
        stopPreviewPlayback(true);
        return;
      }
      previewRaf = window.requestAnimationFrame(tick);
    };
    previewRaf = window.requestAnimationFrame(tick);
    startDawTrackMeterRaf();
  }

  function updateTransportReadout(totalDur) {
    const el = $("lsDawTimecode");
    if (el) {
      const text = `${formatTimecode(playheadSec, true)} / ${formatTimecode(totalDur || 0, false)}`;
      if (el.textContent !== text) el.textContent = text;
    }
  }

  // ---- The playhead (audit P7.8) ----
  // An element over the timeline, moved by transform: playback repainted the whole timeline (every clip's
  // waveform) on every frame just to move this line. A DAW recording still redraws: its lanes grow with it.
  let playheadEl = null;
  let timelineGeom = null; // { w, h, totalDur } of the last timeline draw, in CSS pixels
  let lastNavigatorDrawAt = 0;
  function placePlayhead() {
    const wrap = $("lsDawCanvasWrap");
    if (!wrap || !timelineGeom) return;
    if (!playheadEl || playheadEl.parentElement !== wrap) {
      playheadEl = document.createElement("div");
      playheadEl.className = "ls-daw-playhead";
      playheadEl.setAttribute("aria-hidden", "true");
      wrap.appendChild(playheadEl);
    }
    const x = Math.max(0, Math.min(timelineGeom.w - 1, (playheadSec / timelineGeom.totalDur) * timelineGeom.w));
    const h = `${timelineGeom.h}px`;
    if (playheadEl.style.height !== h) playheadEl.style.height = h;
    const t = `translateX(${x.toFixed(1)}px)`;
    if (playheadEl.style.transform !== t) playheadEl.style.transform = t;
  }

  /* ================= Dynamic Track Headers UI ================= */

  function resolveProTrackColor(tr, idx) {
    const pal = getStudioPalette();
    if (!tr || !tr.color || tr.color === "#d97706") return pal.vocalWave;
    if (tr.color === "#2563eb") return pal.instWave;
    if (idx === 0 && tr.role === "ch1") return pal.vocalWave;
    if (idx === 1 && tr.role === "ch2") return pal.instWave;
    return tr.color;
  }

  function renderTrackHeaders() {
    const container = $("lsDawTrackHeaders");
    if (!container || !state) return;
    container.innerHTML = "";

    const corner = document.createElement("div");
    corner.className = "ls-daw-tracks-corner";
    corner.innerHTML = `<span>TRACKS · 2-CH MIX</span><span>${state.tracks.length} TRK</span>`;
    container.appendChild(corner);

    state.tracks.forEach((tr, idx) => {
      const proColor = resolveProTrackColor(tr, idx);
      const roleClass = idx === 0 || tr.role === "ch1" ? " is-ch1-vocal" : " is-ch2-inst";
      const box = document.createElement("div");
      box.className = `ls-daw-track-box${roleClass}${state.selectedTrackId === tr.id ? " is-selected" : ""}${tr.frozen ? " is-frozen" : ""}`;
      box.style.height = `${laneHeightPx}px`;
      box.style.borderLeftColor = proColor;
      box.onclick = (ev) => {
        if (ev.target.closest("button") || ev.target.closest("input") || ev.target.closest("select")) return;
        Engine.selectTrack(state, tr.id);
        selectedFxSlotId = null;
        renderTrackHeaders();
        renderFxRack();
        renderRightTrackInspector();
        drawCanvas();
      };

      const mainCol = document.createElement("div");
      mainCol.className = "ls-au-track-main";

      // ROW 1: Track Index + Title + M / S / R / I status badges
      const top = document.createElement("div");
      top.className = "ls-daw-track-top";

      const titleEl = document.createElement("div");
      titleEl.className = "ls-daw-track-title";
      titleEl.style.display = "flex";
      titleEl.style.alignItems = "center";
      titleEl.style.gap = "5px";
      const badgeNum = document.createElement("span");
      badgeNum.className = "ls-daw-track-badge-num";
      badgeNum.textContent = String(idx + 1);
      const titleTxt = document.createElement("span");
      titleTxt.textContent = tr.name;
      titleEl.appendChild(badgeNum);
      titleEl.appendChild(titleTxt);
      titleEl.title = idx === 0
        ? "CH 1 Vocals (Lead & Chorus) — Double-click to rename"
        : "CH 2 Instruments (Harmonium, Tabla & All Instruments) — Double-click to rename";
      titleEl.ondblclick = async (ev) => {
        ev.stopPropagation();
        const answer = await UiKit.askInPage({
          title: "Rename the track",
          fields: [{ label: "Track name", value: tr.name, required: true }],
          okLabel: "Rename"
        });
        const nextName = answer ? answer[0] : "";
        if (nextName && nextName.trim()) {
          Engine.renameTrack(state, tr.id, nextName.trim());
          updateAllDawUi();
        }
      };

      const badgeRow = document.createElement("div");
      badgeRow.className = "ls-au-badge-row";

      const muteBtn = document.createElement("button");
      muteBtn.type = "button";
      muteBtn.className = `ls-btn-mini ls-au-trk-badge${tr.mute ? " is-muted-active" : ""}`;
      if (idx === 0) muteBtn.id = "lsDawTrack1Mute";
      else if (idx === 1) muteBtn.id = "lsDawTrack2Mute";
      muteBtn.textContent = "M";
      muteBtn.title = "Mute Track (Shift+M)";
      muteBtn.onclick = (ev) => {
        ev.stopPropagation();
        Engine.updateTrackProps(state, tr.id, { mute: !tr.mute });
        if (tr.groupId) renderTrackHeaders();
        else muteBtn.classList.toggle("is-muted-active", tr.mute);
        syncLivePreviewTracks();
        syncDawMonitorParams();
      };

      const soloBtn = document.createElement("button");
      soloBtn.type = "button";
      soloBtn.className = `ls-btn-mini ls-au-trk-badge${tr.solo ? " is-solo-active" : ""}`;
      if (idx === 0) soloBtn.id = "lsDawTrack1Solo";
      else if (idx === 1) soloBtn.id = "lsDawTrack2Solo";
      soloBtn.textContent = "S";
      soloBtn.title = "Solo Track (Shift+S)";
      soloBtn.onclick = (ev) => {
        ev.stopPropagation();
        Engine.updateTrackProps(state, tr.id, { solo: !tr.solo });
        if (tr.groupId) renderTrackHeaders();
        else soloBtn.classList.toggle("is-solo-active", tr.solo);
        syncLivePreviewTracks();
        syncDawMonitorParams();
      };

      badgeRow.appendChild(muteBtn);
      badgeRow.appendChild(soloBtn);

      if (tr.role !== "master") {
        const armBtn = document.createElement("button");
        armBtn.type = "button";
        armBtn.className = `ls-btn-mini ls-au-trk-badge${tr.recordArmed ? " is-rec-armed" : ""}`;
        if (idx === 0) armBtn.id = "lsDawTrack1Arm";
        else if (idx === 1) armBtn.id = "lsDawTrack2Arm";
        armBtn.textContent = "R";
        armBtn.title = "Record Arm Track (Shift+R)";
        armBtn.onclick = (ev) => {
          ev.stopPropagation();
          Engine.updateTrackProps(state, tr.id, { recordArmed: !tr.recordArmed });
          armBtn.classList.toggle("is-rec-armed", tr.recordArmed);
          syncDawHardwareFeedState();
        };

        const monBtn = document.createElement("button");
        monBtn.type = "button";
        monBtn.className = `ls-btn-mini ls-au-trk-badge${tr.inputMonitor ? " is-mon-active" : ""}`;
        monBtn.textContent = "I";
        monBtn.title = "Live Input Monitor through Track FX Rack";
        monBtn.onclick = (ev) => {
          ev.stopPropagation();
          Engine.updateTrackProps(state, tr.id, { inputMonitor: !tr.inputMonitor });
          monBtn.classList.toggle("is-mon-active", tr.inputMonitor);
          syncDawHardwareFeedState();
        };

        badgeRow.appendChild(armBtn);
        badgeRow.appendChild(monBtn);
      }

      top.appendChild(titleEl);
      top.appendChild(badgeRow);
      mainCol.appendChild(top);

      // ROW 2: Hardware Input Route + Detect + Ø Polarity
      if (tr.role !== "master") {
        const routeRow = document.createElement("div");
        routeRow.className = "ls-daw-track-route-row";
        const arrow = document.createElement("span");
        arrow.className = "ls-route-arrow";
        arrow.textContent = "→";
        const inpSel = document.createElement("select");
        inpSel.className = "ls-daw-track-input-select";
        inpSel.title = "Assign Hardware Input Channel to Track";
        inpSel.setAttribute("aria-label", `${tr.name} Hardware Input Channel`);

        const catalog =
          window.LiveStudioBridge && typeof window.LiveStudioBridge.getInputChannelCatalog === "function"
            ? window.LiveStudioBridge.getInputChannelCatalog()
            : [];
        const isStandby = Boolean(
          window.LiveStudioBridge &&
          typeof window.LiveStudioBridge.isBridgeStandby === "function" &&
          window.LiveStudioBridge.isBridgeStandby()
        );
        const monos = catalog.filter((c) => c.group === "Mono");
        const stereos = catalog.filter((c) => c.group === "Stereo");
        const noneOpt = document.createElement("option");
        noneOpt.value = "none";
        noneOpt.textContent = catalog.length === 0
          ? (isStandby ? "None (Standby)" : "None (Not probed)")
          : "None";
        inpSel.appendChild(noneOpt);
        if (monos.length > 0) {
          const gm = document.createElement("optgroup");
          gm.label = `Mono (${monos.length} Detected)`;
          monos.forEach((c) => {
            const o = document.createElement("option");
            o.value = c.id;
            o.textContent = c.label;
            gm.appendChild(o);
          });
          inpSel.appendChild(gm);
        }
        if (stereos.length > 0) {
          const gs = document.createElement("optgroup");
          gs.label = "Stereo";
          stereos.forEach((c) => {
            const o = document.createElement("option");
            o.value = c.id;
            o.textContent = c.label;
            gs.appendChild(o);
          });
          inpSel.appendChild(gs);
        }
        if (tr.inputSource == null) {
          tr.inputSource = "none";
        }
        if (Array.from(inpSel.options).some((o) => o.value === String(tr.inputSource))) {
          inpSel.value = String(tr.inputSource);
        } else {
          inpSel.value = "none";
        }
        inpSel.onchange = function (ev) {
          ev.stopPropagation();
          Engine.updateTrackProps(state, tr.id, { inputSource: this.value });
          syncDawHardwareFeedState();
        };

        const detectBtn = document.createElement("button");
        detectBtn.type = "button";
        detectBtn.className = `ls-daw-track-detect-btn${learningTrackId === tr.id ? " is-learning" : ""}`;
        detectBtn.textContent = learningTrackId === tr.id ? "Speak..." : "Detect";
        detectBtn.title = `Auto-detect live hardware pin for ${tr.name}`;
        detectBtn.onclick = (ev) => {
          ev.stopPropagation();
          if (learningTrackId === tr.id) {
            learningTrackId = null;
            if (window.LiveStudioBridge && typeof window.LiveStudioBridge.stopTrackAutoDetect === "function") {
              window.LiveStudioBridge.stopTrackAutoDetect();
            }
            renderTrackHeaders();
            return;
          }
          if (!window.LiveStudioBridge || typeof window.LiveStudioBridge.startTrackAutoDetect !== "function") {
            setStatusNotice("Hardware auto-detect bridge is unavailable.", true);
            return;
          }
          learningTrackId = tr.id;
          renderTrackHeaders();
          window.LiveStudioBridge.startTrackAutoDetect((valStr, label) => {
            learningTrackId = null;
            Engine.updateTrackProps(state, tr.id, { inputSource: valStr });
            syncDawHardwareFeedState();
            renderTrackHeaders();
            setStatusNotice(`Auto-detected ${label} → ${tr.name}`, false);
          }, tr.name);
        };

        const polBtn = document.createElement("button");
        polBtn.type = "button";
        polBtn.className = `ls-btn-mini ls-au-trk-badge${tr.polarity ? " is-pol-inverted" : ""}`;
        polBtn.textContent = "Ø";
        polBtn.title = "Invert Track Polarity (180° Phase)";
        polBtn.onclick = (ev) => {
          ev.stopPropagation();
          Engine.updateTrackProps(state, tr.id, { polarity: !tr.polarity });
          polBtn.classList.toggle("is-pol-inverted", tr.polarity);
          syncLivePreviewTracks();
          syncDawMonitorParams();
        };

        routeRow.appendChild(arrow);
        routeRow.appendChild(inpSel);
        routeRow.appendChild(detectBtn);
        routeRow.appendChild(polBtn);
        mainCol.appendChild(routeRow);
      }

      // ROW 3: Volume (dB) & Stereo Pan Sliders
      const mixRow = document.createElement("div");
      mixRow.className = "ls-au-track-mix-row";

      const gainValEl = document.createElement("span");
      gainValEl.className = "ls-daw-track-val";
      gainValEl.textContent = formatGainDb(tr.gain ?? 100);

      const gainInput = document.createElement("input");
      gainInput.type = "range";
      gainInput.className = "ls-range";
      if (idx === 0) gainInput.id = "lsDawTrack1Gain";
      else if (idx === 1) gainInput.id = "lsDawTrack2Gain";
      gainInput.min = "0";
      gainInput.max = "180";
      gainInput.value = String(tr.gain ?? 100);
      gainInput.title = `${tr.name} Volume (${formatGainDb(tr.gain ?? 100)}) — Double-click to reset 0 dB`;
      gainInput.dataset.trackGainId = tr.id;
      gainInput.oninput = function () {
        Engine.updateTrackProps(state, tr.id, { gain: Number(this.value) });
        this.title = `${tr.name} Volume (${formatGainDb(tr.gain)}) — Double-click to reset 0 dB`;
        gainValEl.textContent = formatGainDb(tr.gain);
        if (tr.groupId) {
          state.tracks.forEach((peer) => {
            if (peer.id !== tr.id && peer.groupId === tr.groupId) {
              const pInp = container.querySelector(`input[data-track-gain-id="${peer.id}"]`);
              if (pInp) {
                pInp.value = String(peer.gain ?? 100);
                if (pInp.nextSibling) pInp.nextSibling.textContent = formatGainDb(peer.gain ?? 100);
              }
            }
          });
        }
        syncLivePreviewTracks();
        syncDawMonitorParams();
      };
      gainInput.ondblclick = function () {
        this.value = "100";
        this.dispatchEvent(new Event("input"));
      };

      const fmtPan = (p) => (p === 0 ? "C" : p > 0 ? `${p}R` : `${Math.abs(p)}L`);
      const panValEl = document.createElement("span");
      panValEl.className = "ls-daw-track-val";
      panValEl.textContent = fmtPan(Number(tr.pan || 0));

      const panInput = document.createElement("input");
      panInput.type = "range";
      panInput.className = "ls-range";
      panInput.min = "-100";
      panInput.max = "100";
      panInput.value = String(tr.pan ?? 0);
      panInput.title = `Pan: ${fmtPan(tr.pan ?? 0)} — Double-click to center`;
      panInput.dataset.trackPanId = tr.id;
      panInput.oninput = function () {
        Engine.updateTrackProps(state, tr.id, { pan: Number(this.value) });
        this.title = `Pan: ${fmtPan(tr.pan)} — Double-click to center`;
        panValEl.textContent = fmtPan(tr.pan);
        if (tr.groupId) {
          state.tracks.forEach((peer) => {
            if (peer.id !== tr.id && peer.groupId === tr.groupId) {
              const pInp = container.querySelector(`input[data-track-pan-id="${peer.id}"]`);
              if (pInp) {
                pInp.value = String(peer.pan ?? 0);
                if (pInp.nextSibling) pInp.nextSibling.textContent = fmtPan(peer.pan ?? 0);
              }
            }
          });
        }
        syncLivePreviewTracks();
        syncDawMonitorParams();
      };
      panInput.ondblclick = function () {
        this.value = "0";
        this.dispatchEvent(new Event("input"));
      };

      mixRow.appendChild(gainInput);
      mixRow.appendChild(gainValEl);
      mixRow.appendChild(panInput);
      mixRow.appendChild(panValEl);
      mainCol.appendChild(mixRow);

      // ROW 4: Compact Utilities (FX Pill, Frz, Bnc, Grp, +Wav, Delete) — zero wrapping
      const utilRow = document.createElement("div");
      utilRow.className = "ls-au-util-row";

      const utilLeft = document.createElement("div");
      utilLeft.className = "ls-au-util-left";

      const fxBadge = document.createElement("button");
      fxBadge.type = "button";
      fxBadge.className = "ls-daw-fx-pill ls-au-util-btn";
      const activeCount = (tr.fxRack || []).filter((f) => f.enabled !== false).length;
      fxBadge.textContent = activeCount > 0 ? `FX ${activeCount}` : "FX";
      fxBadge.title = "Open Effects Rack for this track";
      fxBadge.onclick = (ev) => {
        ev.stopPropagation();
        Engine.selectTrack(state, tr.id);
        setAuditionLeftTab("fx");
        renderTrackHeaders();
        renderFxRack();
      };

      const frzBtn = document.createElement("button");
      frzBtn.type = "button";
      frzBtn.className = `ls-btn-mini ls-au-util-btn ls-daw-freeze-btn${tr.frozen ? " is-toggled" : ""}`;
      frzBtn.textContent = "Frz";
      frzBtn.title = tr.frozen ? "Unfreeze track FX" : "Freeze track FX to RAM";
      frzBtn.onclick = (ev) => {
        ev.stopPropagation();
        freezeOrUnfreezeTrack(tr);
      };

      const bncBtn = document.createElement("button");
      bncBtn.type = "button";
      bncBtn.className = "ls-btn-mini ls-au-util-btn";
      bncBtn.textContent = "Bnc";
      bncBtn.title = "Bounce track + FX to new stem";
      bncBtn.onclick = (ev) => {
        ev.stopPropagation();
        bounceTrackToNewStem(tr);
      };

      const grpBtn = document.createElement("button");
      grpBtn.type = "button";
      grpBtn.className = `ls-btn-mini ls-au-util-btn ls-daw-group-pill${tr.groupId ? " is-toggled" : ""}`;
      grpBtn.textContent = tr.groupId || "Grp";
      grpBtn.title = "Link Group (None / A / B)";
      grpBtn.onclick = (ev) => {
        ev.stopPropagation();
        const nextGrp = tr.groupId === "A" ? "B" : (tr.groupId === "B" ? null : "A");
        if (typeof Engine.setTrackGroup === "function") Engine.setTrackGroup(state, tr.id, nextGrp);
        renderTrackHeaders();
      };

      const loadBtn = document.createElement("button");
      loadBtn.type = "button";
      loadBtn.className = "ls-btn-mini ls-au-util-btn";
      loadBtn.textContent = "+Wav";
      loadBtn.title = `Load audio file onto ${tr.name}`;
      loadBtn.onclick = (ev) => {
        ev.stopPropagation();
        pendingLoadTrackId = tr.id;
        $("lsDawTrackFileInput")?.click();
      };

      utilLeft.appendChild(fxBadge);
      utilLeft.appendChild(frzBtn);
      utilLeft.appendChild(bncBtn);
      utilLeft.appendChild(grpBtn);
      utilLeft.appendChild(loadBtn);

      utilRow.appendChild(utilLeft);
      mainCol.appendChild(utilRow);

      // Right-edge Vertical Peak Meter
      const meterEl = document.createElement("div");
      meterEl.className = "ls-daw-track-meter";
      meterEl.title = "Live Track Signal Meter";
      const meterFillEl = document.createElement("div");
      meterFillEl.className = "ls-daw-track-meter-fill";
      meterFillEl.dataset.dawMeterId = tr.id;
      meterEl.appendChild(meterFillEl);

      box.appendChild(mainCol);
      box.appendChild(meterEl);
      container.appendChild(box);
    });
  }

  /* ================= Modular Per-Track FX Rack UI ================= */

  function drawTrackEqCurve(params, isDisabled) {
    const canvas = $("lsDawTrackEqCanvas");
    if (!canvas || !Dsp || typeof Dsp.computeEqCurvePoints !== "function") return;
    const pal = getStudioPalette();
    const { ctx, w, h } = prepareHiDpiCanvas(canvas, 520, 132);

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.canvasBg;
    ctx.fillRect(0, 0, w, h);

    ctx.font = "600 9px ui-monospace, SFMono-Regular, Menlo, monospace";
    [
      { db: 12, label: "+12" },
      { db: 6, label: "+6" },
      { db: 0, label: "0 dB" },
      { db: -6, label: "-6" },
      { db: -12, label: "-12" }
    ].forEach((row) => {
      const y = Math.round(h * 0.5 - (row.db / 15) * (h * 0.38)) + 0.5;
      ctx.strokeStyle = row.db === 0 ? pal.gridZero : pal.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      ctx.fillStyle = row.db === 0 ? pal.textSecondary : pal.textMuted;
      ctx.fillText(row.label, 4, y - 3);
    });

    const minF = 20;
    const maxF = 18000;
    const logRange = Math.log10(maxF / minF);
    const freqToX = (f) => (Math.log10(Math.max(minF, Math.min(maxF, f)) / minF) / logRange) * w;

    [50, 100, 250, 500, 1000, 3500, 10000].forEach((f) => {
      const x = Math.round(freqToX(f)) + 0.5;
      ctx.strokeStyle = pal.grid;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillStyle = pal.textMuted;
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, h - 4);
    });

    const pts = Dsp.computeEqCurvePoints(
      Object.assign({}, params, { bypass: Boolean(isDisabled) })
    );

    const xy = pts.map((pt) => ({
      x: freqToX(pt.freq),
      y: h * 0.5 - (Math.max(-15, Math.min(15, pt.db)) / 15) * (h * 0.38)
    }));
    if (xy.length > 0 && !isDisabled) {
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, colorWithAlpha(pal.accent, 0.28));
      grad.addColorStop(0.55, colorWithAlpha(pal.accent, 0.08));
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
    if (isDisabled) {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = pal.textMuted;
    } else {
      ctx.strokeStyle = pal.accent;
      ctx.shadowColor = colorWithAlpha(pal.accent, 0.38);
      ctx.shadowBlur = 6;
    }
    ctx.lineWidth = 2.2;
    ctx.stroke();
    ctx.restore();

    [
      { freq: Number(params.f80) || 80, val: Number(params.b80) || 0, on: params.on1 !== 0 },
      { freq: Number(params.f250) || 250, val: Number(params.b250) || 0, on: params.on2 !== 0 },
      { freq: Number(params.f1k) || 1000, val: Number(params.b1k) || 0, on: params.on3 !== 0 },
      { freq: Number(params.f3k5) || 3500, val: Number(params.b3k5) || 0, on: params.on4 !== 0 },
      { freq: Number(params.f10k) || 10000, val: Number(params.b10k) || 0, on: params.on5 !== 0 }
    ].forEach((b) => {
      const x = freqToX(b.freq);
      const y = h * 0.5 - (Math.max(-15, Math.min(15, b.on ? b.val : 0)) / 15) * (h * 0.38);
      ctx.beginPath();
      ctx.arc(x, y, 4.6, 0, Math.PI * 2);
      ctx.fillStyle = isDisabled || !b.on ? pal.textMuted : pal.accent;
      ctx.fill();
      ctx.strokeStyle = pal.canvasBg;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    });

    if (params.linearPhase) {
      ctx.fillStyle = pal.accentSecondary;
      ctx.font = "700 9.5px ui-monospace, monospace";
      ctx.fillText("LINEAR-PHASE FIR (513 TAP · 256 SMP COMP)", w - 260, 12);
    }
  }

  function drawCompressorCurve(params, isDisabled) {
    const canvas = $("lsDawCompCurveCanvas");
    if (!canvas) return;
    const pal = getStudioPalette();
    const { ctx, w, h } = prepareHiDpiCanvas(canvas, 196, 156);
    const padL = 22;
    const padB = 18;
    const padT = 8;
    const padR = 8;
    const pw = w - padL - padR;
    const ph = h - padT - padB;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.canvasBg;
    ctx.fillRect(0, 0, w, h);

    const minDb = -60;
    const maxDb = 0;
    const dbToX = (db) => padL + ((db - minDb) / (maxDb - minDb)) * pw;
    const dbToY = (db) => padT + ph - ((db - minDb) / (maxDb - minDb)) * ph;

    ctx.font = "600 8.5px ui-monospace, SFMono-Regular, Menlo, monospace";
    [-48, -36, -24, -12].forEach((db) => {
      const x = Math.round(dbToX(db)) + 0.5;
      const y = Math.round(dbToY(db)) + 0.5;
      ctx.strokeStyle = pal.grid;
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + ph);
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + pw, y);
      ctx.stroke();
      ctx.fillStyle = pal.textMuted;
      ctx.fillText(String(db), 2, y + 3);
    });

    // Unity 1:1 reference diagonal
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = pal.gridZero;
    ctx.beginPath();
    ctx.moveTo(dbToX(minDb), dbToY(minDb));
    ctx.lineTo(dbToX(maxDb), dbToY(maxDb));
    ctx.stroke();
    ctx.restore();

    const thr = Number(params.threshold ?? -18);
    const ratio = Math.max(1, Number(params.ratio ?? 3.5));
    const knee = Math.max(0, Number(params.knee ?? 10));
    const makeup = Number(params.makeupDb ?? 0);

    function evalComp(inDb) {
      let outDb = inDb;
      if (knee > 0 && Math.abs(inDb - thr) <= knee / 2) {
        const delta = inDb - thr + knee / 2;
        outDb = inDb + ((1 / ratio - 1) * delta * delta) / (2 * knee);
      } else if (inDb > thr) {
        outDb = thr + (inDb - thr) / ratio;
      }
      return Math.max(minDb, Math.min(maxDb, outDb + (isDisabled ? 0 : makeup)));
    }

    const curvePts = [];
    for (let db = minDb; db <= maxDb; db += 1) {
      curvePts.push({ x: dbToX(db), y: dbToY(isDisabled ? db : evalComp(db)) });
    }

    if (!isDisabled && curvePts.length > 0) {
      const grad = ctx.createLinearGradient(0, padT, 0, padT + ph);
      grad.addColorStop(0, colorWithAlpha(pal.accent, 0.34));
      grad.addColorStop(1, colorWithAlpha(pal.accent, 0.02));
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(curvePts[0].x, dbToY(minDb));
      curvePts.forEach((p) => ctx.lineTo(p.x, p.y));
      ctx.lineTo(curvePts[curvePts.length - 1].x, dbToY(minDb));
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();
    }

    ctx.save();
    ctx.beginPath();
    curvePts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.strokeStyle = isDisabled ? pal.textMuted : pal.accent;
    if (isDisabled) ctx.setLineDash([4, 4]);
    ctx.lineWidth = 2.2;
    ctx.stroke();
    ctx.restore();

    const kneeX = dbToX(thr);
    const kneeY = dbToY(isDisabled ? thr : evalComp(thr));
    ctx.beginPath();
    ctx.arc(kneeX, kneeY, 4.2, 0, Math.PI * 2);
    ctx.fillStyle = isDisabled ? pal.textMuted : pal.accent;
    ctx.fill();
    ctx.strokeStyle = pal.canvasBg;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.fillStyle = pal.textSecondary;
    ctx.fillText(`THR ${thr}dB · ${ratio}:1`, padL + 4, padT + 10);
  }

  function pushLiveFxUpdate(trackId, slot) {
    if (!activePreviewGraph || !slot) return;
    if (activePreviewGraph.engine) { refreshEnginePreview(); return; }
    let chain = null;
    if (trackId === "master") {
      chain = activePreviewGraph.masterChain;
    } else {
      const bus = activePreviewGraph.trackBuses.get(trackId);
      chain = bus ? bus.fxChain : null;
    }
    const handle = chain && chain.slots ? chain.slots.get(slot.id) : null;
    if (!handle) return;
    handle.setEnabled(slot.enabled !== false);
    handle.setWetDry(slot.wetDry ?? 100);
    handle.updateParams(slot.params);
  }

  function drawPluginVisualCanvas(slot, isDisabled) {
    const canvas = $("lsDawPluginVisualCanvas");
    if (!canvas || !slot) return;
    const pal = getStudioPalette();
    const { ctx, w, h } = prepareHiDpiCanvas(canvas, 520, 98);
    const params = slot.params || {};
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.canvasBg;
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = pal.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h * 0.5);
    ctx.lineTo(w, h * 0.5);
    ctx.stroke();

    ctx.strokeStyle = isDisabled ? pal.textMuted : pal.accentSecondary;
    ctx.lineWidth = 2;
    ctx.beginPath();

    if (slot.type === "reverb") {
      const decay = Math.max(0.2, Number(params.decay) || 1.4);
      const preDelay = Math.max(0, Number(params.preDelayMs) || 18);
      const preX = Math.min(w * 0.25, (preDelay / 120) * (w * 0.25));
      for (let x = 0; x < w; x++) {
        if (x < preX) {
          ctx.lineTo(x, h - 8);
        } else {
          const t = (x - preX) / Math.max(1, w - preX);
          const env = Math.exp(-3.2 * t * (1.5 / Math.max(0.4, decay)));
          const ripple = 0.8 + 0.2 * Math.sin(x * 0.6);
          const y = h - 8 - env * ripple * (h - 20);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      const irTxt = params.customIrName ? `Custom IR: ${params.customIrName}` : `RT60 ${decay.toFixed(1)}s · Pre ${preDelay}ms · Wet ${params.wet ?? 16}% · Width ${params.stereoWidth ?? 110}%`;
      ctx.fillText(irTxt, 8, 14);
    } else if (slot.type === "delay") {
      const bpm = Number(params.bpm) || 0;
      const subdivNames = ["1/4", "1/8", "1/8D", "1/4T"];
      const subLbl = bpm >= 30 ? `${bpm} BPM (${subdivNames[Number(params.syncSubdiv) || 0]})` : `${Number(params.timeMs) || 260}ms / ${Number(params.rightTimeMs) || 390}ms`;
      const fb = Math.max(0, Math.min(0.85, (Number(params.feedback ?? 25)) / 100));
      const isPp = Boolean(params.pingPong);
      for (let tap = 1; tap <= 8; tap++) {
        const amp = Math.pow(fb, tap - 1);
        const x = 18 + tap * ((w - 36) / 9);
        const barH = Math.max(3, amp * (h - 30));
        ctx.fillStyle = isDisabled ? pal.textMuted : (isPp && tap % 2 === 0 ? pal.accentSecondary : pal.accent);
        ctx.fillRect(x, h - 10 - barH, 10, barH);
      }
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.fillText(`${subLbl} · ${isPp ? "Ping-Pong" : "Stereo"} · FB ${Math.round(fb * 100)}%`, 8, 14);
    } else if (slot.type === "saturation") {
      const isTube = Number(params.mode) === 1 || params.mode === "tube";
      const drive = Number(params.drive ?? 22);
      const bias = Number(params.bias ?? 10);
      const curve = Dsp && typeof Dsp.buildSaturationCurve === "function"
        ? Dsp.buildSaturationCurve(drive, isTube ? 1 : 0, bias, params.autoGain !== 0)
        : null;
      for (let x = 0; x < w; x++) {
        const val = curve ? curve[Math.min(curve.length - 1, Math.floor((x / Math.max(1, w - 1)) * curve.length))] : ((x / w) * 2 - 1);
        const y = h * 0.5 - (val / 1.35) * (h * 0.42);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.fillText(`4x Oversampled ${isTube ? "TUBE" : "TAPE"} · Drive ${drive}%${params.autoGain !== 0 ? " · Level-Matched" : ""}`, 8, 14);
    } else if (slot.type === "filter") {
      const sr = 48000;
      const q = Math.max(0.3, Math.min(8, Number(params.q) || 0.707));
      const hHz = Number(params.hpfHz) || 80;
      const lHz = Number(params.lpfHz) || 18000;
      const cH = Dsp.computeBiquadCoeffs("highpass", hHz, q, 0, sr);
      const cL = Dsp.computeBiquadCoeffs("lowpass", lHz, q, 0, sr);
      const stages = Number(params.slope) === 24 ? [cH, cH, cL, cL] : [cH, cL];
      for (let x = 0; x < w; x++) {
        const f = 20 * Math.pow(18000 / 20, x / Math.max(1, w - 1));
        let db = 0;
        for (let s = 0; s < stages.length; s++) db += Dsp.evalBiquadCoeffDb(stages[s], f, sr);
        const y = h * 0.42 - (Math.max(-24, Math.min(12, db)) / 26) * (h * 0.48);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.fillText(`HPF ${hHz} Hz · LPF ${lHz >= 1000 ? (lHz / 1000).toFixed(1) + "k" : lHz} Hz · ${params.slope || 12} dB/oct`, 8, 14);
    } else if (slot.type === "gate") {
      const thr = Number(params.thresholdDb ?? -48);
      const hyst = Math.max(0, Number(params.hysteresisDb ?? 4));
      const range = Number(params.rangeDb ?? -18);
      for (let x = 0; x < w; x++) {
        const inDb = -72 + (x / Math.max(1, w - 1)) * 72;
        const outDb = inDb >= thr ? inDb : Math.max(-72, inDb + range);
        const y = h - 8 - ((outDb + 72) / 72) * (h - 18);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.fillText(`Open ${thr} dB / Close ${thr - hyst} dB · Hold ${params.holdMs ?? 90}ms · Key HPF ${params.scHpfHz ?? 80}Hz`, 8, 14);
    } else if (slot.type === "deesser") {
      const freq = Number(params.freqHz ?? 6500);
      const q = Number(params.q ?? 3.2);
      const cut = Math.max(0, Number(params.cutDb ?? 4));
      const bpC = Dsp.computeBiquadCoeffs("bandpass", freq, q, 0, 48000);
      for (let x = 0; x < w; x++) {
        const f = 1000 + (x / Math.max(1, w - 1)) * 13000;
        const bpDb = Dsp.evalBiquadCoeffDb(bpC, f, 48000);
        const bandGain = Math.min(1, Math.pow(10, bpDb / 20));
        const atten = -cut * bandGain;
        const y = h * 0.34 - (atten / 14) * (h * 0.45);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.fillText(`${params.wideband ? "Wideband" : "Split-Band"} @ ${freq} Hz · Max -${cut.toFixed(1)} dB · Thresh ${params.thresholdDb ?? -26} dB`, 8, 14);
    } else if (slot.type === "stereo_width") {
      const wp = Number(params.widthPct ?? 100);
      const normW = Math.max(0, Math.min(1.6, wp / 100));
      const cx = w * 0.5;
      const cy = h - 14;
      const r = Math.min(w * 0.35, h - 24);
      const spread = (Math.PI * 0.42) * normW;
      ctx.fillStyle = colorWithAlpha(pal.accentSecondary, 0.22);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, r, -Math.PI * 0.5 - spread, -Math.PI * 0.5 + spread);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.fillText(`Stereo Width ${wp}% · Bass Mono < ${params.bassMonoHz ?? 120} Hz`, 8, 14);
    } else if (slot.type === "limiter") {
      const ceil = Number(params.ceilingDb ?? -1.0);
      const thr = Number(params.thresholdDb ?? -2.0);
      const driveDb = Math.max(0, ceil - thr);
      for (let x = 0; x < w; x++) {
        const inDb = -24 + (x / Math.max(1, w - 1)) * 24;
        const outDb = Math.min(ceil, inDb + driveDb);
        const y = h - 10 - ((outDb + 24) / 24) * (h - 22);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.fillText(`True-Peak Ceiling ${ceil.toFixed(1)} dBTP · Drive +${driveDb.toFixed(1)} dB · Lookahead ${params.lookaheadMs ?? 2.5}ms`, 8, 14);
    } else {
      for (let x = 0; x < w; x++) {
        const norm = (x / Math.max(1, w - 1)) * 2 - 1;
        const y = h * 0.5 - Math.max(-0.9, Math.min(0.9, norm * 1.15)) * (h * 0.4);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.fillText(`${slot.name} (${slot.type})`, 8, 14);
    }
  }

  function renderFxEditor(track, slot) {
    const pane = $("lsDawFxEditorPane");
    if (!pane) return;
    pane.innerHTML = "";

    if (!track || !slot || !Dsp || !Dsp.FX_CATALOG[slot.type]) {
      pane.innerHTML = `<div class="ls-hero-sub">No effect selected for <strong>${escapeText(track ? track.name : "Track")}</strong>. Pick a plugin in <strong>+ Add Effect</strong> to shape this track's sound.</div>`;
      return;
    }

    const def = Dsp.FX_CATALOG[slot.type];
    const isSlotActive = slot.enabled !== false;
    const head = document.createElement("div");
    head.className = "ls-channel-head";
    head.innerHTML = `
      <div>
        <div class="ls-channel-name">${escapeText(def.name)} · ${escapeText(track.name)}</div>
        <div class="ls-channel-tag">${isSlotActive ? "Active in track insert chain" : "Plugin bypassed (A/B compare)"}</div>
      </div>
    `;

    const rightHead = document.createElement("div");
    rightHead.className = "ls-btn-row";

    const abBtn = document.createElement("button");
    abBtn.type = "button";
    abBtn.id = "lsDawPluginBypassBtn";
    abBtn.className = `ls-btn-mini${isSlotActive ? " is-toggled" : ""}`;
    abBtn.textContent = isSlotActive ? "ACTIVE (A/B)" : "BYPASSED";
    abBtn.onclick = () => {
      Engine.toggleTrackFx(state, track.id, slot.id);
      pushLiveFxUpdate(track.id, slot);
      renderFxRack();
    };
    rightHead.appendChild(abBtn);

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "ls-btn-mini";
    resetBtn.textContent = "Reset Default";
    resetBtn.onclick = () => {
      Engine.updateTrackFxParams(state, track.id, slot.id, Object.assign({}, def.defaultParams, { customIrData: null, customIrName: null }), { recordUndo: true });
      pushLiveFxUpdate(track.id, slot);
      renderFxEditor(track, slot);
    };
    rightHead.appendChild(resetBtn);
    head.appendChild(rightHead);
    pane.appendChild(head);

    if (track.frozen) {
      const frzNotice = document.createElement("div");
      frzNotice.className = "ls-eq-filter-bar";
      frzNotice.innerHTML = `<span class="ls-badge-pill ls-badge-blue">Track Frozen — Playing Rendered Stem</span>`;
      const unfrzBtn = document.createElement("button");
      unfrzBtn.type = "button";
      unfrzBtn.className = "ls-btn-mini is-toggled";
      unfrzBtn.textContent = "Unfreeze Track";
      unfrzBtn.onclick = () => freezeOrUnfreezeTrack(track);
      frzNotice.appendChild(unfrzBtn);
      pane.appendChild(frzNotice);
    }

    function renderPresetBarForPlugin() {
      if (!def.presets) return;
      const pRow = document.createElement("div");
      pRow.className = "ls-fx-preset-row";
      Object.keys(def.presets).forEach((pk) => {
        const p = def.presets[pk];
        const pBtn = document.createElement("button");
        pBtn.type = "button";
        pBtn.className = "ls-btn-mini";
        pBtn.textContent = p.label;
        pBtn.onclick = () => {
          Engine.updateTrackFxParams(state, track.id, slot.id, Object.assign({}, p.params, { customIrData: null, customIrName: null }), { recordUndo: true });
          pushLiveFxUpdate(track.id, slot);
          renderFxEditor(track, slot);
        };
        pRow.appendChild(pBtn);
      });
      pane.appendChild(pRow);
    }

    function createSliderRow(ctrl, targetHost, compact) {
      const row = document.createElement("div");
      row.className = "ls-slider-row";
      row.style.gridTemplateColumns = compact ? "92px 1fr 54px" : "126px 1fr 62px";
      const lbl = document.createElement("span");
      lbl.className = "ls-slider-label";
      lbl.textContent = ctrl.label;

      const curVal = ctrl.key === "wetDry"
        ? (slot.wetDry ?? 100)
        : (slot.params && slot.params[ctrl.key] !== undefined ? slot.params[ctrl.key] : def.defaultParams[ctrl.key]);

      const inp = document.createElement("input");
      inp.type = "range";
      inp.className = "ls-range";
      inp.dataset.fxKey = ctrl.key;
      inp.min = String(ctrl.min);
      inp.max = String(ctrl.max);
      inp.step = String(ctrl.step);
      inp.value = String(curVal);

      const valEl = document.createElement("span");
      valEl.className = "ls-slider-val";
      valEl.dataset.fxValFor = ctrl.key;
      valEl.textContent = `${curVal}${ctrl.unit}`;

      // One undo step per gesture (the first move of a drag or a key press); the gesture's end counts as a change.
      // Fader moves had no undo, and the project did not count as changed, so autosave skipped them (audit P7.10).
      inp.onchange = function () {
        delete this.dataset.gesture;
        markProjectChanged();
      };
      inp.oninput = function () {
        const nextNum = Number(this.value);
        const first = !this.dataset.gesture;
        this.dataset.gesture = "1";
        valEl.textContent = `${nextNum}${ctrl.unit}`;
        if (ctrl.key === "wetDry") {
          if (first) Engine.pushUndo(state, "Effect Mix");
          slot.wetDry = nextNum;
        } else {
          Engine.updateTrackFxParams(state, track.id, slot.id, { [ctrl.key]: nextNum }, { recordUndo: first });
        }
        pushLiveFxUpdate(track.id, slot);
        if (slot.type === "eq") drawTrackEqCurve(slot.params, slot.enabled === false);
        else if (slot.type === "compressor") drawCompressorCurve(slot.params, slot.enabled === false);
        else drawPluginVisualCanvas(slot, slot.enabled === false);
      };

      row.appendChild(lbl);
      row.appendChild(inp);
      row.appendChild(valEl);
      targetHost.appendChild(row);
    }

    function createSegSwitch(key, options, redrawFn) {
      const wrap = document.createElement("div");
      wrap.className = "ls-seg-switch";
      const cur = Number(slot.params?.[key] ?? def.defaultParams[key] ?? 0);
      options.forEach((opt) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `ls-seg-btn${cur === opt.value ? " is-active" : ""}`;
        btn.textContent = opt.label;
        btn.onclick = () => {
          Engine.updateTrackFxParams(state, track.id, slot.id, { [key]: opt.value }, { recordUndo: true });
          pushLiveFxUpdate(track.id, slot);
          if (redrawFn) redrawFn();
          renderFxEditor(track, slot);
        };
        wrap.appendChild(btn);
      });
      return wrap;
    }

    if (slot.type === "eq") {
      const wrap = document.createElement("div");
      wrap.className = "ls-fx-eq-canvas-wrap";
      const eqCanvas = document.createElement("canvas");
      eqCanvas.id = "lsDawTrackEqCanvas";
      eqCanvas.width = 520;
      eqCanvas.height = 132;
      eqCanvas.style.cursor = "grab";
      eqCanvas.title = "Drag any EQ band node horizontally (Freq) & vertically (Gain); double-click to reset band";
      wrap.appendChild(eqCanvas);
      pane.appendChild(wrap);

      const bandSpecs = [
        { key: "b80", freqKey: "f80", qKey: "q80", onKey: "on1", title: "Low Shelf", defFreq: 80, minF: 30, maxF: 300, hasQ: false },
        { key: "b250", freqKey: "f250", qKey: "q250", onKey: "on2", title: "Low-Mid", defFreq: 250, minF: 80, maxF: 900, hasQ: true },
        { key: "b1k", freqKey: "f1k", qKey: "q1k", onKey: "on3", title: "Mid Bell", defFreq: 1000, minF: 300, maxF: 3500, hasQ: true },
        { key: "b3k5", freqKey: "f3k5", qKey: "q3k5", onKey: "on4", title: "Presence", defFreq: 3500, minF: 1200, maxF: 8000, hasQ: true },
        { key: "b10k", freqKey: "f10k", qKey: "q10k", onKey: "on5", title: "Air Shelf", defFreq: 10000, minF: 4500, maxF: 18000, hasQ: false }
      ];

      let draggingSpec = null;
      eqCanvas.onmousedown = (ev) => {
        const rect = eqCanvas.getBoundingClientRect();
        const xNorm = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
        const freqAtCursor = 20 * Math.pow(18000 / 20, xNorm);
        let best = bandSpecs[0];
        let bestDist = Infinity;
        bandSpecs.forEach((b) => {
          const bf = Number(slot.params[b.freqKey]) || b.defFreq;
          const d = Math.abs(Math.log10(freqAtCursor / bf));
          if (d < bestDist) { bestDist = d; best = b; }
        });
        draggingSpec = best;
        dragUndoPushed = false;
        eqCanvas.style.cursor = "grabbing";
        // Window listeners for this drag only: every redraw of the editor added two that stayed (audit P7.10).
        window.addEventListener("mousemove", onEqDrag);
        window.addEventListener("mouseup", endEqDrag);
      };
      let dragUndoPushed = false;
      function endEqDrag() {
        window.removeEventListener("mousemove", onEqDrag);
        window.removeEventListener("mouseup", endEqDrag);
        if (draggingSpec && dragUndoPushed) markProjectChanged();
        draggingSpec = null;
        if (eqCanvas) eqCanvas.style.cursor = "grab";
      }
      function onEqDrag(ev) {
        if (!draggingSpec || !document.body.contains(eqCanvas)) {
          endEqDrag();
          return;
        }
        const rect = eqCanvas.getBoundingClientRect();
        const xNorm = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
        const yNorm = Math.max(0, Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height)));
        const dbVal = Math.max(-12, Math.min(12, Math.round(((0.5 - yNorm) / 0.38) * 15 * 2) / 2));
        const rawFreq = 20 * Math.pow(18000 / 20, xNorm);
        const clampedFreq = Math.round(Math.max(draggingSpec.minF, Math.min(draggingSpec.maxF, rawFreq)));
        Engine.updateTrackFxParams(state, track.id, slot.id, {
          [draggingSpec.key]: dbVal,
          [draggingSpec.freqKey]: clampedFreq,
          [draggingSpec.onKey]: 1
        }, { recordUndo: !dragUndoPushed });
        dragUndoPushed = true;
        pushLiveFxUpdate(track.id, slot);
        drawTrackEqCurve(slot.params, slot.enabled === false);
        const rGain = pane.querySelector(`input[data-fx-key="${draggingSpec.key}"]`);
        const lGain = pane.querySelector(`span[data-fx-val-for="${draggingSpec.key}"]`);
        if (rGain) rGain.value = String(dbVal);
        if (lGain) lGain.textContent = `${dbVal} dB`;
        const rFreq = pane.querySelector(`input[data-fx-key="${draggingSpec.freqKey}"]`);
        const lFreq = pane.querySelector(`span[data-fx-val-for="${draggingSpec.freqKey}"]`);
        if (rFreq) rFreq.value = String(clampedFreq);
        if (lFreq) lFreq.textContent = `${clampedFreq >= 1000 ? (clampedFreq / 1000).toFixed(1) + "k" : clampedFreq}`;
      }
      eqCanvas.ondblclick = (ev) => {
        const rect = eqCanvas.getBoundingClientRect();
        const xNorm = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
        const freqAtCursor = 20 * Math.pow(18000 / 20, xNorm);
        let best = bandSpecs[0];
        let bestDist = Infinity;
        bandSpecs.forEach((b) => {
          const bf = Number(slot.params[b.freqKey]) || b.defFreq;
          const d = Math.abs(Math.log10(freqAtCursor / bf));
          if (d < bestDist) { bestDist = d; best = b; }
        });
        Engine.updateTrackFxParams(state, track.id, slot.id, { [best.key]: 0 }, { recordUndo: true });
        pushLiveFxUpdate(track.id, slot);
        renderFxEditor(track, slot);
      };

      renderPresetBarForPlugin();

      // HPF / LPF / Phase Topology Bar
      const fBar = document.createElement("div");
      fBar.className = "ls-eq-filter-bar";
      fBar.appendChild(createSegSwitch("linearPhase", [
        { label: "Min-Phase (0ms)", value: 0 },
        { label: "Linear-Phase FIR (5.3ms)", value: 1 }
      ]));
      fBar.appendChild(createSegSwitch("hpfSlope", [
        { label: "12 dB/oct", value: 12 },
        { label: "24 dB/oct", value: 24 }
      ]));
      pane.appendChild(fBar);

      const filterGrid = document.createElement("div");
      filterGrid.className = "ls-plugin-param-grid";
      filterGrid.style.marginBottom = "8px";
      createSliderRow({ key: "hpfHz", label: "Low Cut HPF", min: 20, max: 300, step: 5, unit: " Hz" }, filterGrid, true);
      createSliderRow({ key: "lpfHz", label: "High Cut LPF", min: 2000, max: 20000, step: 250, unit: " Hz" }, filterGrid, true);
      pane.appendChild(filterGrid);

      // 5-Column Parametric Band Strip Cards
      const stripGrid = document.createElement("div");
      stripGrid.className = "ls-eq-band-strip-grid";
      bandSpecs.forEach((b) => {
        const isOn = slot.params[b.onKey] !== 0;
        const card = document.createElement("div");
        card.className = `ls-eq-band-card${isOn ? "" : " is-band-off"}`;

        const cHead = document.createElement("div");
        cHead.className = "ls-eq-band-card-head";
        const cTitle = document.createElement("span");
        cTitle.textContent = b.title;
        const cBtn = document.createElement("button");
        cBtn.type = "button";
        cBtn.className = `ls-btn-mini${isOn ? " is-toggled" : ""}`;
        cBtn.textContent = isOn ? "ON" : "OFF";
        cBtn.onclick = () => {
          Engine.updateTrackFxParams(state, track.id, slot.id, { [b.onKey]: isOn ? 0 : 1 }, { recordUndo: true });
          pushLiveFxUpdate(track.id, slot);
          renderFxEditor(track, slot);
        };
        cHead.appendChild(cTitle);
        cHead.appendChild(cBtn);
        card.appendChild(cHead);

        function addMiniRow(label, key, min, max, step, fmtFn) {
          const r = document.createElement("div");
          r.className = "ls-eq-band-mini-row";
          const l = document.createElement("span");
          l.textContent = label;
          const inp = document.createElement("input");
          inp.type = "range";
          inp.className = "ls-range";
          inp.dataset.fxKey = key;
          inp.min = String(min);
          inp.max = String(max);
          inp.step = String(step);
          const cur = slot.params[key] !== undefined ? Number(slot.params[key]) : (def.defaultParams[key] ?? b.defFreq);
          inp.value = String(cur);
          const v = document.createElement("span");
          v.className = "ls-eq-band-mini-val";
          v.dataset.fxValFor = key;
          v.textContent = fmtFn(cur);
          inp.onchange = function () {
            delete this.dataset.gesture;
            markProjectChanged();
          };
          inp.oninput = function () {
            const num = Number(this.value);
            const first = !this.dataset.gesture;
            this.dataset.gesture = "1";
            v.textContent = fmtFn(num);
            Engine.updateTrackFxParams(state, track.id, slot.id, { [key]: num }, { recordUndo: first });
            pushLiveFxUpdate(track.id, slot);
            drawTrackEqCurve(slot.params, slot.enabled === false);
          };
          r.appendChild(l);
          r.appendChild(inp);
          r.appendChild(v);
          card.appendChild(r);
        }

        addMiniRow("Gain", b.key, -12, 12, 0.5, (n) => `${n} dB`);
        addMiniRow("Freq", b.freqKey, b.minF, b.maxF, b.maxF > 2000 ? 50 : 10, (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`));
        if (b.hasQ) {
          addMiniRow("Q", b.qKey, 0.4, 6.0, 0.1, (n) => `${n.toFixed(1)}`);
        }
        stripGrid.appendChild(card);
      });
      pane.appendChild(stripGrid);
      const wetRowWrap = document.createElement("div");
      wetRowWrap.className = "ls-plugin-param-grid";
      createSliderRow({ key: "wetDry", label: "Plugin Mix", min: 0, max: 100, step: 1, unit: "%" }, wetRowWrap, true);
      pane.appendChild(wetRowWrap);
      drawTrackEqCurve(slot.params, slot.enabled === false);
      return;
    }

    if (slot.type === "compressor") {
      renderPresetBarForPlugin();
      const modeBar = document.createElement("div");
      modeBar.className = "ls-eq-filter-bar";
      modeBar.appendChild(createSegSwitch("peakMode", [
        { label: "RMS Opto/Smooth", value: 0 },
        { label: "Peak Transient", value: 1 }
      ]));
      const grWrap = document.createElement("div");
      grWrap.className = "ls-gr-row";
      grWrap.style.marginTop = "0";
      grWrap.style.flex = "1";
      grWrap.innerHTML = `<span>Gain Red</span><div class="ls-gr-track"><div class="ls-gr-fill" id="lsDawCompGrBar"></div></div><span class="ls-gr-val" id="lsDawCompGrVal">0.0 dB</span>`;
      modeBar.appendChild(grWrap);
      pane.appendChild(modeBar);

      const split = document.createElement("div");
      split.className = "ls-comp-editor-split";
      const curveWrap = document.createElement("div");
      curveWrap.className = "ls-fx-eq-canvas-wrap";
      const compCanvas = document.createElement("canvas");
      compCanvas.id = "lsDawCompCurveCanvas";
      compCanvas.width = 196;
      compCanvas.height = 156;
      curveWrap.appendChild(compCanvas);

      const ctrlStack = document.createElement("div");
      ctrlStack.className = "ls-stack-sm";
      def.controls.filter((c) => c.key !== "peakMode").forEach((c) => createSliderRow(c, ctrlStack, true));
      createSliderRow({ key: "wetDry", label: "Plugin Mix", min: 0, max: 100, step: 1, unit: "%" }, ctrlStack, true);

      split.appendChild(curveWrap);
      split.appendChild(ctrlStack);
      pane.appendChild(split);
      drawCompressorCurve(slot.params, slot.enabled === false);
      return;
    }

    // All other plugins (filter, gate, deesser, reverb, delay, saturation, stereo_width, limiter)
    const visWrap = document.createElement("div");
    visWrap.className = "ls-fx-eq-canvas-wrap";
    const visCanvas = document.createElement("canvas");
    visCanvas.id = "lsDawPluginVisualCanvas";
    visCanvas.width = 520;
    visCanvas.height = 98;
    visWrap.appendChild(visCanvas);
    pane.appendChild(visWrap);

    if (slot.type === "reverb") {
      const irRow = document.createElement("div");
      irRow.className = "ls-fx-preset-row";
      if (Dsp.HALL_IR_PRESETS) {
        Object.keys(Dsp.HALL_IR_PRESETS).forEach((pk) => {
          const pr = Dsp.HALL_IR_PRESETS[pk];
          const b = document.createElement("button");
          b.type = "button";
          b.className = "ls-btn-mini";
          b.textContent = pr.label || pk;
          b.onclick = () => {
            Engine.updateTrackFxParams(state, track.id, slot.id, Object.assign({ preset: pk, customIrName: null, customIrData: null }, pr), { recordUndo: true });
            pushLiveFxUpdate(track.id, slot);
            renderFxEditor(track, slot);
          };
          irRow.appendChild(b);
        });
      }
      const customIrLbl = document.createElement("label");
      customIrLbl.className = "ls-btn-mini ls-btn-upload";
      customIrLbl.textContent = "Load Custom IR (.wav)";
      const customIrInp = document.createElement("input");
      customIrInp.type = "file";
      customIrInp.accept = ".wav,audio/*";
      customIrInp.style.display = "none";
      customIrInp.onchange = async function () {
        const f = this.files && this.files[0];
        if (!f) return;
        try {
          const irBuf = await decodeAudioFile(f);
          const irL = irBuf.getChannelData(0);
          const irR = irBuf.numberOfChannels > 1 ? irBuf.getChannelData(1) : irL;
          Engine.updateTrackFxParams(state, track.id, slot.id, {
            customIrName: f.name,
            customIrData: {
              sampleRate: irBuf.sampleRate,
              left: Array.from(irL.slice(0, Math.min(irL.length, irBuf.sampleRate * 4))),
              right: Array.from(irR.slice(0, Math.min(irR.length, irBuf.sampleRate * 4)))
            }
          });
          pushLiveFxUpdate(track.id, slot);
          renderFxEditor(track, slot);
          setStatusNotice(`Loaded custom convolution IR "${f.name}" onto ${track.name}.`, false);
        } catch (err) {
          setStatusNotice("Could not decode custom IR WAV: " + err.message, true);
        } finally {
          this.value = "";
        }
      };
      customIrLbl.appendChild(customIrInp);
      irRow.appendChild(customIrLbl);
      if (slot.params.customIrName) {
        const clrBtn = document.createElement("button");
        clrBtn.type = "button";
        clrBtn.className = "ls-btn-mini";
        clrBtn.textContent = "Use Synth IR";
        clrBtn.onclick = () => {
          Engine.updateTrackFxParams(state, track.id, slot.id, { customIrName: null, customIrData: null });
          pushLiveFxUpdate(track.id, slot);
          renderFxEditor(track, slot);
        };
        irRow.appendChild(clrBtn);
      }
      pane.appendChild(irRow);
    } else {
      renderPresetBarForPlugin();
    }

    // Distinct mode bars per plugin type
    const hiddenKeys = new Set();
    if (slot.type === "filter") {
      const bar = document.createElement("div");
      bar.className = "ls-eq-filter-bar";
      bar.appendChild(createSegSwitch("slope", [
        { label: "12 dB/oct", value: 12 },
        { label: "24 dB/oct", value: 24 }
      ]));
      pane.appendChild(bar);
      hiddenKeys.add("slope");
    } else if (slot.type === "deesser") {
      const bar = document.createElement("div");
      bar.className = "ls-eq-filter-bar";
      bar.appendChild(createSegSwitch("wideband", [
        { label: "Split-Band Sibilance", value: 0 },
        { label: "Wideband Dynamic", value: 1 }
      ]));
      pane.appendChild(bar);
      hiddenKeys.add("wideband");
    } else if (slot.type === "saturation") {
      const bar = document.createElement("div");
      bar.className = "ls-eq-filter-bar";
      bar.appendChild(createSegSwitch("mode", [
        { label: "Tape Warmth", value: 0 },
        { label: "Tube Triode", value: 1 }
      ]));
      bar.appendChild(createSegSwitch("autoGain", [
        { label: "Auto Level-Match: OFF", value: 0 },
        { label: "Auto Level-Match: ON", value: 1 }
      ]));
      pane.appendChild(bar);
      hiddenKeys.add("mode");
      hiddenKeys.add("autoGain");
    } else if (slot.type === "delay") {
      const bar = document.createElement("div");
      bar.className = "ls-eq-filter-bar";
      bar.appendChild(createSegSwitch("pingPong", [
        { label: "Dual Stereo", value: 0 },
        { label: "Ping-Pong L↔R", value: 1 }
      ]));
      bar.appendChild(createSegSwitch("syncSubdiv", [
        { label: "1/4", value: 0 },
        { label: "1/8", value: 1 },
        { label: "1/8D", value: 2 },
        { label: "1/4T", value: 3 }
      ]));
      pane.appendChild(bar);
      hiddenKeys.add("pingPong");
      hiddenKeys.add("syncSubdiv");
    } else if (slot.type === "limiter") {
      const bar = document.createElement("div");
      bar.className = "ls-eq-filter-bar";
      bar.innerHTML = `<span class="ls-badge-pill ls-badge-blue">4× Oversampled True-Peak</span><div class="ls-gr-row" style="margin-top:0;flex:1;"><span>Limiter GR</span><div class="ls-gr-track"><div class="ls-gr-fill" id="lsDawLimiterGrBar"></div></div><span class="ls-gr-val" id="lsDawLimiterGrVal">0.0 dB</span></div>`;
      pane.appendChild(bar);
    }

    const paramGrid = document.createElement("div");
    paramGrid.className = "ls-plugin-param-grid";
    def.controls
      .filter((c) => !hiddenKeys.has(c.key))
      .forEach((c) => createSliderRow(c, paramGrid, true));
    createSliderRow({ key: "wetDry", label: "Plugin Mix", min: 0, max: 100, step: 1, unit: "%" }, paramGrid, true);
    pane.appendChild(paramGrid);

    drawPluginVisualCanvas(slot, slot.enabled === false);
  }

  function renderFxRack() {
    if (!state || !Engine) return;
    const track = Engine.getTrackById(state, state.selectedTrackId) || state.tracks[0];
    if (!track) return;

    const lbl = $("lsDawFxActiveTrackLabel");
    if (lbl) lbl.textContent = track.name;

    const sel = $("lsDawFxTrackSelect");
    if (sel) {
      sel.innerHTML = "";
      state.tracks.forEach((tr) => {
        const opt = document.createElement("option");
        opt.value = tr.id;
        opt.textContent = `${tr.name} (${(tr.fxRack || []).length} FX)`;
        sel.appendChild(opt);
      });
      if (state.masterTrack) {
        const mOpt = document.createElement("option");
        mOpt.value = "master";
        mOpt.textContent = `Master Bus (${(state.masterTrack.fxRack || []).length} FX)`;
        sel.appendChild(mOpt);
      }
      sel.value = track.id;
    }

    const listEl = $("lsDawFxSlotList");
    if (!listEl) return;
    listEl.innerHTML = "";

    const rack = Array.isArray(track.fxRack) ? track.fxRack : [];
    if (!rack.some((s) => s.id === selectedFxSlotId)) {
      selectedFxSlotId = rack[0] ? rack[0].id : null;
    }

    if (rack.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ls-hero-sub";
      empty.style.padding = "14px";
      empty.textContent = `No effects loaded on ${track.name} yet. Click "+ Add Effect" above.`;
      listEl.appendChild(empty);
      renderFxEditor(track, null);
      return;
    }

    rack.forEach((slot, idx) => {
      const row = document.createElement("div");
      const isSel = slot.id === selectedFxSlotId;
      const isOff = slot.enabled === false;
      row.className = `ls-fx-slot${isSel ? " is-selected" : ""}${isOff ? " is-bypassed" : ""}`;
      row.onclick = (ev) => {
        if (ev.target.closest("button")) return;
        selectedFxSlotId = slot.id;
        renderFxRack();
      };

      const led = document.createElement("button");
      led.type = "button";
      led.className = `ls-fx-led${isOff ? "" : " is-on"}`;
      led.title = isOff ? "Enable effect" : "Bypass effect";
      led.onclick = (ev) => {
        ev.stopPropagation();
        Engine.toggleTrackFx(state, track.id, slot.id);
        pushLiveFxUpdate(track.id, slot);
        renderFxRack();
      };

      const catTags = {
        eq: "EQ",
        filter: "FLT",
        compressor: "DYN",
        gate: "GATE",
        deesser: "DS",
        reverb: "REV",
        delay: "DLY",
        saturation: "SAT",
        stereo_width: "M/S",
        limiter: "LIM"
      };
      const nameEl = document.createElement("div");
      nameEl.className = "ls-fx-slot-name";
      const tagEl = document.createElement("span");
      tagEl.className = "ls-fx-cat-tag";
      tagEl.textContent = catTags[slot.type] || "FX";
      const lblSpan = document.createElement("span");
      lblSpan.textContent = `${idx + 1}. ${slot.name}`;
      nameEl.appendChild(tagEl);
      nameEl.appendChild(lblSpan);

      const btns = document.createElement("div");
      btns.className = "ls-btn-row";
      btns.style.gap = "3px";

      const dupBtn = document.createElement("button");
      dupBtn.type = "button";
      dupBtn.className = "ls-btn-mini";
      dupBtn.textContent = "Dup";
      dupBtn.title = "Duplicate effect slot";
      dupBtn.onclick = (ev) => {
        ev.stopPropagation();
        const cloned = typeof Engine.duplicateTrackFx === "function"
          ? Engine.duplicateTrackFx(state, track.id, slot.id)
          : null;
        if (cloned) {
          selectedFxSlotId = cloned.id;
          if (isPlaying) startPreviewPlayback();
          renderTrackHeaders();
          renderFxRack();
        }
      };

      const upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.className = "ls-btn-mini";
      upBtn.textContent = "↑";
      upBtn.disabled = idx === 0;
      upBtn.onclick = (ev) => {
        ev.stopPropagation();
        if (Engine.moveTrackFx(state, track.id, slot.id, -1)) {
          if (isPlaying) startPreviewPlayback();
          renderFxRack();
        }
      };

      const dnBtn = document.createElement("button");
      dnBtn.type = "button";
      dnBtn.className = "ls-btn-mini";
      dnBtn.textContent = "↓";
      dnBtn.disabled = idx === rack.length - 1;
      dnBtn.onclick = (ev) => {
        ev.stopPropagation();
        if (Engine.moveTrackFx(state, track.id, slot.id, 1)) {
          if (isPlaying) startPreviewPlayback();
          renderFxRack();
        }
      };

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "ls-btn-mini";
      delBtn.textContent = "×";
      delBtn.title = "Remove effect";
      delBtn.onclick = (ev) => {
        ev.stopPropagation();
        if (Engine.removeTrackFx(state, track.id, slot.id)) {
          if (isPlaying) startPreviewPlayback();
          renderTrackHeaders();
          renderFxRack();
        }
      };

      btns.appendChild(dupBtn);
      btns.appendChild(upBtn);
      btns.appendChild(dnBtn);
      btns.appendChild(delBtn);

      row.appendChild(led);
      row.appendChild(nameEl);
      row.appendChild(btns);
      listEl.appendChild(row);
    });

    const activeSlot = rack.find((s) => s.id === selectedFxSlotId) || rack[0];
    renderFxEditor(track, activeSlot);
  }

  /* ================= Clip Inspector & Canvas Renderer ================= */

  function renderClipInspector() {
    const box = $("lsDawInspectorBox");
    if (!box || !state) return;
    const clip = state.clips.find((c) => c.id === selectedClipId);
    if (!clip) {
      box.style.opacity = "0.55";
      return;
    }
    box.style.opacity = "1";
    const gainEl = $("lsDawClipGain");
    const gainVal = $("lsDawClipGainVal");
    const fiEl = $("lsDawClipFadeIn");
    const fiVal = $("lsDawClipFadeInVal");
    const foEl = $("lsDawClipFadeOut");
    const foVal = $("lsDawClipFadeOutVal");
    const xfEl = $("lsDawClipCrossfade");
    const xfVal = $("lsDawClipCrossfadeVal");
    const lblEl = $("lsDawSelectedClipLabel");
    const trimStartEl = $("lsDawTrimStart");
    const trimEndEl = $("lsDawTrimEnd");

    if (lblEl) lblEl.textContent = clip.label;
    if (gainEl) gainEl.value = String(clip.gainDb || 0);
    if (gainVal) gainVal.textContent = `${clip.gainDb || 0} dB`;
    if (fiEl) fiEl.value = String(clip.fadeInSec || 0);
    if (fiVal) fiVal.textContent = `${clip.fadeInSec || 0}s`;
    if (foEl) foEl.value = String(clip.fadeOutSec || 0);
    if (foVal) foVal.textContent = `${clip.fadeOutSec || 0}s`;
    if (xfEl) xfEl.value = String(clip.crossfadePrevSec || 0);
    if (xfVal) xfVal.textContent = `${clip.crossfadePrevSec || 0}s`;
    if (trimStartEl) trimStartEl.value = clip.sourceStart.toFixed(1);
    if (trimEndEl) trimEndEl.value = clip.sourceEnd.toFixed(1);
  }

  function getAutoLaneMeta(laneName, tr) {
    const table = Engine && Engine.AUTOMATION_LANES ? Engine.AUTOMATION_LANES : null;
    const def = table && table[laneName]
      ? table[laneName]
      : { key: laneName, label: laneName, min: 0, max: 180, defaultVal: 100, unit: "" };
    let fallbackVal = def.defaultVal;
    if (tr) {
      if (laneName === "gain") fallbackVal = tr.gain ?? 100;
      else if (laneName === "pan") fallbackVal = tr.pan ?? 0;
    }
    return Object.assign({}, def, { fallbackVal });
  }

  function renderHistoryMenu() {
    const menu = $("lsDawHistoryMenu");
    if (!menu || !Engine || typeof Engine.getHistoryList !== "function") return;
    menu.classList.toggle("ls-is-hidden", !historyMenuOpen);
    if (!historyMenuOpen) return;
    menu.innerHTML = "";
    const hist = Engine.getHistoryList(state);
    if (hist.undoItems.length === 0 && hist.redoItems.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ls-hero-sub";
      empty.style.padding = "6px 8px";
      empty.textContent = "No edit history steps yet.";
      menu.appendChild(empty);
      return;
    }
    hist.redoItems.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ls-daw-history-item is-redo";
      btn.innerHTML = `<span>↷ Redo: ${escapeText(item.label)}</span><span>#${idx + 1}</span>`;
      btn.onclick = () => {
        Engine.jumpToHistoryStep(state, "redo", idx + 1);
        historyMenuOpen = false;
        pushMarkersToStudioBridge();
        if (isPlaying) startPreviewPlayback();
        updateAllDawUi();
      };
      menu.appendChild(btn);
    });
    const revUndo = hist.undoItems.slice().reverse();
    revUndo.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ls-daw-history-item";
      btn.innerHTML = `<span>↶ Undo: ${escapeText(item.label)}</span><span>-${idx + 1}</span>`;
      btn.onclick = () => {
        Engine.jumpToHistoryStep(state, "undo", idx + 1);
        historyMenuOpen = false;
        pushMarkersToStudioBridge();
        if (isPlaying) startPreviewPlayback();
        updateAllDawUi();
      };
      menu.appendChild(btn);
    });
  }

  function drawWaveformChannel(ctx, peaks, clip, srcDuration, clipX, clipY, clipW, clipH, color) {
    if (!peaks || !peaks.max || peaks.max.length === 0 || clipW <= 1) return;
    const totalBuckets = peaks.max.length;
    const startBucket = Math.max(0, Math.floor((clip.sourceStart / srcDuration) * totalBuckets));
    const endBucket = Math.min(totalBuckets, Math.ceil((clip.sourceEnd / srcDuration) * totalBuckets));
    const bucketSpan = Math.max(1, endBucket - startBucket);
    const gainScale = Math.pow(10, (Number(clip.gainDb) || 0) / 20) * waveScale;
    const midY = clipY + clipH / 2;
    const halfH = clipH * 0.43;

    const pxStep = 2;
    const outerColor = colorWithAlpha(color, 0.46);
    const coreColor = colorWithAlpha(color, 0.94);

    for (let px = 0; px < clipW; px += pxStep) {
      const b0 = startBucket + Math.floor((px / clipW) * bucketSpan);
      const b1 = Math.min(endBucket, startBucket + Math.ceil(((px + pxStep) / clipW) * bucketSpan));
      let minV = 0;
      let maxV = 0;
      for (let b = b0; b < b1; b++) {
        if (peaks.max[b] > maxV) maxV = peaks.max[b];
        if (peaks.min[b] < minV) minV = peaks.min[b];
      }
      const ampTop = Math.min(1, maxV * gainScale) * halfH;
      const ampBot = Math.min(1, Math.abs(minV) * gainScale) * halfH;
      const barH = Math.max(1.5, ampTop + ampBot);
      ctx.fillStyle = outerColor;
      ctx.fillRect(clipX + px, midY - ampTop, pxStep - 0.35, barH);
      const coreTop = ampTop * 0.62;
      const coreH = Math.max(1, barH * 0.62);
      ctx.fillStyle = coreColor;
      ctx.fillRect(clipX + px, midY - coreTop, pxStep - 0.35, coreH);
    }
  }

  // The timeline canvas's widest backing store (32767 is the most every browser allows).
  const MAX_TIMELINE_CANVAS_PX = 32000;

  function drawCanvas() {
    const canvas = $("lsDawCanvas");
    const wrap = $("lsDawCanvasWrap");
    if (!canvas || !wrap || !state || !Engine) return;

    const pal = getStudioPalette();
    const layout = Engine.computeTimelineLayout(state.clips);
    const totalDur = Math.max(10, layout.totalDuration);
    const wrapW = Math.max(600, wrap.clientWidth - 2);
    const canvasW = Math.floor(wrapW * zoomLevel);
    const rulerH = 28;
    const laneH = laneHeightPx;
    const laneGap = 4;
    const tracks = state.tracks || [];
    const canvasH = Math.max(226, rulerH + tracks.length * (laneH + laneGap) + 6);

    // Whole device pixels: at 125% scaling the size was fractional, never matched, and the canvas was reallocated
    // on every draw. And never wider than 32000 pixels (the widest canvas every browser takes; at 20x zoom on a 150%
    // screen it was 54000, about 110 MB): past that the timeline is drawn a little softer across, never down
    // (audit P7.8).
    const dpr = window.devicePixelRatio || 1;
    const pxW = Math.round(canvasW * Math.min(dpr, MAX_TIMELINE_CANVAS_PX / canvasW));
    const pxH = Math.round(canvasH * dpr);
    if (canvas.style.width !== `${canvasW}px`) canvas.style.width = `${canvasW}px`;
    if (canvas.style.height !== `${canvasH}px`) canvas.style.height = `${canvasH}px`;
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }

    const ctx = canvas.getContext("2d");
    ctx.setTransform(pxW / canvasW, 0, 0, pxH / canvasH, 0, 0);

    // Dual-theme studio arrangement ground
    ctx.fillStyle = pal.canvasBg;
    ctx.fillRect(0, 0, canvasW, canvasH);

    const pxPerSec = canvasW / totalDur;

    // Horizontal Time Ruler
    ctx.fillStyle = pal.rulerBg;
    ctx.fillRect(0, 0, canvasW, rulerH);
    ctx.strokeStyle = pal.border;
    ctx.beginPath();
    ctx.moveTo(0, rulerH + 0.5);
    ctx.lineTo(canvasW, rulerH + 0.5);
    ctx.stroke();

    // Time / Bar-Beat / Sample ticks + grid
    const cfg = state.timelineConfig || { rulerMode: "time", bpm: 96, beatsPerBar: 4, sampleRate: 48000 };
    let tickStep = 5;
    if (cfg.rulerMode === "bars") {
      const barSec = (60 / Math.max(30, Number(cfg.bpm) || 96)) * Math.max(2, Number(cfg.beatsPerBar) || 4);
      tickStep = barSec;
      while (tickStep * pxPerSec < 48) tickStep *= 2;
    } else {
      if (pxPerSec < 2) tickStep = 120;
      else if (pxPerSec < 5) tickStep = 60;
      else if (pxPerSec < 12) tickStep = 30;
      else if (pxPerSec < 25) tickStep = 10;
    }

    ctx.fillStyle = pal.textSecondary;
    ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    for (let t = 0; t <= totalDur; t += tickStep) {
      const x = Math.round(t * pxPerSec) + 0.5;
      ctx.strokeStyle = pal.grid;
      ctx.beginPath();
      ctx.moveTo(x, rulerH);
      ctx.lineTo(x, canvasH);
      ctx.stroke();

      ctx.strokeStyle = pal.border;
      ctx.beginPath();
      ctx.moveTo(x, rulerH - 9);
      ctx.lineTo(x, rulerH);
      ctx.stroke();
      ctx.fillText(formatTimecode(t, false), x + 4, 17);

      // Minor ruler sub-ticks
      for (let sub = 1; sub <= 3; sub++) {
        const subSec = t + (tickStep * sub) / 4;
        if (subSec >= totalDur) break;
        const sx = Math.round(subSec * pxPerSec) + 0.5;
        ctx.strokeStyle = pal.gridZero;
        ctx.beginPath();
        ctx.moveTo(sx, rulerH - 4);
        ctx.lineTo(sx, rulerH);
        ctx.stroke();
      }
    }

    // Track Lanes
    const laneYById = {};
    tracks.forEach((tr, idx) => {
      const y = rulerH + idx * (laneH + laneGap) + 2;
      laneYById[tr.id] = y;
      const isSelectedLane = state.selectedTrackId === tr.id;
      ctx.fillStyle = isSelectedLane ? pal.laneSelected : (idx % 2 === 0 ? pal.laneA : pal.laneB);
      ctx.fillRect(0, y, canvasW, laneH);

      // Subtle center zero-line & lane boundary
      ctx.strokeStyle = pal.grid;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y + laneH * 0.5) + 0.5);
      ctx.lineTo(canvasW, Math.round(y + laneH * 0.5) + 0.5);
      ctx.stroke();

      ctx.strokeStyle = pal.border;
      ctx.beginPath();
      ctx.moveTo(0, y + laneH + 0.5);
      ctx.lineTo(canvasW, y + laneH + 0.5);
      ctx.stroke();
    });

    if (layout.items.length === 0) {
      const boxW = Math.min(canvasW - 36, 460);
      const boxX = Math.max(18, Math.round((canvasW - boxW) * 0.38));
      const boxY = rulerH + 34;
      ctx.fillStyle = colorWithAlpha(pal.panel, pal.isDark ? 0.85 : 0.92);
      ctx.fillRect(boxX, boxY, boxW, 56);
      ctx.strokeStyle = pal.border;
      ctx.strokeRect(boxX + 0.5, boxY + 0.5, boxW - 1, 55);
      ctx.fillStyle = pal.text;
      ctx.font = "700 12px \"Plus Jakarta Sans\", system-ui, sans-serif";
      ctx.fillText("Multitrack Arrangement Ready", boxX + 14, boxY + 23);
      ctx.fillStyle = pal.textSecondary;
      ctx.font = "500 11px \"Plus Jakarta Sans\", system-ui, sans-serif";
      ctx.fillText("Use Load Recording, Open File, or + Audio on any track header.", boxX + 14, boxY + 41);
    }

    function drawClipBlockInLane(it, laneY, peaks, colorHex) {
      const c = it.clip;
      const src = sourceBuffers[c.sourceId];
      const x = it.timelineStart * pxPerSec;
      const w = Math.max(4, it.duration * pxPerSec);
      const isSel = c.id === selectedClipId || selectedClipIds.has(c.id);
      const hdrH = 18;

      // Clip body: a rounded glass block in the track colour, brighter header band, glowing when selected
      const radius = Math.min(7, w / 3);
      const clipPath = () => {
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") ctx.roundRect(x + 0.5, laneY + 0.5, w - 1, laneH - 1, radius);
        else ctx.rect(x + 0.5, laneY + 0.5, w - 1, laneH - 1);
      };
      const bodyGrad = ctx.createLinearGradient(0, laneY, 0, laneY + laneH);
      bodyGrad.addColorStop(0, colorWithAlpha(colorHex, isSel ? 0.3 : 0.2));
      bodyGrad.addColorStop(1, colorWithAlpha(colorHex, isSel ? 0.13 : 0.06));
      ctx.save();
      clipPath();
      ctx.fillStyle = bodyGrad;
      ctx.fill();
      ctx.clip();
      ctx.fillStyle = colorWithAlpha(colorHex, isSel ? 0.42 : 0.26);
      ctx.fillRect(x, laneY, w, hdrH);
      ctx.fillStyle = colorWithAlpha(colorHex, isSel ? 1 : 0.85);
      ctx.fillRect(x, laneY, w, 2);
      ctx.restore();
      ctx.save();
      if (isSel) {
        ctx.shadowColor = colorWithAlpha(colorHex, 0.75);
        ctx.shadowBlur = 12;
      }
      clipPath();
      ctx.strokeStyle = isSel ? colorWithAlpha(colorHex, 0.95) : colorWithAlpha(colorHex, 0.42);
      ctx.lineWidth = isSel ? 1.6 : 1;
      ctx.stroke();
      ctx.restore();

      if (src && peaks) {
        drawWaveformChannel(ctx, peaks, c, src.duration, x, laneY + hdrH, w, Math.max(18, laneH - hdrH), colorHex);
      }

      const fadeOverlay = colorWithAlpha(pal.canvasBg, 0.52);
      const fiPx = (Number(c.fadeInSec) || 0) * pxPerSec;
      if (fiPx > 2) {
        ctx.fillStyle = fadeOverlay;
        ctx.beginPath();
        ctx.moveTo(x, laneY + hdrH);
        ctx.lineTo(x + fiPx, laneY + hdrH);
        ctx.lineTo(x, laneY + laneH);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = pal.textSecondary;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(x, laneY + laneH);
        ctx.lineTo(x + fiPx, laneY + hdrH);
        ctx.stroke();
      }
      const foPx = (Number(c.fadeOutSec) || 0) * pxPerSec;
      if (foPx > 2) {
        ctx.fillStyle = fadeOverlay;
        ctx.beginPath();
        ctx.moveTo(x + w - foPx, laneY + hdrH);
        ctx.lineTo(x + w, laneY + hdrH);
        ctx.lineTo(x + w, laneY + laneH);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = pal.textSecondary;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(x + w - foPx, laneY + hdrH);
        ctx.lineTo(x + w, laneY + laneH);
        ctx.stroke();
      }

      // Audition corner fade squares & edge trim handles
      if (w >= 16) {
        ctx.fillStyle = isSel ? pal.accent : pal.textMuted;
        ctx.fillRect(x + 1, laneY + laneH - 13, 3, 11);
        ctx.fillRect(x + w - 4, laneY + laneH - 13, 3, 11);
        ctx.fillRect(x + Math.min(w - 8, Math.max(2, fiPx)), laneY + hdrH - 6, 6, 6);
        ctx.fillRect(x + Math.max(2, w - foPx - 6), laneY + hdrH - 6, 6, 6);
      }

      ctx.fillStyle = pal.text;
      ctx.font = "600 11px \"Plus Jakarta Sans\", system-ui, sans-serif";
      const tag = c.gainDb ? `${c.label} (${c.gainDb > 0 ? "+" : ""}${c.gainDb}dB)` : c.label;
      ctx.fillText(tag.slice(0, 34), x + 7, laneY + 13);
    }

    layout.items.forEach((it) => {
      const c = it.clip;
      const src = sourceBuffers[c.sourceId];
      const estW = Math.max(4, it.duration * pxPerSec);
      const p1 = src ? pickPyramidTier(src.pyramid1, src.peaks1, estW) : null;
      const p2 = src ? pickPyramidTier(src.pyramid2, src.peaks2 || src.peaks1, estW) : null;
      if (!c.trackId) {
        const t1 = tracks.find((t) => t.role === "ch1") || tracks[0];
        const t2 = tracks.find((t) => t.role === "ch2") || tracks[1];
        if (t1 && laneYById[t1.id] != null) {
          drawClipBlockInLane(it, laneYById[t1.id], p1, resolveProTrackColor(t1, 0));
        }
        if (t2 && laneYById[t2.id] != null && (!src || src.hasTwoTracks || p2)) {
          drawClipBlockInLane(it, laneYById[t2.id], p2 || p1, resolveProTrackColor(t2, 1));
        }
      } else {
        const targetIdx = tracks.findIndex((t) => t.id === c.trackId);
        const targetTrack = targetIdx >= 0 ? tracks[targetIdx] : null;
        if (targetTrack && laneYById[targetTrack.id] != null) {
          drawClipBlockInLane(it, laneYById[targetTrack.id], p1, resolveProTrackColor(targetTrack, targetIdx));
        }
      }
    });

    // Automation Envelopes Overlay
    if (showAutomation && typeof Engine.evaluateAutomation === "function") {
      tracks.forEach((tr) => {
        const laneY = laneYById[tr.id];
        if (laneY == null) return;
        const pts = (tr.automation && tr.automation[activeAutoLane]) || [];
        const meta = getAutoLaneMeta(activeAutoLane, tr);
        const span = Math.max(1e-6, meta.max - meta.min);
        const valToY = (val) => {
          const norm = (Number(val) - meta.min) / span;
          return laneY + laneH - 8 - Math.max(0, Math.min(1, norm)) * (laneH - 16);
        };
        const segCount = 120;
        ctx.save();
        ctx.strokeStyle = pal.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let i = 0; i <= segCount; i++) {
          const t = (i / segCount) * totalDur;
          const v = Engine.evaluateAutomation(pts, t, meta.fallbackVal);
          const sx = t * pxPerSec;
          const sy = valToY(v);
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        }
        ctx.stroke();
        ctx.restore();
        pts.forEach((pt) => {
          const px = (pt.timeSec ?? 0) * pxPerSec;
          const py = valToY(pt.value);
          ctx.beginPath();
          ctx.arc(px, py, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = pal.accent;
          ctx.fill();
          ctx.strokeStyle = pal.canvasBg;
          ctx.lineWidth = 1.4;
          ctx.stroke();
        });
      });
    }

    // Loop Region Bracket
    const loopReg = state.loopRegion || {};
    if (loopReg.enabled && loopReg.endSec > loopReg.startSec + 0.05) {
      const lx0 = loopReg.startSec * pxPerSec;
      const lw = Math.max(4, (loopReg.endSec - loopReg.startSec) * pxPerSec);
      ctx.fillStyle = colorWithAlpha(pal.success, 0.28);
      ctx.fillRect(lx0, 0, lw, 8);
      ctx.strokeStyle = pal.success;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(lx0, 0.5, lw, 7);
    }

    // Selection overlay
    if (selectionStart != null && selectionEnd != null && Math.abs(selectionEnd - selectionStart) > 0.05) {
      const s0 = Math.min(selectionStart, selectionEnd) * pxPerSec;
      const sw = Math.abs(selectionEnd - selectionStart) * pxPerSec;
      ctx.fillStyle = colorWithAlpha(pal.accent, 0.2);
      ctx.fillRect(s0, rulerH, sw, canvasH - rulerH);
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 1.2;
      ctx.strokeRect(s0, rulerH, sw, canvasH - rulerH);
    }

    // Markers on ruler
    state.markers.forEach((m) => {
      const mx = m.start_seconds * pxPerSec;
      ctx.strokeStyle = pal.success;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(mx, 0);
      ctx.lineTo(mx, canvasH);
      ctx.stroke();

      ctx.fillStyle = pal.success;
      ctx.fillRect(mx, 2, Math.min(114, Math.max(36, m.bhajan_title.length * 6.5)), 15);
      ctx.fillStyle = "#ffffff";
      ctx.font = "700 10px \"Plus Jakarta Sans\", system-ui, sans-serif";
      ctx.fillText(m.bhajan_title.slice(0, 16), mx + 4, 13);
    });

    // Live multitrack recording overlays on armed track lanes
    if (isRecording && recSession && recSession.tracks) {
      for (let ti = 0; ti < tracks.length; ti++) {
        const rec = recSession.tracks.get(tracks[ti].id);
        if (!rec) continue;
        const laneY = rulerH + ti * (laneH + laneGap) + 4;
        const laneInnerH = laneH - 8;
        const rx0 = recSession.startTimelineSec * pxPerSec;
        const rx1 = Math.max(rx0 + 4, playheadSec * pxPerSec);
        const rw = rx1 - rx0;
        ctx.fillStyle = colorWithAlpha(pal.danger, 0.24);
        ctx.fillRect(rx0, laneY, rw, laneInnerH);
        ctx.strokeStyle = pal.danger;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(rx0 + 0.5, laneY + 0.5, Math.max(1, rw - 1), laneInnerH - 1);

        if (rec.livePeaks && rec.livePeaks.length > 0 && rw > 6) {
          const midY = laneY + laneInnerH * 0.5;
          const halfH = laneInnerH * 0.42;
          ctx.fillStyle = pal.danger;
          const pkLen = rec.livePeaks.length;
          for (let px = 0; px < rw; px += 2) {
            const pIdx = Math.min(pkLen - 1, Math.floor((px / rw) * pkLen));
            const mag = Math.max(0.04, rec.livePeaks[pIdx]) * halfH;
            ctx.fillRect(rx0 + px, midY - mag, 1.5, mag * 2);
          }
        }
      }
    }

    // Razor tool hover guide line
    if (activeTool === "razor" && razorHoverSec != null) {
      const rx = razorHoverSec * pxPerSec;
      ctx.save();
      ctx.strokeStyle = razorHoverAll ? pal.warn : pal.accent;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(rx, rulerH);
      ctx.lineTo(rx, canvasH);
      ctx.stroke();
      ctx.restore();
    }

    // Playhead (CTI): a glowing gold line with its head on the ruler, an element over the canvas (placePlayhead).
    timelineGeom = { w: canvasW, h: canvasH, totalDur };
    placePlayhead();

    lastNavigatorDrawAt = performance.now();
    drawNavigatorCanvas();
  }

  function renderRightTrackInspector() {
    const insp = $("lsDawRightInspector");
    if (!insp || !state || !Engine) return;
    const tr = Engine.getTrackById(state, state.selectedTrackId) || state.tracks[0];
    if (!tr) return;
    const isMaster = tr.role === "master" || tr.id === "master";

    document.querySelectorAll("[data-daw-sel-trk]").forEach((btn) => {
      btn.classList.toggle("is-toggled", btn.dataset.dawSelTrk === tr.id);
    });
    document.querySelectorAll("[data-daw-insp-tab]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.dawInspTab === activeInspTab);
    });

    const badge = $("lsDawInspChannelBadge");
    const title = $("lsDawInspChannelTitle");
    if (badge) {
      badge.textContent = isMaster ? "MASTER" : (tr.role === "ch2" ? "CH 2" : "CH 1");
    }
    if (title) {
      title.textContent = tr.name || (isMaster ? "Master Bus" : "Channel");
    }

    const inputRow = $("lsDawInspInputRow");
    const monRow = $("lsDawInspMonitorRow");
    const panRow = $("lsDawInspPanRow");
    if (inputRow) inputRow.classList.toggle("ls-is-hidden", isMaster || activeInspTab === "fx");
    if (monRow) monRow.classList.toggle("ls-is-hidden", isMaster || activeInspTab === "fx");
    if (panRow) panRow.classList.toggle("ls-is-hidden", isMaster || activeInspTab === "fx");

    const inpSel = $("lsDawInspInputSelect");
    if (inpSel && !isMaster) {
      const catalog =
        window.LiveStudioBridge && typeof window.LiveStudioBridge.getInputChannelCatalog === "function"
          ? window.LiveStudioBridge.getInputChannelCatalog()
          : [];
      inpSel.innerHTML = "";
      const nOpt = document.createElement("option");
      nOpt.value = "none";
      nOpt.textContent = catalog.length === 0 ? "None (Standby)" : "None";
      inpSel.appendChild(nOpt);
      catalog.forEach((c) => {
        const o = document.createElement("option");
        o.value = c.id;
        o.textContent = c.label;
        inpSel.appendChild(o);
      });
      inpSel.value = catalog.some((c) => String(c.id) === String(tr.inputSource)) ? String(tr.inputSource) : "none";
      inpSel.onchange = function () {
        Engine.updateTrackProps(state, tr.id, { inputSource: this.value });
        renderTrackHeaders();
        syncDawHardwareFeedState();
      };
    }

    const monOffBtn = $("lsDawInspMonOffBtn");
    const monInBtn = $("lsDawInspMonInBtn");
    if (monOffBtn && monInBtn && !isMaster) {
      monOffBtn.classList.toggle("is-active", !tr.inputMonitor);
      monInBtn.classList.toggle("is-active", Boolean(tr.inputMonitor));
      monOffBtn.onclick = () => {
        Engine.updateTrackProps(state, tr.id, { inputMonitor: false });
        renderTrackHeaders();
        renderRightTrackInspector();
        syncDawHardwareFeedState();
      };
      monInBtn.onclick = () => {
        Engine.updateTrackProps(state, tr.id, { inputMonitor: true });
        renderTrackHeaders();
        renderRightTrackInspector();
        syncDawHardwareFeedState();
      };
    }

    const gainSlider = $("lsDawInspGainRange");
    const gainVal = $("lsDawInspGainVal");
    if (gainSlider) {
      gainSlider.value = String(tr.gain ?? 100);
      if (gainVal) gainVal.textContent = formatGainDb(tr.gain ?? 100);
      gainSlider.oninput = function () {
        Engine.updateTrackProps(state, tr.id, { gain: Number(this.value) });
        if (gainVal) gainVal.textContent = formatGainDb(tr.gain);
        renderTrackHeaders();
        syncLivePreviewTracks();
        syncDawMonitorParams();
      };
    }

    const panSlider = $("lsDawInspPanRange");
    const panVal = $("lsDawInspPanVal");
    if (panSlider && !isMaster) {
      const fmtPan = (p) => (p === 0 ? "C" : p > 0 ? `${p}R` : `${Math.abs(p)}L`);
      panSlider.value = String(tr.pan ?? 0);
      if (panVal) panVal.textContent = fmtPan(Number(tr.pan || 0));
      panSlider.oninput = function () {
        Engine.updateTrackProps(state, tr.id, { pan: Number(this.value) });
        if (panVal) panVal.textContent = fmtPan(tr.pan);
        renderTrackHeaders();
        syncLivePreviewTracks();
        syncDawMonitorParams();
      };
    }

    const fxList = $("lsDawInspFxSummaryList");
    if (fxList) {
      fxList.innerHTML = "";
      const rack = tr.fxRack || [];
      if (rack.length === 0) {
        fxList.innerHTML = `<div class="ls-au-empty-note">No FX inserted on ${escapeText(tr.name)}.</div>`;
      } else {
        rack.forEach((slot) => {
          const isOn = slot.enabled !== false;
          const row = document.createElement("div");
          row.className = `ls-insp-fx-row${isOn ? "" : " is-bypassed"}`;
          const lbl = document.createElement("span");
          lbl.textContent = slot.label || slot.type;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = `ls-btn-mini${isOn ? " is-toggled" : ""}`;
          btn.textContent = isOn ? "ON" : "OFF";
          btn.onclick = () => {
            Engine.toggleTrackFx(state, tr.id, slot.id);
            updateAllDawUi();
          };
          row.appendChild(lbl);
          row.appendChild(btn);
          fxList.appendChild(row);
        });
      }
    }
  }

  function updateAllDawUi() {
    if (!state || !Engine) return;
    scheduleAutosave();
    refreshEnginePreview();
    // Suggested markers (found from the gaps) wait for the user's confirmation.
    const confirmBtn = $("lsDawConfirmMarkersBtn");
    if (confirmBtn) {
      const n = (state.markers || []).filter((m) => m.suggested).length;
      confirmBtn.style.display = n > 0 ? "" : "none";
      confirmBtn.title = `Accept the ${n} suggested bhajan marker${n === 1 ? "" : "s"} (found from the gaps between bhajans) after checking where they start`;
    }
    const layout = Engine.computeTimelineLayout(state.clips);
    playheadSec = Math.min(playheadSec, layout.totalDuration || 0);
    updateTransportReadout(layout.totalDuration);
    syncRangeDigits();
    renderTrackHeaders();
    renderMediaBin();
    if (activeCenterMode === "mixer") renderMixerConsole();
    renderFxRack();
    renderClipInspector();
    renderRightTrackInspector();
    drawCanvas();

    const selLabel = $("lsDawSelectionLabel");
    if (selLabel) {
      if (selectionStart != null && selectionEnd != null && Math.abs(selectionEnd - selectionStart) >= 0.1) {
        const a = Math.min(selectionStart, selectionEnd);
        const b = Math.max(selectionStart, selectionEnd);
        selLabel.textContent = `Selected: ${formatTimecode(a, false)} – ${formatTimecode(b, false)} (${(b - a).toFixed(1)}s)`;
      } else {
        selLabel.textContent = showAutomation
          ? `Automation Lane: ${activeAutoLane.toUpperCase()} (Click track lane to add point, Alt+Click to remove)`
          : "Drag on waveform to select range to cut";
      }
    }

    if ($("lsDawLoopBtn")) {
      $("lsDawLoopBtn").classList.toggle("is-toggled", Boolean(state.loopRegion && state.loopRegion.enabled));
    }
    if ($("lsDawSnapBtn")) {
      $("lsDawSnapBtn").classList.toggle("is-toggled", snapEnabled);
    }
    if ($("lsDawAutoToggleBtn")) {
      $("lsDawAutoToggleBtn").classList.toggle("is-toggled", showAutomation);
    }
    if ($("lsDawAutoLaneSelect")) {
      $("lsDawAutoLaneSelect").style.display = showAutomation ? "inline-block" : "none";
      $("lsDawAutoLaneSelect").value = activeAutoLane;
    }
    if ($("lsDawAutoClearBtn")) {
      $("lsDawAutoClearBtn").style.display = showAutomation ? "inline-flex" : "none";
    }
    if ($("lsDawRulerModeSelect") && state.timelineConfig) {
      $("lsDawRulerModeSelect").value = state.timelineConfig.rulerMode || "time";
    }
    if ($("lsDawBpmInput") && state.timelineConfig) {
      $("lsDawBpmInput").value = String(state.timelineConfig.bpm || 96);
    }
    if ($("lsDawWaveScaleBtn")) {
      $("lsDawWaveScaleBtn").textContent = `Wave ×${waveScale}`;
    }
    if (historyMenuOpen) renderHistoryMenu();
    if ($("lsDawDeleteTrackBtn")) {
      $("lsDawDeleteTrackBtn").disabled = !state.tracks || state.tracks.length <= 1 || state.selectedTrackId === "master";
    }
    if ($("lsDawUndoBtn")) $("lsDawUndoBtn").disabled = state.undoStack.length === 0;
    if ($("lsDawRedoBtn")) $("lsDawRedoBtn").disabled = state.redoStack.length === 0;
    if ($("lsDawMasterTrimInput") && state.masterTrack) {
      const mTrim = Number(state.masterTrack.inputTrimDb) || 0;
      $("lsDawMasterTrimInput").value = String(mTrim);
      if ($("lsDawMasterTrimVal")) $("lsDawMasterTrimVal").textContent = `${mTrim > 0 ? "+" : ""}${mTrim} dB`;
    }
    if ($("lsDawAnalyzeMixBtn")) $("lsDawAnalyzeMixBtn").disabled = state.clips.length === 0 || isRendering;
    if ($("lsDawRenderBtn")) $("lsDawRenderBtn").disabled = state.clips.length === 0 || isRendering;
  }

  function resolveMasterDeliveryTargets() {
    const sel = $("lsDawLufsSelect")?.value || "-14";
    if (sel === "off") {
      return { targetLufs: null, ceilingDb: -1.0, modeLabel: "Off (Ceiling Safety)" };
    }
    if (sel === "custom") {
      const t = Number($("lsDawCustomLufsInput")?.value ?? -14);
      const c = Number($("lsDawCustomCeilingInput")?.value ?? -1.0);
      return {
        targetLufs: Number.isFinite(t) ? Math.max(-28, Math.min(-6, t)) : -14,
        ceilingDb: Number.isFinite(c) ? Math.max(-4, Math.min(-0.1, c)) : -1.0,
        modeLabel: `Custom (${t} LUFS)`
      };
    }
    const num = Number(sel);
    return {
      targetLufs: Number.isFinite(num) ? num : -14,
      ceilingDb: -1.0,
      modeLabel: `${num} LUFS`
    };
  }

  function renderLoudnessReportCard(stats, extras = {}) {
    const card = $("lsDawLoudnessReportCard");
    const pill = $("lsDawLoudnessReport");
    const fmtDb = (v, unit) => (Number.isFinite(v) ? `${v.toFixed(1)} ${unit}` : `−∞ ${unit}`);
    if (pill && stats && Number.isFinite(stats.integratedLufs)) {
      const prefix = extras.isPreAnalysis ? "Measured" : (extras.targetLufs == null ? "Ceiling Safe" : "Mastered");
      const gainStr = extras.appliedGainDb ? ` (${extras.appliedGainDb >= 0 ? "+" : ""}${extras.appliedGainDb.toFixed(1)} dB)` : "";
      pill.textContent = `${prefix}: ${stats.integratedLufs.toFixed(1)} LUFS · LRA ${(stats.loudnessRangeLu || 0).toFixed(1)} LU · TP ${stats.truePeakDb.toFixed(1)} dBTP${gainStr}`;
      pill.style.display = "inline-flex";
    }
    if (!card || !stats) return;
    const cells = [
      { lbl: "Integrated", val: fmtDb(stats.integratedLufs, "LUFS") },
      { lbl: "Short-Term Max", val: fmtDb(stats.shortTermMaxLufs, "LUFS") },
      { lbl: "Momentary Max", val: fmtDb(stats.momentaryMaxLufs, "LUFS") },
      { lbl: "Loudness Range", val: `${(stats.loudnessRangeLu || 0).toFixed(1)} LU` },
      { lbl: "Sample Peak", val: fmtDb(stats.samplePeakDb, "dBFS") },
      { lbl: "True Peak (4×)", val: fmtDb(stats.truePeakDb, "dBTP") },
      { lbl: "RMS Level", val: fmtDb(stats.rmsDb, "dBFS") }
    ];
    const gridHtml = cells.map((c) => (
      `<div class="ls-loudness-metric-cell"><div class="ls-loudness-metric-lbl">${c.lbl}</div><div class="ls-loudness-metric-val">${c.val}</div></div>`
    )).join("");
    const advisoryText = extras.advisory || "";
    const isWarn = Boolean(extras.gainCapped || extras.excessiveLimitingWarning);
    card.innerHTML = `<div class="ls-loudness-metrics-grid">${gridHtml}</div>${advisoryText ? `<div class="ls-loudness-advisory${isWarn ? " is-warn" : ""}">${advisoryText}</div>` : ""}`;
    card.style.display = "block";
  }

  /**
   * Dedicated chunked overlap-save offline timeline renderer preserving plugin tails, automation,
   * fades, channel alignment, and bounded RAM across long sessions.
   */
  // Exports and loudness analysis go through LiveStreamMasterStream (rendered in pieces, never held whole)
  // whenever the mix engine can render the project. localStorage.bpDawWholeBufferExport = "1" forces the
  // older whole-buffer path (same result; needs memory for the whole mix several times over).
  function canStreamMaster(sampleRate) {
    return Boolean(MasterStream && MixEngine && mixEngineBlockers(sampleRate).length === 0 &&
      window.localStorage.getItem("bpDawWholeBufferExport") !== "1");
  }

  // ---- The export on several cores (Phase 10) --------------------------------------------------------
  // Tracks whose stems a worker can read from their files go to workers (LiveStreamParallelMix); the mix is
  // bit for bit the same. localStorage.bpDawSerialExport = "1" keeps the export on one core.
  const MIX_WORKER_VERSION = "1.0";

  // A source channel as a worker can open it: the file it was decoded from, if the DAW's own decoder made it.
  function workerSourceFile(audio, file) {
    if (!audio || !file) return null;
    if (!(audio.compact || directWavBuffers.has(audio))) return null;
    const expectFrames = audio.length;
    if (file.lazy && file.bridgeRef) {
      const ref = file.bridgeRef;
      return { kind: "bridge", path: ref.path, start: ref.start, end: ref.end, name: ref.name, lastModified: ref.lastModified, expectFrames };
    }
    if (typeof Blob !== "undefined" && file instanceof Blob) return { kind: "file", file, name: file.name, expectFrames };
    return null;
  }

  function workerSourceFiles(srcId) {
    const s = sourceBuffers[srcId];
    if (!s || !s.files) return null;
    const out = { hasTwoTracks: Boolean(s.hasTwoTracks), ch1: null, ch2: null, stereo: null };
    for (const k of ["ch1", "ch2", "stereo"]) {
      if (!s[k]) continue;
      const d = workerSourceFile(s[k], s.files[k]);
      if (!d) return null;
      out[k] = d;
    }
    return out;
  }

  // The page's own engine scripts, so a worker runs exactly the code the page runs.
  function mixWorkerScripts() {
    const names = [
      "live-stream-dsp.js", "live-stream-schema.js", "live-stream-daw-engine.js", "live-stream-fx-core.js",
      "live-stream-mixer.js", "live-stream-mix-engine.js", "live-stream-daw-media.js", "live-stream-paged-pcm.js",
      "live-stream-parallel-mix.js", "live-stream-bridge-storage.js"
    ];
    const tags = Array.from(document.querySelectorAll("script[src]"));
    return names.map((n) => {
      const tag = tags.find((t) => t.src.split("?")[0].endsWith(`/${n}`));
      if (!tag) throw new Error(`The page does not load ${n}.`);
      return tag.src;
    });
  }

  async function startMixWorker(initMsg) {
    const worker = new Worker(`/js/live-stream-mix-worker.js?v=${MIX_WORKER_VERSION}`);
    const pending = new Map();
    let nextId = 1;
    let broken = null;
    const workerError = (message) => {
      const err = new Error(message);
      err.code = "export_worker";
      return err;
    };
    const failAll = (err) => {
      broken = broken || err;
      pending.forEach((p) => p.reject(broken));
      pending.clear();
    };
    worker.onmessage = (ev) => {
      const d = ev.data || {};
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.ok) p.resolve(d.reply);
      else p.reject(workerError(d.error || "An export worker failed."));
    };
    worker.onerror = (ev) => {
      if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
      failAll(workerError(`An export worker stopped: ${(ev && ev.message) || "error"}`));
    };
    const call = (msg, transfer) => (broken ? Promise.reject(broken) : new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, msg }, transfer || []);
    }));
    try {
      await call(Object.assign({ scripts: mixWorkerScripts() }, initMsg));
    } catch (err) {
      worker.terminate();
      throw err;
    }
    return {
      call,
      terminate() {
        failAll(workerError("The export worker was stopped."));
        worker.terminate();
      }
    };
  }

  // How this export would use the laptop's cores (null: one core).
  function parallelPlanFor(snap, sampleRate, frozen, prefix) {
    if (!ParallelMix || typeof Worker !== "function") return null;
    try {
      if (window.localStorage.getItem("bpDawSerialExport") === "1") return null;
    } catch (_) { }
    const cores = Number(navigator.hardwareConcurrency) || 4;
    const maxWorkers = Math.max(0, Math.min(6, cores - 2));
    try {
      return ParallelMix.planParallel(snap, { sampleRate, frozen, prefix, sources: sourceBuffers, fileOf: workerSourceFiles, maxWorkers });
    } catch (err) {
      console.warn("[DAW] Export stays on one core:", err);
      return null;
    }
  }

  // Before an export with VST3 slots: every plugin is loaded once in the bridge. One that cannot be loaded is
  // left out only if the user agrees (as before), never silently.
  async function preflightVst3(slots) {
    const link = window.LiveStudioBridgeLink ? window.LiveStudioBridgeLink.storage() : null;
    const client = link ? Vst3.createVst3Client(link) : null;
    const failed = [];
    for (const { slot } of slots) {
      try {
        if (!client) throw new Error("The audio bridge is not connected.");
        if (!slot.plugin || !slot.plugin.path) throw new Error("No plugin chosen for this slot.");
        await client.describe(slot.plugin);
      } catch (err) {
        failed.push({ slotId: slot.id, name: (slot.plugin && slot.plugin.name) || slot.name || "VST3", error: err && err.message ? err.message : String(err) });
      }
    }
    if (failed.length) {
      const list = failed.map((f) => `${f.name}: ${f.error}`).join("; ");
      if (!(await UiKit.confirmInPage(`These VST3 effects could not be loaded and would be left out of the file:\n\n${list}\n\nExport without them?`, {
        title: "Export without these effects?",
        okLabel: "Export without them"
      }))) {
        throw new Error("Export cancelled: VST3 effects were not available.");
      }
      setStatusNotice(`VST3 bypassed (${list})`, true);
    }
    return { client, bypass: new Set(failed.map((f) => f.slotId)) };
  }

  // A fresh renderer per pass over a copy of the project taken now, so an edit made during a long export
  // cannot make the second pass differ from the first. VST3 slots stream through the bridge in step with the
  // mix (LiveStreamVst3.createStreamedExternalFx), and tracks a worker can render go to other cores.
  async function masterRendererFactory(layout, sampleRate, options) {
    const frames = projectRenderFrames(layout, sampleRate);
    let snap = state;
    try {
      snap = structuredClone(Object.assign({}, state, { undoStack: [], redoStack: [] }));
    } catch (_) {
      snap = state;
    }
    const frozen = frozenForEngine();
    const vstSlots = Vst3 ? Vst3.listExternalSlots(snap, frozen) : [];
    const vst = vstSlots.length ? await preflightVst3(vstSlots) : null;
    // where each VST3 strip's rack resumes, for planning (the streamed audio itself is made per pass)
    const vstShape = {};
    vstSlots.forEach(({ stripId, slotIndex }) => { vstShape[stripId] = { audio: null, slots: slotIndex + 1 }; });
    lastRenderUsedMixEngine = true;
    const plan = options && options.serial ? null : parallelPlanFor(snap, sampleRate, frozen, vstShape);
    lastExportCores = plan ? plan.workers + 1 : 1;
    const make = () => {
      const streamed = vst
        ? Vst3.createStreamedExternalFx({ state: snap, sources: sourceBuffers, sampleRate, frozen, frames, client: vst.client, bypass: vst.bypass })
        : null;
      const prefix = streamed ? streamed.prefix : {};
      const base = plan
        ? ParallelMix.createParallelRenderer({ state: snap, sources: sourceBuffers, sampleRate, frozen, prefix, plan, startStage: startMixWorker })
        : MixEngine.createMixRenderer({ state: snap, sources: sourceBuffers, sampleRate, frozen, prefix });
      if (!streamed) return base;
      return {
        sampleRate: base.sampleRate,
        blockSize: base.blockSize,
        seek: (f) => base.seek(f),
        async prepare(n) {
          await streamed.prepare(base, n);
          if (base.prepare) await base.prepare(n);
        },
        renderInto: (dl, dr, off, n) => base.renderInto(dl, dr, off, n),
        engineEndFor: (n) => base.engineEndFor(n),
        stripLag: (id) => base.stripLag(id),
        get enginePosition() { return base.enginePosition; },
        get latency() { return base.latency; },
        get totalFrames() { return base.totalFrames; },
        get unrendered() { return base.unrendered; },
        dispose() {
          streamed.close().catch(() => { });
          if (base.dispose) base.dispose();
        }
      };
    };
    make.parallel = plan || null;
    return make;
  }

  // The loudness of the whole mix, rendered in pieces (LiveStreamDsp.createLoudnessMeter).
  async function measureMixLoudnessStreamed(layout, totalRenderDur, sampleRate, onProgress) {
    const make = await masterRendererFactory(layout, sampleRate);
    const r = make();
    try {
      r.seek(0);
      const N = Math.ceil(totalRenderDur * sampleRate);
      const CH = sampleRate * 4;
      const L = new Float32Array(CH);
      const R = new Float32Array(CH);
      const meter = Dsp.createLoudnessMeter(sampleRate);
      for (let done = 0; done < N; done += CH) {
        const n = Math.min(CH, N - done);
        if (r.prepare) await r.prepare(n); // workers and streamed VST3 slots fill ahead
        r.renderInto(L, R, 0, n);
        meter.push(L.subarray(0, n), R.subarray(0, n));
        if (typeof onProgress === "function") onProgress((done + n) / N);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return meter.result();
    } finally {
      if (r.dispose) r.dispose();
    }
  }

  // Pass 1 of an export keeps the mix in a temporary file in the session folder (on the SSD: 23 MB per
  // stereo minute), so pass 2 reads it back instead of rendering every effect again. Deleted afterwards.
  const RENDER_CACHE_NAME = "bp-render-cache.f32";
  async function openRenderCache() {
    const rec = window.LiveStudioRecorder;
    if (!rec || typeof rec.openArtifactWriter !== "function") return null;
    if (typeof rec.removeArtifactFile === "function") await rec.removeArtifactFile(RENDER_CACHE_NAME);
    const writer = await rec.openArtifactWriter(RENDER_CACHE_NAME).catch(() => null);
    if (!writer) return null;
    let inter = new Float32Array(0);
    let closed = false;
    return {
      async write(L, R) {
        const n = L.length;
        if (inter.length < 2 * n) inter = new Float32Array(2 * n);
        for (let i = 0; i < n; i += 1) {
          inter[2 * i] = L[i];
          inter[2 * i + 1] = R[i];
        }
        await writer.write(new Uint8Array(inter.buffer, 0, 8 * n).slice());
      },
      async finish() {
        const file = await writer.close();
        closed = true;
        return {
          async read(start, frames) {
            const raw = new Float32Array(await file.slice(start * 8, (start + frames) * 8).arrayBuffer());
            if (raw.length < 2 * frames) throw new Error("The export's temporary file ended early.");
            const left = new Float32Array(frames);
            const right = new Float32Array(frames);
            for (let i = 0; i < frames; i += 1) {
              left[i] = raw[2 * i];
              right[i] = raw[2 * i + 1];
            }
            return { left, right };
          }
        };
      },
      async dispose() {
        if (!closed) await writer.abort();
        if (typeof rec.removeArtifactFile === "function") await rec.removeArtifactFile(RENDER_CACHE_NAME);
      }
    };
  }

  // ==================== Finish Session (Phase 8) ====================
  // The session journal (LiveStudioRecorder.sessionJournal), export formats and their sinks, the quality
  // gate, suggested markers and the live stream copy as a reference. Logic lives in the modules named at
  // the top of this file; this is the glue to the DAW's state and screens.

  function projectRevision() {
    return (state && Number(state.revision)) || 0;
  }

  // An edit made without an undo step of its own (the rest of a gesture) still counts as a change: autosave and
  // the leave guard go by the revision (audit P7.10).
  function markProjectChanged() {
    if (state) state.revision = (Number(state.revision) || 0) + 1;
  }

  function openSessionKey() {
    const rec = window.LiveStudioRecorder;
    const open = rec && typeof rec.getOpenSession === "function" ? rec.getOpenSession() : null;
    return open ? `${open.sessionDate}/${open.sessionUid}` : null;
  }

  function scheduleAutosave() {
    if (projectRevision() === savedRevision) return;
    const key = openSessionKey();
    if (!key) return; // no session folder: the project is saved with Save / Render
    clearTimeout(autosaveTimer);
    autosaveKey = key;
    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      autosaveNow().catch(() => { });
    }, AUTOSAVE_DELAY_MS);
  }

  // Writes daw-project.json into the open session's folder. Never into another session: the pending save
  // is dropped if a different session was opened meanwhile.
  async function autosaveNow() {
    const rec = window.LiveStudioRecorder;
    const open = rec && typeof rec.getOpenSession === "function" ? rec.getOpenSession() : null;
    if (!open || `${open.sessionDate}/${open.sessionUid}` !== autosaveKey) return false;
    if (!state || !Array.isArray(state.clips) || state.clips.length === 0 || !Engine || typeof Engine.exportProjectManifest !== "function") return false;
    if (isRendering) {
      scheduleAutosave();
      return false;
    }
    const rev = projectRevision();
    if (rev === savedRevision) return true;
    const manifest = Engine.exportProjectManifest(state, Object.assign({}, lastProjectMeta || {}, {
      sessionDate: open.sessionDate,
      projectUid: open.sessionUid
    }));
    manifest.revision = rev;
    manifest.autosavedAt = new Date().toISOString();
    const ok = await rec.saveArtifactFile(DAW_PROJECT_FILENAME, JSON.stringify(manifest, null, 2)).catch(() => false);
    if (ok && openSessionKey() === autosaveKey) savedRevision = Math.max(savedRevision, rev);
    return ok;
  }

  // Before another session opens: the current one's edits go to its own folder first.
  async function flushAutosave() {
    if (!autosaveTimer) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    await autosaveNow().catch(() => false);
  }

  async function sessionJournalStore(meta) {
    const rec = window.LiveStudioRecorder;
    if (!Journal || !rec || typeof rec.sessionJournal !== "function") return null;
    try {
      return await rec.sessionJournal(meta || {});
    } catch (_) {
      return null;
    }
  }

  // AAC and Opus come from the browser's encoders: options this browser cannot make are disabled.
  async function probeExportFormats() {
    const sel = $("lsDawExportFormatSelect");
    if (!sel || !ExportSinks || !FinishSession) return null;
    const probe = await ExportSinks.probeEncoders().catch(() => ({ aac: false, opus: false }));
    const avail = FinishSession.availableFormats(probe);
    Array.from(sel.options).forEach((opt) => {
      const f = avail.find((x) => x.id === opt.value);
      if (f && !f.available) {
        opt.disabled = true;
        opt.title = `This browser has no ${f.needs === "aac" ? "AAC" : "Opus"} encoder.`;
      }
    });
    return probe;
  }

  function masterDownloadName(format, sDate) {
    if (format.container === "wav") return `${sDate}_Master_${format.bitDepth}bit.wav`;
    if (format.container === "flac") return `${sDate}_Master_${format.bitDepth}bit.flac`;
    if (format.container === "mp3") return `${sDate}_Edited_${format.kbps}k.mp3`;
    if (format.container === "m4a") return `${sDate}_Master_AAC_${format.kbps}k.m4a`;
    return `${sDate}_Master_Opus_${format.kbps}k.opus`;
  }

  // The format's sink, written into the session folder when there is one, plus a dropout detector on
  // exactly what is written.
  async function openExportSink(format, sampleRate, frames, sDate) {
    const rec = window.LiveStudioRecorder;
    const name = `final-master.${format.ext}`;
    const writer = rec && typeof rec.openArtifactWriter === "function" ? await rec.openArtifactWriter(name).catch(() => null) : null;
    const meta = window.LiveStudioBridge && typeof window.LiveStudioBridge.getSessionMeta === "function" ? window.LiveStudioBridge.getSessionMeta() : {};
    const tags = { TITLE: meta.title || `Bhajan session ${sDate}`, DATE: sDate, COMMENT: "Bhajan Planner live studio" };
    const sink = await ExportSinks.openSink({
      format,
      sampleRate,
      frames,
      writer,
      fileName: name,
      tags,
      onVerifyProgress: (f) => setStatusNotice(`Checking the FLAC file: decoding it again from the SSD... ${Math.round(f * 100)}%`, false)
    });
    const drops = QualityGate.createDropoutDetector(sampleRate);
    return {
      async write(L, R) {
        drops.push(L, R);
        await sink.write(L, R);
      },
      async close() {
        return Object.assign(await sink.close(), { dropouts: drops.result() });
      },
      abort: () => sink.abort()
    };
  }

  function escapeText(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
  }

  // The quality checks under the loudness report: what passed, what to look at, what failed and the fix.
  function renderQualityGateCard(gate) {
    const card = $("lsDawLoudnessReportCard");
    if (!card || !gate) return;
    const word = { pass: "Pass", warn: "Check", fail: "Fail" };
    const rows = gate.checks.map((c) => (
      `<li class="ls-quality-check is-${c.status}"><strong>${word[c.status]}</strong> ${escapeText(c.label)}: ${escapeText(c.detail)}` +
      `${c.fix ? ` <em>${escapeText(c.fix)}</em>` : ""}</li>`
    )).join("");
    const old = card.querySelector(".ls-quality-gate");
    if (old) old.remove();
    const box = document.createElement("div");
    box.className = `ls-quality-gate${gate.pass ? "" : " is-fail"}`;
    box.innerHTML = `<div class="ls-quality-gate-title">Quality checks before upload: ${escapeText(gate.summary)}</div><ul>${rows}</ul>`;
    card.appendChild(box);
    card.style.display = "block";
  }

  /**
   * Opening a session in the DAW (after its stems are decoded): check the stems again when the journal has an
   * earlier check, restore the saved project (else start from the session's own console settings), suggest
   * markers when there are none, line up the live stream copy, and offer a render that was already made
   * (e.g. an upload interrupted by a reload).
   */
  async function prepareSessionInDaw(recResult, srcId) {
    const notes = [];
    const store = await sessionJournalStore({ sessionDate: recResult && recResult.sessionDate, sessionUid: recResult && recResult.sessionUid });
    let j = store ? store.current() : null;

    // 1. Stems: a just-finished recording was checked at Stop; one opened later is compared with that check.
    if (store && FinishSession && recResult && !recResult.stemVerification && (recResult.dryCh1File || recResult.dryCh2File)) {
      try {
        const verification = await FinishSession.verifyStems(
          [{ role: "ch1", file: recResult.dryCh1File }, { role: "ch2", file: recResult.dryCh2File }],
          {
            hashPcm: hashStemFilePcm,
            expected: j && j.stems ? j.stems.stems : null,
            expectedAt: j && j.stems ? j.stems.checkedAt : null,
            bitExact: j && j.stems ? j.stems.bitExact : recResult.stemsBitExact,
            source: recResult.stemsRecordedBy || null
          }
        );
        await store.update((jj, c) => Journal.recordStems(jj, verification, c));
        j = store.current();
        notes.push(verification.ok ? "stems verified" : `stem check: ${verification.problems.join(" ")}`);
      } catch (err) {
        notes.push(`stems not checked (${err.message})`);
      }
    }

    // 2. The saved project, else the console settings the session was recorded with.
    let restored = false;
    const rec = window.LiveStudioRecorder;
    if (rec && typeof rec.readFileFromSessionDir === "function" && hydrateManifestImpl) {
      try {
        const dawFile = await rec.readFileFromSessionDir(DAW_PROJECT_FILENAME);
        if (dawFile) {
          const manifest = JSON.parse(await dawFile.text());
          restored = await hydrateManifestImpl(manifest, (recResult && recResult.sessionDate) || "", "Local SSD");
          if (restored) notes.push("saved project restored");
        }
      } catch (err) {
        notes.push(`saved project not loaded (${err.message})`);
      }
    }
    if (!restored && j && j.console && j.console.settings) {
      const Schema = window.LiveStreamSchema;
      const cfg = Schema && typeof Schema.normalizeStudioConfig === "function" ? Schema.normalizeStudioConfig(j.console.settings) : j.console.settings;
      importLiveMixerSettingsIntoTracks(cfg, { quiet: true });
      notes.push("mix started from this session's live console settings");
    }

    // 3. Markers: the project's, else the live "now singing" times, else suggestions from the recording.
    if (!state.markers.length && Markers && srcId && sourceBuffers[srcId]) {
      const n = suggestSessionMarkers(srcId);
      if (n > 0) notes.push(`${n} bhajan markers suggested from the gaps between bhajans: check them`);
    }
    // The studio publishes its own copy of the markers: make it the session's (also after a reload).
    pushMarkersToStudioBridge();

    // 4. The live stream copy, lined up with the stems (in the background). A broadcast that ended after the
    // recording stopped is not in the recording's result yet: it is read from the session folder.
    let streamCopy = recResult && recResult.masterFile;
    if (!streamCopy && rec && typeof rec.readFileFromSessionDir === "function") {
      streamCopy = await rec.readFileFromSessionDir("Live_Reference.mp3", { lazy: true }).catch(() => null);
    }
    if (streamCopy && streamCopy.size > 0 && srcId) {
      alignReference(streamCopy, srcId, store).catch((err) => {
        // Said, not only logged: B would otherwise just claim there is no live copy (audit P7.5).
        setStatusNotice(`The live stream copy could not be lined up with the stems (${err && err.message ? err.message : err}): B cannot compare them.`, true);
      });
    }

    // 5. A render already in the session folder (and maybe an upload to continue).
    let uploadState = "";
    if (j && j.render) {
      const offer = await offerExistingRender(j).catch(() => null);
      if (offer) {
        notes.push(offer.note);
        uploadState = offer.status;
      }
    }

    if (notes.length) {
      setStatusNotice(`Session ready: ${notes.join("; ")}.${uploadState ? ` ${uploadState}` : ""}`, /stem check|not loaded|not checked/.test(notes.join(" ")));
    }
    return { notes, journal: store ? store.current() : null };
  }

  async function hashStemFilePcm(file, header) {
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

  // Suggested markers from the instruments channel's gaps, given the session plan in order.
  function suggestSessionMarkers(srcId) {
    const src = sourceBuffers[srcId];
    if (!src || !Markers) return 0;
    const inst = src.ch2 ? stemData(src.ch2) : null;
    const voc = src.ch1 ? stemData(src.ch1) : (src.stereo ? src.stereo.getChannelData(0) : null);
    const instScale = stemScale(src.ch2);
    const vocScale = src.ch1 ? stemScale(src.ch1) : 1;
    const plan = window.LiveStudioBridge && typeof window.LiveStudioBridge.getSessionBhajans === "function" ? window.LiveStudioBridge.getSessionBhajans() : [];
    // A bhajan lasts minutes; a shorter burst of music (tuning up) joins its neighbour. Short sessions (a test,
    // a rehearsal) scale that down so their pieces are not all merged.
    const minBhajanSec = Math.min(60, Math.max(10, src.duration / Math.max(1, plan.length) / 3));
    const res = Markers.suggestMarkers({ instruments: inst, instrumentsScale: instScale, vocals: voc, vocalsScale: vocScale, sampleRate: src.sampleRate, durationSec: src.duration, plan, minBhajanSec });
    const items = Engine.computeTimelineLayout(state.clips).items;
    const placed = [];
    res.markers.forEach((m) => {
      const start = FinishSession ? FinishSession.sourceToTimeline(items, m.start_seconds, srcId) : m.start_seconds;
      if (start == null) return;
      const end = FinishSession && m.end_seconds != null ? FinishSession.sourceToTimeline(items, Math.max(m.start_seconds, m.end_seconds - 0.01), srcId) : m.end_seconds;
      placed.push(Object.assign({}, m, { start_seconds: start, end_seconds: end == null ? null : end }));
    });
    Engine.setMarkers(state, placed);
    pushMarkersToStudioBridge();
    updateAllDawUi();
    return placed.length;
  }

  /**
   * The stream copy against the stems: its first minutes decoded and their level envelope matched to the
   * stems' (coarse over +/- 20 minutes, then to 10 ms). The offset is kept in the journal.
   */
  async function alignReference(file, srcId, store) {
    const C = window.LiveStreamContainers;
    const src = sourceBuffers[srcId];
    if (!C || !FinishSession || !src || !src.ch1) return null;
    const head = new Uint8Array(await file.slice(0, Math.min(file.size, 6 * 1024 * 1024)).arrayBuffer());
    const splitter = C.createMp3FrameSplitter();
    const frames = splitter.push(head);
    if (!frames.length) return null;
    const joined = new Uint8Array(frames.reduce((a, f) => a + f.bytes.length, 0));
    let o = 0;
    frames.forEach((f) => {
      joined.set(f.bytes, o);
      o += f.bytes.length;
    });
    const buf = await getDecodeContext().decodeAudioData(joined.buffer);
    const refCh = [buf.getChannelData(0), buf.numberOfChannels > 1 ? buf.getChannelData(1) : null];
    const s1 = stemData(src.ch1);
    const s2 = src.ch2 ? stemData(src.ch2) : null;
    const k1 = stemScale(src.ch1);
    const k2 = src.ch2 ? stemScale(src.ch2) : 1;
    const span = Math.min(s1.length, Math.round((buf.duration + 20 * 60) * src.sampleRate));
    // Coarse: 0.1 s hops over +/- 20 minutes.
    const coarse = FinishSession.alignEnvelopes(
      FinishSession.alignmentEnvelope([s1.subarray(0, span), s2 ? s2.subarray(0, span) : null], src.sampleRate, 0.1, [k1, k2]),
      FinishSession.alignmentEnvelope(refCh, buf.sampleRate, 0.1),
      { hopSec: 0.1, maxLagSec: 20 * 60 }
    );
    // Fine: 10 ms hops within 1.5 s of it. Both signals are cut so that the coarse offset becomes about
    // zero (refTime = stemTime + offset, so the later-starting one is trimmed).
    const stemFromSec = Math.max(0, -coarse.offsetSec - 1);
    const refFromSec = Math.max(0, coarse.offsetSec - 1);
    const from = Math.round(stemFromSec * src.sampleRate);
    const to = Math.min(s1.length, from + Math.round((buf.duration + 2) * src.sampleRate));
    const rFrom = Math.round(refFromSec * buf.sampleRate);
    const fine = FinishSession.alignEnvelopes(
      FinishSession.alignmentEnvelope([s1.subarray(from, to), s2 ? s2.subarray(from, to) : null], src.sampleRate, 0.01, [k1, k2]),
      FinishSession.alignmentEnvelope(refCh.map((c) => (c ? c.subarray(rFrom) : null)), buf.sampleRate, 0.01),
      { hopSec: 0.01, maxLagSec: 1.5 }
    );
    const offsetSec = Math.round((fine.offsetSec + refFromSec - stemFromSec) * 1000) / 1000;
    referenceTrack = Object.assign(referenceTrack && referenceTrack.srcId === srcId ? referenceTrack : {}, {
      file,
      srcId,
      offsetSec,
      confidence: Math.min(coarse.confidence, fine.confidence) || coarse.confidence,
      active: referenceTrack && referenceTrack.srcId === srcId ? referenceTrack.active : false
    });
    if (store) await store.update((jj, c) => Journal.recordReference(jj, { file: file.name, offsetSec, confidence: referenceTrack.confidence, method: "envelope" }, c));
    return { offsetSec, confidence: referenceTrack.confidence };
  }

  // A/B against what listeners heard: the DAW's preview is muted and the stream copy plays at the same
  // moment of the recording (followed through the edits). Key B.
  async function toggleReferenceAB(force) {
    if (!referenceTrack || !referenceTrack.file) {
      // Not lined up yet (the broadcast ended after the DAW opened): find the stream copy now.
      const srcId = Object.keys(sourceBuffers).find((k) => sourceBuffers[k] && sourceBuffers[k].hasTwoTracks);
      const rec = window.LiveStudioRecorder;
      const copy = srcId && rec && typeof rec.readFileFromSessionDir === "function"
        ? await rec.readFileFromSessionDir("Live_Reference.mp3", { lazy: true }).catch(() => null)
        : null;
      if (copy && copy.size > 0) {
        setStatusNotice("Lining up the live stream copy with the stems...", false);
        try {
          await alignReference(copy, srcId, await sessionJournalStore());
        } catch (err) {
          setStatusNotice(`The live stream copy could not be lined up with the stems (${err && err.message ? err.message : err}).`, true);
          return false;
        }
      }
    }
    if (!referenceTrack || !referenceTrack.file) {
      setStatusNotice("This session has no live stream copy to compare with.", true);
      return false;
    }
    const on = force == null ? !referenceTrack.active : Boolean(force);
    if (on && !referenceTrack.audioEl) {
      const blob = referenceTrack.file.lazy && typeof referenceTrack.file.toBlob === "function" ? await referenceTrack.file.toBlob() : referenceTrack.file;
      referenceTrack.url = URL.createObjectURL(blob);
      referenceTrack.audioEl = new Audio(referenceTrack.url);
      referenceTrack.audioEl.preload = "auto";
    }
    referenceTrack.active = on;
    if (enginePreview && enginePreview.out) enginePreview.out.gain.value = on ? 0 : 1;
    if (on) {
      syncReference(true);
      if (!referenceTrack.timer) referenceTrack.timer = window.setInterval(() => syncReference(false), 400);
    } else {
      if (referenceTrack.timer) window.clearInterval(referenceTrack.timer);
      referenceTrack.timer = 0;
      if (referenceTrack.audioEl) referenceTrack.audioEl.pause();
    }
    setStatusNotice(on
      ? `A/B: playing the live stream copy (what listeners heard)${referenceTrack.confidence < 0.3 ? "; the alignment is uncertain" : ""}. Press B to go back to the edit.`
      : "A/B: playing the edit.", false);
    return on;
  }

  function syncReference(force) {
    const r = referenceTrack;
    if (!r || !r.active || !r.audioEl) return;
    if (!isPlaying) {
      if (!r.audioEl.paused) r.audioEl.pause();
      return;
    }
    const items = Engine.computeTimelineLayout(state.clips).items;
    const at = FinishSession ? FinishSession.referenceTimeAt(items, playheadSec, r.offsetSec, r.srcId) : null;
    if (at == null || at < 0 || (r.audioEl.duration && at >= r.audioEl.duration)) {
      if (!r.audioEl.paused) r.audioEl.pause();
      return;
    }
    if (force || Math.abs(r.audioEl.currentTime - at) > 0.15) r.audioEl.currentTime = at;
    if (r.audioEl.paused) r.audioEl.play().catch(() => { });
  }

  // Forget the last render (its preview, download link and the armed Upload) when another session opens:
  // a render of one session once went up as another's master.
  function disarmRender() {
    lastRenderedFile = null;
    lastProjectMeta = null;
    if (lastRenderedMp3Url) URL.revokeObjectURL(lastRenderedMp3Url);
    lastRenderedMp3Url = null;
    const dlEl = $("lsDawDownloadRenderedBtn");
    if (dlEl) {
      dlEl.removeAttribute("href");
      dlEl.style.display = "none";
    }
    const previewEl = $("lsDawRenderPreviewAudio");
    if (previewEl) {
      try {
        previewEl.pause();
      } catch (_) { }
      previewEl.removeAttribute("src");
      previewEl.style.display = "none";
    }
    if (window.LiveStudioBridge && typeof window.LiveStudioBridge.setReadyPublishFile === "function") {
      window.LiveStudioBridge.setReadyPublishFile(null);
    }
  }

  /**
   * A render already in the session folder: hand it to the Upload button again (after a reload the upload
   * continues with the parts already sent) unless the project changed since.
   */
  async function offerExistingRender(j) {
    const rec = window.LiveStudioRecorder;
    if (!j || !j.render || !rec || typeof rec.readFileFromSessionDir !== "function") return false;
    // read on demand: a two-hour master is not copied into the browser just to offer it again
    const file = await rec.readFileFromSessionDir(j.render.file, { lazy: true }).catch(() => null);
    if (!file || file.size !== j.render.bytes) return false;
    lastRenderedFile = file;
    const open = rec && typeof rec.getOpenSession === "function" ? rec.getOpenSession() : null;
    if (window.LiveStudioBridge) {
      window.LiveStudioBridge.setReadyPublishFile(file, Math.round(Number(j.render.durationSec) || 0), {
        artifactRole: "final_master",
        gate: j.render.gate || null,
        sha256: j.render.sha256 || null,
        savedOnDisk: true,
        sessionDate: (open && open.sessionDate) || j.sessionDate || null,
        sessionUid: (open && open.sessionUid) || j.sessionUid || null
      });
    }
    const st = Journal.status(j);
    // Where the upload stands (stopped at part N, uploaded, published), for the session's notice.
    return {
      note: `the last render (${(j.render.format && j.render.format.label) || j.render.file}) is ready to upload`,
      status: ["uploading", "uploaded", "published", "changed"].includes(st.stage) ? `${st.label}. ${st.next}`.trim() : ""
    };
  }

  async function renderMasterStreamed(o) {
    const sr = o.internalSr;
    const totalFrames = Math.ceil(o.totalRenderDur * sr);
    let makeRenderer = await masterRendererFactory(o.layout, sr);
    const outRate = o.exportSr;
    const outFrames = outRate === sr ? totalFrames : Math.max(1, Math.round(totalFrames * (outRate / sr)));
    const measure = o.targetLufs != null;
    let phaseShown = "";
    const run = () => {
      const cores = makeRenderer.parallel ? `, ${makeRenderer.parallel.workers + 1} cores` : "";
      phaseShown = "";
      return MasterStream.renderMaster({
        makeRenderer,
        totalFrames,
        sampleRate: sr,
        targetLufs: o.targetLufs,
        ceilingDb: o.ceilingDb,
        protectDynamics: o.protectDynamics,
        outSampleRate: outRate,
        openSink: () => openExportSink(o.format, outRate, outFrames, o.sDate),
        openCache: openRenderCache,
        onProgress: (phase, f) => {
          if (phase !== phaseShown) {
            phaseShown = phase;
            setStatusNotice(phase === "measure"
              ? `Measuring the mix's loudness (pass 1 of 2${cores})...`
              : `Rendering and encoding the master (${measure ? "pass 2 of 2" : "one pass"}${cores}; ${o.format.label})...`, false);
          }
          if (o.progFill) o.progFill.style.width = `${Math.round(measure ? (phase === "measure" ? 5 + f * 40 : 45 + f * 53) : 5 + f * 93)}%`;
        }
      });
    };
    let res;
    try {
      res = await run();
    } catch (err) {
      // A worker that fails (or a stem changed on disk since it was opened) never silently changes the mix:
      // the export starts again on one core.
      if (!makeRenderer.parallel || !err || err.code !== "export_worker") throw err;
      console.warn("[DAW] The export on several cores stopped; rendering again on one core:", err);
      setStatusNotice(`The export on several cores stopped (${err.message}). Rendering again on one core...`, true);
      makeRenderer = await masterRendererFactory(o.layout, sr, { serial: true });
      res = await run();
    }
    return {
      appliedGainDb: res.gainDb,
      normMeta: res.normMeta,
      finalMetrics: res.finalMetrics,
      outSampleRate: res.outSampleRate,
      outFrames: res.outFrames,
      sinkResult: res.sinkResult
    };
  }

  async function renderTimelineInChunksOffline(layout, totalRenderDur, sampleRate, onProgress) {
    const totalFrames = Math.ceil(totalRenderDur * sampleRate);
    lastRenderUsedMixEngine = false;
    lastExportCores = 1; // the whole-buffer path renders on the page alone
    const blockers = mixEngineBlockers(sampleRate);
    if (blockers.length === 0) {
      const vstPrefix = await resolveVst3Prefix(sampleRate, projectRenderFrames(layout, sampleRate), { forExport: true });
      const mix = await MixEngine.renderTimeline({
        state,
        sources: sourceBuffers,
        sampleRate,
        frozen: frozenForEngine(),
        prefix: vstPrefix,
        frames: totalFrames,
        onProgress
      });
      lastRenderUsedMixEngine = true;
      if (mix.unrendered.length > 0) {
        setStatusNotice(`${mix.unrendered.length} VST3 effect(s) were not rendered (bridge not connected); they were bypassed.`, true);
      }
      return { left: mix.left, right: mix.right };
    }
    console.warn("[DAW] Rendering with the Web Audio graph:", blockers.join(" "));
    const outL = new Float32Array(totalFrames);
    const outR = new Float32Array(totalFrames);

    // Pre-render frozen tracks OR unfrozen tracks containing gate/linear-phase EQ for full offline DSP parity
    const preRenderedMap = {};
    for (let tIdx = 0; tIdx < state.tracks.length; tIdx += 1) {
      const tr = state.tracks[tIdx];
      if (tr.frozen && frozenTrackBuffers[tr.id]?.audioBuf) {
        preRenderedMap[tr.id] = frozenTrackBuffers[tr.id].audioBuf;
      } else if ((tr.fxRack || []).some((s) => s.enabled !== false && (s.type === "gate" || (s.type === "eq" && Number(s.params?.linearPhase) === 1)))) {
        const trRes = await renderSingleTrackBufferOffline(tr, totalRenderDur, sampleRate);
        preRenderedMap[tr.id] = trRes.audioBuf;
      }
    }

    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const CHUNK_SEC = 90;
    const PRE_ROLL_SEC = 1.5;
    const XFADE_FRAMES = 64;
    const numChunks = Math.max(1, Math.ceil(totalRenderDur / CHUNK_SEC));

    for (let cIdx = 0; cIdx < numChunks; cIdx += 1) {
      const winStart = cIdx * CHUNK_SEC;
      const winEnd = Math.min(totalRenderDur, winStart + CHUNK_SEC);
      const actualStart = cIdx === 0 ? 0 : Math.max(0, winStart - PRE_ROLL_SEC);
      const renderSpan = Math.max(0.05, winEnd - actualStart);
      const renderFrames = Math.ceil(renderSpan * sampleRate);

      const offline = new OfflineCtx(2, renderFrames, sampleRate);
      // The master bus renders through native nodes here, so Console Dynamics needs the worklet.
      // Fail loudly rather than export a mix that silently skips the master dynamics.
      if (rackUsesStripDsp(state.masterTrack && state.masterTrack.fxRack) && !(await ensureStripDspWorklet(offline))) {
        throw new Error("Console Dynamics (master) could not load for rendering. Reload the page and try again.");
      }
      const graph = buildDawAudioGraph(offline, preRenderedMap);
      scheduleTrackAutomation(offline, graph, actualStart, winEnd, 0);

      Object.keys(preRenderedMap).forEach((tid) => {
        const bus = graph.trackBuses.get(tid);
        schedulePreRenderedTrackBuffer(offline, bus, preRenderedMap[tid], actualStart, 0);
      });

      for (let i = 0; i < layout.items.length; i += 1) {
        const item = layout.items[i];
        if (item.timelineStart >= winEnd || item.timelineEnd <= actualStart) continue;
        const prevItem = i > 0 && !item.clip.trackId ? layout.items[i - 1] : null;
        const nextItem = i + 1 < layout.items.length && !item.clip.trackId ? layout.items[i + 1] : null;
        scheduleClipIntoContext(offline, graph, item, prevItem, nextItem, actualStart, 0);
      }

      const renderedBuf = await offline.startRendering();
      const bL = renderedBuf.getChannelData(0);
      const bR = renderedBuf.numberOfChannels > 1 ? renderedBuf.getChannelData(1) : bL;
      const skip = Math.round((winStart - actualStart) * sampleRate);
      const dstStart = Math.round(winStart * sampleRate);
      const copyCount = Math.min(totalFrames - dstStart, Math.max(0, bL.length - skip));

      if (cIdx > 0 && dstStart >= XFADE_FRAMES && skip >= XFADE_FRAMES) {
        for (let k = 0; k < XFADE_FRAMES; k += 1) {
          const alpha = k / XFADE_FRAMES;
          const oIdx = dstStart - XFADE_FRAMES + k;
          const bIdx = skip - XFADE_FRAMES + k;
          outL[oIdx] = outL[oIdx] * (1 - alpha) + bL[bIdx] * alpha;
          outR[oIdx] = outR[oIdx] * (1 - alpha) + bR[bIdx] * alpha;
        }
      }

      outL.set(bL.subarray(skip, skip + copyCount), dstStart);
      outR.set(bR.subarray(skip, skip + copyCount), dstStart);

      if (typeof onProgress === "function") {
        onProgress((cIdx + 1) / numChunks);
      }
      if (numChunks > 1) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    return { left: outL, right: outR };
  }

  function applyMasterPostPasses(chL, chR, sampleRate) {
    // The mix engine runs master gates in the chain; only the Web Audio fallback needs them as a post pass.
    if (!lastRenderUsedMixEngine && Dsp && typeof Dsp.processFxSlotOffline === "function" && state.masterTrack) {
      const mGates = (state.masterTrack.fxRack || []).filter((s) => s.enabled !== false && s.type === "gate");
      for (let g = 0; g < mGates.length; g += 1) {
        const gRes = Dsp.processFxSlotOffline(chL, chR === chL ? null : chR, mGates[g], sampleRate);
        chL.set(gRes.left);
        if (chR !== chL && gRes.right) chR.set(gRes.right);
      }
    }
    if ($("lsDawNoiseGateCheck")?.checked && Dsp) {
      Dsp.applyNoiseGateOffline(chL, sampleRate, -48);
      if (chR !== chL) Dsp.applyNoiseGateOffline(chR, sampleRate, -48);
    }
  }

  async function analyzeMixOffline() {
    if (!state || state.clips.length === 0 || isRendering) return;
    const layout = Engine.computeTimelineLayout(state.clips);
    if (layout.totalDuration <= 0.1) return;

    isRendering = true;
    updateAllDawUi();
    stopPreviewPlayback();

    const progWrap = $("lsDawRenderProgressWrap");
    const progFill = $("lsDawRenderProgressFill");
    if (progWrap) progWrap.style.display = "block";
    if (progFill) progFill.style.width = "10%";
    setStatusNotice("Analyzing multitrack ITU-R BS.1770-4 loudness & True-Peak headroom...", false);

    try {
      const sampleRate = 48000;
      const tailSec = projectTailSeconds();
      const progress = (frac) => { if (progFill) progFill.style.width = `${10 + Math.round(frac * 85)}%`; };
      let preStats;
      if (canStreamMaster(sampleRate)) {
        preStats = await measureMixLoudnessStreamed(layout, layout.totalDuration + tailSec, sampleRate, progress);
      } else {
        const { left: chL, right: chR } = await renderTimelineInChunksOffline(layout, layout.totalDuration + tailSec, sampleRate, progress);
        applyMasterPostPasses(chL, chR, sampleRate);
        preStats = Dsp.analyzeLoudnessFull(chL, chR, sampleRate);
      }

      const { targetLufs, ceilingDb } = resolveMasterDeliveryTargets();
      const safety = typeof Dsp.evaluateNormalizationSafety === "function"
        ? Dsp.evaluateNormalizationSafety(preStats, { targetLufs, ceilingDb, maxAllowedGrDb: 6.0 })
        : { advisory: "", gainCapped: false };

      renderLoudnessReportCard(preStats, {
        isPreAnalysis: true,
        targetLufs,
        advisory: safety.advisory,
        gainCapped: safety.gainCapped
      });
      if (progFill) progFill.style.width = "100%";
      setStatusNotice("Loudness analysis complete — review headroom & delivery advisory below.", false);
    } catch (err) {
      setStatusNotice("Loudness analysis failed: " + err.message, true);
    } finally {
      isRendering = false;
      updateAllDawUi();
    }
  }

  // Renders the final mix to the SSD and loads it into the preview player. It never uploads:
  // the user previews the result and presses "Upload to Cloudflare" themselves.
  async function renderEditedMixToMp3() {
    if (!state || state.clips.length === 0 || isRendering) return;
    const layout = Engine.computeTimelineLayout(state.clips);
    if (layout.totalDuration <= 0.1) return;
    if (!ExportSinks || !FinishSession || !QualityGate) {
      setStatusNotice("The export modules did not load. Reload the page.", true);
      return;
    }

    isRendering = true;
    updateAllDawUi();
    stopPreviewPlayback();

    const progWrap = $("lsDawRenderProgressWrap");
    const progFill = $("lsDawRenderProgressFill");
    if (progWrap) progWrap.style.display = "block";
    if (progFill) progFill.style.width = "5%";

    const formatVal = $("lsDawExportFormatSelect")?.value || "mp3_192";
    const format = FinishSession.formatById(formatVal) || FinishSession.formatById("mp3_192");
    // Opus always runs at 48 kHz; the other formats follow the sample-rate choice.
    const exportSr = format.rate || Number($("lsDawExportSampleRateSelect")?.value) || 48000;
    setStatusNotice(`Rendering the timeline, automation and mastering rack (${format.label})...`, false);

    try {
      const internalSr = 48000;
      const tailSec = projectTailSeconds();
      const totalRenderDur = layout.totalDuration + tailSec;
      const { targetLufs, ceilingDb, modeLabel } = resolveMasterDeliveryTargets();
      const protectDynamics = Boolean($("lsDawProtectDynamicsCheck")?.checked);
      let appliedGainDb = 0;
      let normMeta = { gainCapped: false, excessiveLimitingWarning: false, safetyAdvisory: "" };
      let finalMetrics = null;
      let outSampleRate = internalSr;
      let outFrames = 0;
      let sinkResult = null;
      const sDate =
        (window.LiveStudioBridge && window.LiveStudioBridge.getSessionDate()) ||
        new Date().toISOString().slice(0, 10);

      if (canStreamMaster(internalSr)) {
        const res = await renderMasterStreamed({
          layout, totalRenderDur, internalSr, exportSr, targetLufs, ceilingDb, protectDynamics, format, sDate, progFill
        });
        appliedGainDb = res.appliedGainDb || 0;
        normMeta = res.normMeta;
        if (targetLufs == null) normMeta.safetyAdvisory = `Preserved original mix dynamics (True-Peak capped at ${ceilingDb.toFixed(1)} dBTP).`;
        finalMetrics = res.finalMetrics;
        outSampleRate = res.outSampleRate;
        outFrames = res.outFrames;
        sinkResult = res.sinkResult;
      } else {
        let { left: chL, right: chR } = await renderTimelineInChunksOffline(
          layout,
          totalRenderDur,
          internalSr,
          (frac) => { if (progFill) progFill.style.width = `${5 + Math.round(frac * 35)}%`; }
        );
        applyMasterPostPasses(chL, chR, internalSr);

        if (Dsp) {
          if (targetLufs != null) {
            const norm = Dsp.normalizeToTargetLufs(chL, chR, {
              targetLufs,
              ceilingDb,
              sampleRate: internalSr,
              protectDynamics
            });
            appliedGainDb = norm.gainDb || 0;
            normMeta = norm;
          } else {
            const lim = Dsp.applyTruePeakLimiterOffline(chL, chR, {
              ceilingDb,
              lookaheadMs: 2.5,
              releaseMs: 80,
              sampleRate: internalSr
            });
            chL.set(lim.left);
            if (lim.right) chR.set(lim.right);
            normMeta.safetyAdvisory = `Preserved original mix dynamics (True-Peak capped at ${ceilingDb.toFixed(1)} dBTP).`;
          }
        }

        // High-quality 32-tap Sinc SRC if 44.1 kHz export was chosen
        if (exportSr !== internalSr && window.LiveStreamWavUtils && typeof window.LiveStreamWavUtils.resampleStereoSinc === "function") {
          setStatusNotice(`Resampling master (${internalSr} Hz -> ${exportSr} Hz Blackman Sinc SRC)...`, false);
          const resampled = window.LiveStreamWavUtils.resampleStereoSinc(chL, chR, internalSr, exportSr);
          chL = resampled.left;
          chR = resampled.right || resampled.left;
          outSampleRate = resampled.sampleRate;
          if (Dsp) {
            const reLim = Dsp.applyTruePeakLimiterOffline(chL, chR, { ceilingDb, lookaheadMs: 2.5, releaseMs: 80, sampleRate: outSampleRate });
            chL.set(reLim.left);
            if (reLim.right) chR.set(reLim.right);
          }
        }

        if (Dsp && typeof Dsp.analyzeLoudnessFull === "function") {
          finalMetrics = Dsp.analyzeLoudnessFull(chL, chR, outSampleRate);
        }
        outFrames = chL.length;
        setStatusNotice(`Encoding the master (${format.label}, ${outSampleRate / 1000} kHz)...`, false);
        const sink = await openExportSink(format, outSampleRate, outFrames, sDate);
        try {
          const step = outSampleRate * 4;
          for (let off = 0; off < outFrames; off += step) {
            const end = Math.min(outFrames, off + step);
            await sink.write(chL.subarray(off, end), chR.subarray(off, end));
            if (progFill) progFill.style.width = `${42 + Math.round((end / outFrames) * 53)}%`;
          }
          sinkResult = await sink.close();
        } catch (err) {
          await sink.abort().catch(() => { });
          throw err;
        }
      }
      if (progFill) progFill.style.width = "100%";

      const outFile = sinkResult.file;
      const savedOnDisk = Boolean(sinkResult.onDisk);
      const downloadName = masterDownloadName(format, sDate);

      if (finalMetrics) {
        renderLoudnessReportCard(finalMetrics, {
          isPreAnalysis: false,
          targetLufs,
          appliedGainDb,
          gainCapped: normMeta.gainCapped,
          excessiveLimitingWarning: normMeta.excessiveLimitingWarning,
          advisory: normMeta.safetyAdvisory || `${modeLabel} · Exported @ ${outSampleRate / 1000} kHz`
        });
      }

      // The file's fingerprint (the bridge hashes a file in its folder where it lies), then the quality gate
      // on what listeners will hear.
      setStatusNotice("Checking the rendered file...", false);
      const Up = window.LiveStudioR2Upload;
      const sha256 = Up && typeof Up.computeFileSha256 === "function" ? await Up.computeFileSha256(outFile).catch(() => null) : null;
      const store = await sessionJournalStore();
      const journalNow = store ? store.current() : null;
      const plan = window.LiveStudioBridge && typeof window.LiveStudioBridge.getSessionBhajans === "function"
        ? window.LiveStudioBridge.getSessionBhajans()
        : [];
      const gate = QualityGate.evaluate({
        format,
        targetLufs,
        ceilingDb,
        gainCapped: Boolean(normMeta.gainCapped),
        master: finalMetrics
          ? { integratedLufs: finalMetrics.integratedLufs, truePeakDb: finalMetrics.truePeakDb, samplePeakDb: finalMetrics.samplePeakDb, durationSec: outFrames / outSampleRate }
          : { durationSec: outFrames / outSampleRate },
        decoded: sinkResult.decoded || null,
        lossless: sinkResult.lossless || null,
        expectedDurationSec: Math.ceil(totalRenderDur * internalSr) / internalSr,
        dropouts: sinkResult.dropouts || [],
        // No journal (no session folder): skip the stem check rather than report it as missing.
        stems: journalNow ? (journalNow.stems ? { ok: journalNow.stems.ok, bitExact: journalNow.stems.bitExact, problems: journalNow.stems.problems } : null) : undefined,
        markerCheck: Markers ? Markers.checkMarkers(state.markers, { plan, durationSec: layout.totalDuration }) : null
      });
      renderQualityGateCard(gate);

      lastRenderedFile = outFile;
      const renderedRevision = projectRevision();
      if (lastRenderedMp3Url) URL.revokeObjectURL(lastRenderedMp3Url);
      lastRenderedMp3Url = null;
      // A file in the bridge's folder is read on demand; the player gets a copy unless it is very large.
      let playable = lastRenderedFile;
      if (playable && playable.lazy) {
        playable = playable.size <= 512 * 1024 * 1024
          ? new File([await playable.toBlob()], downloadName, { type: format.mime })
          : null;
      }
      if (playable) lastRenderedMp3Url = URL.createObjectURL(playable);
      const dlEl = $("lsDawDownloadRenderedBtn");
      if (dlEl) {
        if (lastRenderedMp3Url) {
          dlEl.href = lastRenderedMp3Url;
          dlEl.download = downloadName;
          dlEl.style.display = "inline-flex";
        } else {
          dlEl.style.display = "none";
        }
      }
      const previewEl = $("lsDawRenderPreviewAudio");
      if (previewEl) {
        if (lastRenderedMp3Url) {
          previewEl.src = lastRenderedMp3Url;
          previewEl.style.display = "block";
        } else {
          previewEl.removeAttribute("src");
          previewEl.style.display = "none";
        }
      }

      // The DAW project beside the master (and a copy of the master when it could not be streamed there).
      const canonicalName = `final-master.${format.ext}`;
      let exportManifest = null;
      if (typeof Engine.exportProjectManifest === "function") {
        exportManifest = Engine.exportProjectManifest(state, {
          sessionDate: sDate,
          localFiles: { finalMaster: canonicalName, exportedFile: canonicalName },
          exportSettings: {
            format: format.id,
            sampleRate: outSampleRate,
            targetLufs,
            ceilingDb,
            protectDynamics,
            loudnessReport: finalMetrics,
            qualityGate: { pass: gate.pass, summary: gate.summary },
            sha256
          }
        });
      }
      let projectSaved = false;
      // A render that could not be written into the open session folder is said (it was not; audit P7.5).
      let renderNotKept = false;
      if (window.LiveStudioRecorder && typeof window.LiveStudioRecorder.saveArtifactFile === "function") {
        if (!savedOnDisk) {
          const kept = await window.LiveStudioRecorder.saveArtifactFile(canonicalName, lastRenderedFile).catch(() => false);
          const folderOpen = typeof window.LiveStudioRecorder.getOpenSession === "function" && window.LiveStudioRecorder.getOpenSession();
          if (!kept && folderOpen) renderNotKept = true;
        }
        if (exportManifest) {
          projectSaved = await window.LiveStudioRecorder.saveArtifactFile(DAW_PROJECT_FILENAME, JSON.stringify(exportManifest, null, 2)).catch(() => false);
          lastProjectMeta = { localFiles: exportManifest.localFiles, exportSettings: exportManifest.exportSettings };
        }
      }
      savedRevision = renderedRevision;
      const renderSession = window.LiveStudioRecorder && typeof window.LiveStudioRecorder.getOpenSession === "function"
        ? window.LiveStudioRecorder.getOpenSession()
        : null;
      if (store) {
        if (projectSaved) await store.update((j, c) => Journal.recordProject(j, { file: DAW_PROJECT_FILENAME, markerCount: state.markers.length }, c));
        await store.update((j, c) => Journal.recordRender(j, {
          file: lastRenderedFile.name,
          format: { id: format.id, label: format.label, ext: format.ext, container: format.container, lossy: format.lossy, kbps: format.kbps || null, bitDepth: format.bitDepth || null, sampleRate: outSampleRate },
          bytes: lastRenderedFile.size,
          sha256,
          durationSec: outFrames / outSampleRate,
          loudness: finalMetrics,
          gate: { pass: gate.pass, summary: gate.summary, checks: gate.checks },
          markers: state.markers
        }, c));
      }

      pushMarkersToStudioBridge();
      if (window.LiveStudioBridge) {
        window.LiveStudioBridge.setReadyPublishFile(
          lastRenderedFile,
          Math.round(layout.totalDuration),
          {
            artifactRole: "final_master",
            projectManifest: exportManifest,
            gate: { pass: gate.pass, summary: gate.summary, failures: gate.failures, warnings: gate.warnings },
            sha256,
            savedOnDisk,
            // Upload refuses it for any other session than the one it was rendered from.
            sessionDate: renderSession ? renderSession.sessionDate : sDate,
            sessionUid: renderSession ? renderSession.sessionUid : null
          }
        );
      }

      setStatusNotice(
        `Rendered "${downloadName}" (${(lastRenderedFile.size / (1024 * 1024)).toFixed(2)} MB)${savedOnDisk ? " into the session folder" : ""}. ` +
        `Quality checks: ${gate.summary} ` +
        (lastRenderedMp3Url ? "Preview it, then press Upload to Cloudflare." : "It is too large to load into the page player: play it from the session folder, then press Upload to Cloudflare.") +
        (renderNotKept ? " It could NOT be saved in the session folder (the disk refused it): it is only in this page until uploaded." : ""),
        !gate.pass || renderNotKept
      );
    } catch (err) {
      setStatusNotice("Render failed: " + err.message, true);
    } finally {
      isRendering = false;
      updateAllDawUi();
    }
  }

  // Starts the DAW mix from exactly what was broadcast: each channel gets the live console's EQ and
  // dynamics (shared mapping + identical processing), plus its fader, pan and polarity.
  // cfgOverride: console settings saved with a session (its journal); otherwise the console's current ones.
  // (As a button handler the first argument is the click event, which is ignored.)
  function importLiveMixerSettingsIntoTracks(cfgOverride, opts = {}) {
    if (!state || !Engine || !Dsp || typeof Dsp.mapLiveChannelToStrip !== "function") return;
    const isConfig = cfgOverride && typeof cfgOverride === "object" && (cfgOverride.vocal || cfgOverride.inst || cfgOverride.master);
    const live = window.LiveStudioBridge && typeof window.LiveStudioBridge.getActiveFxConfig === "function"
      ? window.LiveStudioBridge.getActiveFxConfig()
      : null;
    const cfg = isConfig ? cfgOverride : live;
    if (!cfg) return;

    const applyStrip = (track, role, chCfg, extraSlots) => {
      if (!track) return;
      const strip = Dsp.mapLiveChannelToStrip(role, chCfg || {});
      const slots = Dsp.liveStripToConsoleSlots(strip);
      track.polarity = strip.polarity;
      track.gain = strip.gainPct;
      track.pan = strip.pan;
      track.fxRack = [
        Engine.addTrackFx(state, track.id, "console_eq", { params: slots.eqParams }),
        Engine.addTrackFx(state, track.id, "console_dynamics", { params: slots.dynamicsParams })
      ].concat(extraSlots).filter(Boolean);
    };

    const t1 = state.tracks.find((t) => t.role === "ch1") || state.tracks[0];
    const t2 = state.tracks.find((t) => t.role === "ch2") || state.tracks[1];
    // The live hall reverb is a shared send bus; the DAW approximates it with a per-track reverb.
    const vocalReverb = t1
      ? [Engine.addTrackFx(state, t1.id, "reverb", {
        wet: cfg.reverb?.wet ?? 14,
        decay: cfg.reverb?.decay ?? 1.4,
        preDelayMs: cfg.reverb?.preDelayMs ?? 18
      })]
      : [];
    applyStrip(t1, "vocal", cfg.vocal, vocalReverb);
    applyStrip(t2, "inst", cfg.inst, []);

    if (state.masterTrack) {
      const ms = Dsp.mapLiveMasterToStrip(cfg.master || {});
      const mslots = Dsp.liveStripToConsoleSlots({ eq: ms.eq, dynamics: ms.dynamics });
      state.masterTrack.gain = Number(cfg.master?.gain ?? 100);
      state.masterTrack.fxRack = [
        Engine.addTrackFx(state, "master", "console_eq", { params: mslots.eqParams }),
        Engine.addTrackFx(state, "master", "console_dynamics", { params: mslots.dynamicsParams })
      ].filter(Boolean);
    }

    selectedFxSlotId = null;
    updateAllDawUi();
    if (isPlaying) startPreviewPlayback();
    if (!opts.quiet) setStatusNotice("Imported the exact live console strips (EQ, dynamics, faders, pan) into CH1, CH2 and the master bus.", false);
  }

  function wireDawEvents() {
    if (!state || !Engine) return;

    const tabLiveBtn = $("lsTabLiveBtn");
    const tabDawBtn = $("lsTabDawBtn");
    const livePane = $("lsTabLivePane");
    const dawPane = $("lsTabDawPane");

    function syncWorkspacePills(activeKey) {
      document.querySelectorAll("[data-studio-ws]").forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.studioWs === activeKey);
      });
    }

    function setDawWorkspace(wsName) {
      const valid = ["arrange", "recording", "mixing", "mastering"];
      activeDawWorkspace = valid.includes(wsName) ? wsName : "arrange";
      syncWorkspacePills(`daw:${activeDawWorkspace}`);
      if (dawPane) dawPane.setAttribute("data-daw-page", activeDawWorkspace);

      const splitEl = $("lsAuMainSplit");
      const lowerDock = $("lsDawLowerDock");
      const viewBar = $("lsDawWorkspaceViewBar");
      const fxWrap = $("lsDawFxEditorDockWrap");
      const masterWrap = $("lsDawMasterExportDockWrap");
      const collapseBtn = $("lsDawCollapseLowerBtn");
      if (splitEl) splitEl.classList.remove("is-left-collapsed");
      $("lsAuToggleLeftBayBtn")?.classList.remove("is-toggled");

      if (activeDawWorkspace === "arrange") {
        setAuditionCenterMode("multitrack");
        if (viewBar) viewBar.classList.add("ls-is-hidden");
        if (lowerDock) lowerDock.classList.add("ls-is-hidden");
        if (collapseBtn) collapseBtn.textContent = "Show Dock";
      } else if (activeDawWorkspace === "recording") {
        setAuditionCenterMode("multitrack");
        setAuditionLeftTab("files");
        if (viewBar) viewBar.classList.add("ls-is-hidden");
        if (lowerDock) lowerDock.classList.add("ls-is-hidden");
        if (collapseBtn) collapseBtn.textContent = "Show Dock";
      } else if (activeDawWorkspace === "mixing") {
        setAuditionCenterMode("mixer");
        setAuditionLeftTab("fx");
        if (viewBar) viewBar.classList.remove("ls-is-hidden");
        if (lowerDock) lowerDock.classList.remove("ls-is-hidden");
        if (fxWrap) fxWrap.classList.remove("ls-is-hidden");
        if (masterWrap) masterWrap.classList.add("ls-is-hidden");
        if (collapseBtn) collapseBtn.textContent = "Hide Dock";
      } else if (activeDawWorkspace === "mastering") {
        Engine.selectTrack(state, "master");
        setAuditionCenterMode("multitrack");
        setAuditionLeftTab("fx");
        if (viewBar) viewBar.classList.remove("ls-is-hidden");
        if (lowerDock) lowerDock.classList.remove("ls-is-hidden");
        if (fxWrap) fxWrap.classList.remove("ls-is-hidden");
        if (masterWrap) masterWrap.classList.remove("ls-is-hidden");
        if (collapseBtn) collapseBtn.textContent = "Hide Dock";
      }
      updateAllDawUi();
    }

    function switchStudioTab(which, preserveWs) {
      const isDaw = which === "daw";
      if (tabLiveBtn) tabLiveBtn.classList.toggle("is-active", !isDaw);
      if (tabDawBtn) tabDawBtn.classList.toggle("is-active", isDaw);
      if (livePane) livePane.style.display = isDaw ? "none" : "block";
      if (dawPane) dawPane.style.display = isDaw ? "block" : "none";
      if (isDaw) {
        pullMarkersFromStudioBridge();
        if (!preserveWs) setDawWorkspace(activeDawWorkspace || "arrange");
        else updateAllDawUi();
      } else {
        syncWorkspacePills("live:all");
      }
    }

    if (tabLiveBtn) tabLiveBtn.onclick = () => switchStudioTab("live");
    if (tabDawBtn) tabDawBtn.onclick = () => switchStudioTab("daw");

    document.querySelectorAll("[data-studio-ws]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const spec = String(btn.dataset.studioWs || "live:all");
        const parts = spec.split(":");
        if (parts[0] === "daw") {
          switchStudioTab("daw", true);
          setDawWorkspace(parts[1] || "arrange");
        } else {
          switchStudioTab("live");
          window.dispatchEvent(new CustomEvent("ls-select-live-ws", { detail: { section: parts[1] || "all" } }));
        }
      });
    });

    document.querySelectorAll("[data-daw-insp-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeInspTab = btn.dataset.dawInspTab || "track";
        if (activeInspTab === "sends") Engine.selectTrack(state, "master");
        renderRightTrackInspector();
        renderTrackHeaders();
        renderFxRack();
      });
    });
    document.querySelectorAll("[data-daw-sel-trk]").forEach((btn) => {
      btn.addEventListener("click", () => {
        Engine.selectTrack(state, btn.dataset.dawSelTrk);
        selectedFxSlotId = null;
        updateAllDawUi();
      });
    });
    if ($("lsDawInspOpenFxRackBtn")) {
      $("lsDawInspOpenFxRackBtn").onclick = () => {
        setAuditionLeftTab("fx");
        const lowerDock = $("lsDawLowerDock");
        const fxWrap = $("lsDawFxEditorDockWrap");
        if (lowerDock) lowerDock.classList.remove("ls-is-hidden");
        if (fxWrap) fxWrap.classList.remove("ls-is-hidden");
        if ($("lsDawCollapseLowerBtn")) $("lsDawCollapseLowerBtn").textContent = "Hide Dock";
        renderFxRack();
      };
    }
    if ($("lsDawInspDetectBtn")) {
      $("lsDawInspDetectBtn").onclick = () => {
        const tr = Engine.getTrackById(state, state.selectedTrackId);
        if (!tr || tr.role === "master") return;
        if (window.LiveStudioBridge && typeof window.LiveStudioBridge.startTrackAutoDetect === "function") {
          window.LiveStudioBridge.startTrackAutoDetect((valStr, label) => {
            Engine.updateTrackProps(state, tr.id, { inputSource: valStr });
            syncDawHardwareFeedState();
            updateAllDawUi();
            setStatusNotice(`Auto-detected ${label} → ${tr.name}`, false);
          }, tr.name);
        }
      };
    }

    // File loaders
    if ($("lsDawLoadStemsBtn")) {
      $("lsDawLoadStemsBtn").onclick = () => {
        if (openingSession) {
          setStatusNotice("A session is still opening. Wait for it to finish.", true);
          return;
        }
        const f1 = $("lsDawFileCh1Input")?.files?.[0] || null;
        const f2 = $("lsDawFileCh2Input")?.files?.[0] || null;
        if (!f1 && !f2) {
          setStatusNotice("Select Ch 1 WAV and/or Ch 2 WAV first.", true);
          return;
        }
        state.clips = [];
        pruneUnusedSources();
        loadDualStemFiles(f1, f2, "2-Track Stems");
      };
    }

    if ($("lsDawSingleFileInput")) {
      $("lsDawSingleFileInput").onchange = function () {
        const f = this.files && this.files[0];
        if (f && openingSession) {
          setStatusNotice("A session is still opening. Wait for it to finish.", true);
          this.value = "";
          return;
        }
        if (f) loadSingleAudioFile(f, false, null);
        this.value = "";
      };
    }

    if ($("lsDawAppendFileInput")) {
      $("lsDawAppendFileInput").onchange = function () {
        const f = this.files && this.files[0];
        if (f) loadSingleAudioFile(f, true, null);
        this.value = "";
      };
    }

    if ($("lsDawTrackFileInput")) {
      $("lsDawTrackFileInput").onchange = function () {
        const f = this.files && this.files[0];
        const tid = pendingLoadTrackId || state.selectedTrackId;
        pendingLoadTrackId = null;
        if (f && tid && tid !== "master") {
          loadSingleAudioFile(f, true, tid);
        }
        this.value = "";
      };
    }

    // 2-Track Studio Lock (CH1 Vocals + CH2 Instruments)
    if ($("lsDawAddTrackBtn")) {
      $("lsDawAddTrackBtn").onclick = () => {
        setStatusNotice("Studio DAW uses strictly 2 channels: Track 1 (Vocals) and Track 2 (Instruments).", false);
      };
    }

    if ($("lsDawDeleteTrackBtn")) {
      $("lsDawDeleteTrackBtn").onclick = () => {
        setStatusNotice("Track 1 (Vocals) and Track 2 (Instruments) are permanent Studio buses.", false);
      };
    }

    if ($("lsDawSelectMasterBtn")) {
      $("lsDawSelectMasterBtn").onclick = () => {
        Engine.selectTrack(state, "master");
        selectedFxSlotId = null;
        $("lsAuLeftBay")?.classList.remove("is-collapsed");
        $("lsAuToggleLeftBayBtn")?.classList.remove("is-toggled");
        setAuditionLeftTab("fx");
        updateAllDawUi();
        $("lsDawFxRackPanel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      };
    }

    if ($("lsDawFxTrackSelect")) {
      $("lsDawFxTrackSelect").onchange = function () {
        Engine.selectTrack(state, this.value);
        selectedFxSlotId = null;
        updateAllDawUi();
      };
    }

    if ($("lsDawAddFxBtn")) {
      $("lsDawAddFxBtn").onclick = () => {
        const fxType = $("lsDawAddFxSelect")?.value || "eq";
        const slot = Engine.addTrackFx(state, state.selectedTrackId, fxType);
        if (slot) {
          selectedFxSlotId = slot.id;
          if (isPlaying) startPreviewPlayback();
          updateAllDawUi();
        }
      };
    }

    if ($("lsDawImportLiveFxBtn")) {
      $("lsDawImportLiveFxBtn").onclick = importLiveMixerSettingsIntoTracks;
    }

    const CUSTOM_CHAIN_STORAGE_KEY = "bp_daw_custom_chain_presets_v1";
    function loadCustomChainPresets() {
      try {
        const raw = window.localStorage.getItem(CUSTOM_CHAIN_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        return [];
      }
    }
    function saveCustomChainPresets(list) {
      try {
        window.localStorage.setItem(CUSTOM_CHAIN_STORAGE_KEY, JSON.stringify(list));
      } catch (_) { }
    }
    function renderChainPresetOptions(selectedId) {
      const sel = $("lsDawChainPresetSelect");
      if (!sel) return;
      sel.innerHTML = "";
      const builtIns = Dsp && Dsp.DAW_CHAIN_PRESETS ? Object.values(Dsp.DAW_CHAIN_PRESETS) : [];
      builtIns.forEach((p) => {
        const opt = document.createElement("option");
        opt.value = `builtin:${p.id}`;
        opt.textContent = p.label;
        sel.appendChild(opt);
      });
      loadCustomChainPresets().forEach((cp) => {
        const opt = document.createElement("option");
        opt.value = `custom:${cp.id}`;
        opt.textContent = `${cp.label} (Saved)`;
        sel.appendChild(opt);
      });
      if (selectedId) sel.value = selectedId;
    }
    renderChainPresetOptions();

    if ($("lsDawApplyChainPresetBtn")) {
      $("lsDawApplyChainPresetBtn").onclick = () => {
        const val = $("lsDawChainPresetSelect")?.value || "";
        let preset = null;
        if (val.startsWith("builtin:") && Dsp && Dsp.DAW_CHAIN_PRESETS) {
          preset = Dsp.DAW_CHAIN_PRESETS[val.slice(8)];
        } else if (val.startsWith("custom:")) {
          preset = loadCustomChainPresets().find((x) => `custom:${x.id}` === val);
        }
        if (!preset || !Array.isArray(preset.slots)) return;
        const targetTrack = Engine.getTrackById(state, state.selectedTrackId) || state.tracks[0];
        if (!targetTrack) return;
        targetTrack.fxRack = preset.slots
          .map((s) => Dsp.createDefaultFxSlot(s.type, s.params ? { params: s.params, wetDry: s.wetDry } : s))
          .filter(Boolean);
        selectedFxSlotId = targetTrack.fxRack[0] ? targetTrack.fxRack[0].id : null;
        updateAllDawUi();
        if (isPlaying) startPreviewPlayback();
        setStatusNotice(`Applied "${preset.label}" FX chain to ${targetTrack.name}.`, false);
      };
    }
    if ($("lsDawSaveChainPresetBtn")) {
      $("lsDawSaveChainPresetBtn").onclick = async () => {
        const targetTrack = Engine.getTrackById(state, state.selectedTrackId);
        if (!targetTrack || !Array.isArray(targetTrack.fxRack) || targetTrack.fxRack.length === 0) {
          setStatusNotice("Add at least 1 effect to this track before saving a chain preset.", true);
          return;
        }
        const answer = await UiKit.askInPage({
          title: "Save the FX chain preset",
          fields: [{ label: "Preset name", value: `${targetTrack.name} Chain`, required: true }],
          okLabel: "Save"
        });
        const name = answer ? answer[0] : "";
        if (!name || !name.trim()) return;
        const list = loadCustomChainPresets();
        const id = `c-${Date.now().toString(36)}`;
        list.push({
          id,
          label: name.trim(),
          slots: targetTrack.fxRack.map((s) => ({ type: s.type, enabled: s.enabled, wetDry: s.wetDry, params: s.params }))
        });
        saveCustomChainPresets(list);
        renderChainPresetOptions(`custom:${id}`);
        setStatusNotice(`Saved custom FX preset "${name.trim()}".`, false);
      };
    }
    if ($("lsDawExportChainBtn")) {
      $("lsDawExportChainBtn").onclick = () => {
        const targetTrack = Engine.getTrackById(state, state.selectedTrackId);
        if (!targetTrack) return;
        const payload = {
          version: 1,
          label: `${targetTrack.name} FX Rack`,
          slots: (targetTrack.fxRack || []).map((s) => ({ type: s.type, enabled: s.enabled, wetDry: s.wetDry, params: s.params }))
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${targetTrack.name.replace(/[^a-z0-9_-]/gi, "_")}.fxrack.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      };
    }
    if ($("lsDawImportChainInput")) {
      $("lsDawImportChainInput").onchange = async function () {
        const file = this.files && this.files[0];
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          const slots = Array.isArray(parsed.slots) ? parsed.slots : (Array.isArray(parsed) ? parsed : null);
          if (!slots) throw new Error("Invalid FX rack JSON");
          const targetTrack = Engine.getTrackById(state, state.selectedTrackId) || state.tracks[0];
          if (!targetTrack) return;
          targetTrack.fxRack = slots
            .filter((s) => Dsp && Dsp.FX_CATALOG && Dsp.FX_CATALOG[s.type])
            .map((s) => Dsp.createDefaultFxSlot(s.type, { enabled: s.enabled, wetDry: s.wetDry, params: s.params }));
          selectedFxSlotId = targetTrack.fxRack[0] ? targetTrack.fxRack[0].id : null;
          updateAllDawUi();
          if (isPlaying) startPreviewPlayback();
          setStatusNotice(`Imported FX rack onto ${targetTrack.name}.`, false);
        } catch (err) {
          setStatusNotice("FX rack import failed: " + err.message, true);
        } finally {
          this.value = "";
        }
      };
    }

    // Canvas & Zoom Navigator mouse interactions
    const canvas = $("lsDawCanvas");
    const ctxMenu = $("lsDawContextMenu");
    function hideContextMenu() {
      if (ctxMenu) ctxMenu.classList.add("ls-is-hidden");
    }

    if (canvas) {
      function clientXToSec(clientX) {
        const rect = canvas.getBoundingClientRect();
        const layout = Engine.computeTimelineLayout(state.clips);
        const totalDur = Math.max(10, layout.totalDuration);
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        return ratio * totalDur;
      }

      function clientYToTrackId(clientY) {
        const rect = canvas.getBoundingClientRect();
        const y = clientY - rect.top;
        const step = laneHeightPx + 4;
        const idx = Math.floor((y - 28) / step);
        if (idx >= 0 && idx < state.tracks.length) {
          return state.tracks[idx].id;
        }
        return null;
      }

      function maybeSnap(sec) {
        if (!snapEnabled || typeof Engine.snapTime !== "function") return sec;
        return Engine.snapTime(state, sec, { gridEnabled: true, markersEnabled: true, toleranceSec: 0.3 });
      }

      function hitTestClipOnCanvas(clientX, clientY) {
        const rect = canvas.getBoundingClientRect();
        const x = clientX - rect.left;
        const y = clientY - rect.top;
        if (y <= 28) return null;
        const step = laneHeightPx + 4;
        const trIdx = Math.floor((y - 28) / step);
        const tr = state.tracks[trIdx];
        if (!tr) return null;
        const laneY = 28 + trIdx * step + 2;
        if (y < laneY || y > laneY + laneHeightPx) return null;

        const layout = Engine.computeTimelineLayout(state.clips);
        const totalDur = Math.max(10, layout.totalDuration);
        const pxPerSec = canvas.clientWidth / totalDur;
        const items = layout.items.filter((it) => {
          if (it.clip.trackId) return it.clip.trackId === tr.id;
          return (tr.role === "ch1" && trIdx === 0) || (tr.role === "ch2" && trIdx === 1) || trIdx === 0;
        });

        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i];
          const cx = it.timelineStart * pxPerSec;
          const cw = Math.max(4, it.duration * pxPerSec);
          if (x < cx - 3 || x > cx + cw + 3) continue;
          const hdrH = 18;
          const fiPx = (Number(it.clip.fadeInSec) || 0) * pxPerSec;
          const foPx = (Number(it.clip.fadeOutSec) || 0) * pxPerSec;
          if (x >= cx + Math.min(cw - 10, fiPx) - 2 && x <= cx + Math.min(cw - 4, fiPx + 10) && y >= laneY + hdrH - 8 && y <= laneY + hdrH + 5) {
            return { part: "fade-in", item: it, pxPerSec };
          }
          if (x >= cx + Math.max(2, cw - foPx - 10) && x <= cx + cw - foPx + 4 && y >= laneY + hdrH - 8 && y <= laneY + hdrH + 5) {
            return { part: "fade-out", item: it, pxPerSec };
          }
          if (x <= cx + 6) return { part: "trim-left", item: it, pxPerSec };
          if (x >= cx + cw - 6) return { part: "trim-right", item: it, pxPerSec };
          if (y <= laneY + hdrH) return { part: "header", item: it, pxPerSec };
          return { part: "body", item: it, pxPerSec };
        }
        return null;
      }

      // A dragged clip edge is one Trim Clip step: the clip goes back to where the drag began, and Engine.trimClip
      // applies the new edge, with its undo step and the markers after the clip moved with the audio. The drag
      // changed the clip by itself: there was no undo, and the markers kept their old times, so the published
      // timestamps were off by the trimmed length (audit P7.7).
      function commitClipEdgeDrag(drag) {
        const c = state.clips.find((x) => x.id === drag.clipId);
        if (!c) return;
        const edges = { newSourceStart: c.sourceStart, newSourceEnd: c.sourceEnd };
        const offset = c.timelineOffsetSec;
        c.sourceStart = drag.origSourceStart;
        c.sourceEnd = drag.origSourceEnd;
        if (c.trackId) c.timelineOffsetSec = drag.origTimelineOffsetSec;
        if (!Engine.trimClip(state, drag.clipId, edges)) return;
        // A clip on a track of its own keeps its audio in place: its left edge moved along the timeline.
        const trimmed = state.clips.find((x) => x.id === drag.clipId);
        if (trimmed && trimmed.trackId) trimmed.timelineOffsetSec = offset;
        pushMarkersToStudioBridge();
      }

      canvas.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        if (!ctxMenu) return;
        const clickSec = maybeSnap(clientXToSec(ev.clientX));
        const clipHit = hitTestClipOnCanvas(ev.clientX, ev.clientY);
        if (clipHit) {
          syncClipSelection(clipHit.item.clip.id, false);
          renderClipInspector();
          drawCanvas();
        }
        playheadSec = clickSec;
        const items = [
          { label: "Split Clip at Cursor", kbd: "Ctrl+K", fn: () => $("lsDawSplitBtn")?.click() },
          {
            label: "Razor All Tracks Here",
            kbd: "Ctrl+Shift+K",
            fn: () => {
              if (typeof Engine.splitAllAt === "function" && Engine.splitAllAt(state, clickSec) > 0) updateAllDawUi();
            }
          },
          { label: "Ripple Delete", kbd: "Shift+Bksp", fn: () => (selectionStart != null && selectionEnd != null && Math.abs(selectionEnd - selectionStart) >= 0.1 ? $("lsDawRippleCutBtn")?.click() : $("lsDawDeleteClipBtn")?.click()) },
          {
            label: "Delete Selected Clip",
            kbd: "Del",
            fn: () => {
              if (selectedClipId && typeof Engine.deleteClipNonRipple === "function" && Engine.deleteClipNonRipple(state, selectedClipId)) {
                selectedClipId = state.clips[0] ? state.clips[0].id : null;
                updateAllDawUi();
              }
            }
          },
          { label: "Duplicate Clip", kbd: "Ctrl+D", fn: () => $("lsDawDupClipBtn")?.click() },
          { label: "Normalize Clip (-1 dBTP)", kbd: "", fn: () => $("lsDawNormClipBtn")?.click() },
          { label: "Add Marker Here", kbd: "M", fn: () => $("lsDawAddMarkerBtn")?.click() },
          { label: "Zoom to Selection", kbd: ";", fn: () => $("lsDawZoomSelBtn")?.click() },
          { label: "Zoom Out Full Session", kbd: "\\", fn: () => $("lsDawZoomFitBtn")?.click() }
        ];
        ctxMenu.innerHTML = "";
        items.forEach((it) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "ls-au-ctx-item";
          btn.innerHTML = `${it.label}<span>${it.kbd}</span>`;
          btn.onclick = () => {
            hideContextMenu();
            it.fn();
          };
          ctxMenu.appendChild(btn);
        });
        ctxMenu.style.left = `${Math.min(window.innerWidth - 220, ev.clientX)}px`;
        ctxMenu.style.top = `${Math.min(window.innerHeight - 280, ev.clientY)}px`;
        ctxMenu.classList.remove("ls-is-hidden");
      });

      document.addEventListener("click", (ev) => {
        if (ctxMenu && !ev.target.closest("#lsDawContextMenu")) hideContextMenu();
      });

      canvas.addEventListener("mouseleave", () => {
        if (razorHoverSec != null) {
          razorHoverSec = null;
          drawCanvas();
        }
      });

      canvas.addEventListener("mousedown", (ev) => {
        hideContextMenu();
        if (ev.button === 2) return;
        const rect = canvas.getBoundingClientRect();
        const y = ev.clientY - rect.top;
        const clickSec = maybeSnap(clientXToSec(ev.clientX));

        // Top Ruler Scrubbing & Marker Click/Alt-Delete
        if (y <= 28) {
          const layout = Engine.computeTimelineLayout(state.clips);
          const pxPerSec = canvas.clientWidth / Math.max(10, layout.totalDuration);
          const hitMarker = (state.markers || []).find((m) => Math.abs(m.start_seconds * pxPerSec - (ev.clientX - rect.left)) < 18);
          if (hitMarker) {
            if (ev.altKey && typeof Engine.removeMarker === "function") {
              Engine.removeMarker(state, hitMarker.id);
              pushMarkersToStudioBridge();
              updateAllDawUi();
              return;
            }
            playheadSec = hitMarker.start_seconds;
            updateAllDawUi();
            if (isPlaying) startPreviewPlayback();
            return;
          }
          isScrubbingPlayhead = true;
          playheadSec = clickSec;
          updateTransportReadout(layout.totalDuration);
          drawCanvas();
          return;
        }

        const clickedTrack = clientYToTrackId(ev.clientY);
        if (clickedTrack && clickedTrack !== state.selectedTrackId) {
          Engine.selectTrack(state, clickedTrack);
          renderTrackHeaders();
          renderFxRack();
        }

        // Razor Tool (R): Click splits target clip, Shift+Click splits ALL tracks
        if (activeTool === "razor") {
          if (ev.shiftKey && typeof Engine.splitAllAt === "function") {
            if (Engine.splitAllAt(state, clickSec) > 0) updateAllDawUi();
          } else if (Engine.splitAt(state, clickSec, clickedTrack || state.selectedTrackId)) {
            updateAllDawUi();
          } else {
            setStatusNotice("Click inside a clip body away from edges to cut with Razor.", true);
          }
          return;
        }

        if (showAutomation && clickedTrack && typeof Engine.addAutomationPoint === "function") {
          const trIdx = state.tracks.findIndex((t) => t.id === clickedTrack);
          const laneTop = 28 + Math.max(0, trIdx) * (laneHeightPx + 4) + 2;
          const tr = Engine.getTrackById(state, clickedTrack);
          const meta = getAutoLaneMeta(activeAutoLane, tr);
          const relY = Math.max(0, Math.min(1, 1 - (y - laneTop - 8) / Math.max(16, laneHeightPx - 16)));
          const val = Math.round((meta.min + relY * (meta.max - meta.min)) * 10) / 10;
          const pts = (tr && tr.automation && tr.automation[activeAutoLane]) || [];
          const layout = Engine.computeTimelineLayout(state.clips);
          const tolSec = (10 / Math.max(1, rect.width)) * Math.max(10, layout.totalDuration);
          const near = pts.find((p) => Math.abs((p.timeSec ?? 0) - clickSec) < tolSec);
          if (ev.altKey) {
            if (near) Engine.removeAutomationPoint(state, clickedTrack, activeAutoLane, near.id);
          } else if (near) {
            draggingAutoPoint = { trackId: clickedTrack, ptId: near.id, laneTop };
            return;
          } else {
            Engine.addAutomationPoint(state, clickedTrack, activeAutoLane, clickSec, val);
          }
          updateAllDawUi();
          return;
        }

        const clipHit = hitTestClipOnCanvas(ev.clientX, ev.clientY);

        // Slip Tool (Y) or Alt+Shift+Drag slips audio content inside clip
        if ((activeTool === "slip" || (ev.altKey && ev.shiftKey)) && clipHit) {
          syncClipSelection(clipHit.item.clip.id, ev.shiftKey);
          isSlipDragging = true;
          dragAnchorSec = clientXToSec(ev.clientX);
          slipAccumSec = 0;
          return;
        }

        // Move Tool (V) or Audition Smart Header/Trim/Fade handles in Time Tool (T)
        if (clipHit && (activeTool === "move" || clipHit.part !== "body")) {
          const it = clipHit.item;
          syncClipSelection(it.clip.id, ev.shiftKey);
          clipDragState = {
            mode: clipHit.part === "header" || clipHit.part === "body" ? "move" : clipHit.part,
            clipId: it.clip.id,
            grabOffsetSec: clientXToSec(ev.clientX) - it.timelineStart,
            origStartSec: it.timelineStart,
            origEndSec: it.timelineEnd,
            origSourceStart: it.clip.sourceStart,
            origSourceEnd: it.clip.sourceEnd,
            origTimelineOffsetSec: it.clip.timelineOffsetSec,
            didPushUndo: false
          };
          renderClipInspector();
          drawCanvas();
          return;
        }

        isDraggingSelection = true;
        dragAnchorSec = clickSec;
        selectionStart = dragAnchorSec;
        selectionEnd = dragAnchorSec;
      });

      window.addEventListener("mousemove", (ev) => {
        if (activeTool === "razor" && ev.target === canvas) {
          razorHoverSec = maybeSnap(clientXToSec(ev.clientX));
          razorHoverAll = Boolean(ev.shiftKey);
          drawCanvas();
        }
        if (clipDragState) {
          const c = state.clips.find((x) => x.id === clipDragState.clipId);
          if (!c) { clipDragState = null; return; }
          const curRawSec = clientXToSec(ev.clientX);
          if (clipDragState.mode === "move" && typeof Engine.moveClip === "function") {
            const targetStart = maybeSnap(Math.max(0, curRawSec - clipDragState.grabOffsetSec));
            const targetTrack = clientYToTrackId(ev.clientY);
            Engine.moveClip(state, c.id, targetStart, targetTrack, { recordUndo: !clipDragState.didPushUndo });
            clipDragState.didPushUndo = true;
            canvas.style.cursor = "grabbing";
            drawCanvas();
          } else if (clipDragState.mode === "fade-in") {
            const nextFade = Math.max(0, Math.min(8, Math.round((curRawSec - clipDragState.origStartSec) * 10) / 10));
            Engine.updateClipProps(state, c.id, { fadeInSec: nextFade }, { recordUndo: !clipDragState.didPushUndo });
            clipDragState.didPushUndo = true;
            renderClipInspector();
            drawCanvas();
          } else if (clipDragState.mode === "fade-out") {
            const nextFade = Math.max(0, Math.min(8, Math.round((clipDragState.origEndSec - curRawSec) * 10) / 10));
            Engine.updateClipProps(state, c.id, { fadeOutSec: nextFade }, { recordUndo: !clipDragState.didPushUndo });
            clipDragState.didPushUndo = true;
            renderClipInspector();
            drawCanvas();
          } else if (clipDragState.mode === "trim-left") {
            const delta = curRawSec - clipDragState.origStartSec;
            const ns = Math.max(0, Math.min(clipDragState.origSourceEnd - 0.15, clipDragState.origSourceStart + delta));
            c.sourceStart = ns;
            if (c.trackId) c.timelineOffsetSec = Math.max(0, clipDragState.origStartSec + (ns - clipDragState.origSourceStart));
            drawCanvas();
          } else if (clipDragState.mode === "trim-right") {
            const src = state.sources[c.sourceId];
            const maxEnd = src ? src.duration : clipDragState.origSourceEnd;
            const delta = curRawSec - clipDragState.origEndSec;
            c.sourceEnd = Math.min(maxEnd, Math.max(c.sourceStart + 0.15, clipDragState.origSourceEnd + delta));
            drawCanvas();
          }
          return;
        }
        if (isScrubbingPlayhead) {
          playheadSec = maybeSnap(clientXToSec(ev.clientX));
          const layout = Engine.computeTimelineLayout(state.clips);
          updateTransportReadout(layout.totalDuration);
          drawCanvas();
          return;
        }
        if (draggingAutoPoint && typeof Engine.updateAutomationPoint === "function") {
          const rect = canvas.getBoundingClientRect();
          const y = ev.clientY - rect.top;
          const tr = Engine.getTrackById(state, draggingAutoPoint.trackId);
          const meta = getAutoLaneMeta(activeAutoLane, tr);
          const relY = Math.max(0, Math.min(1, 1 - (y - draggingAutoPoint.laneTop - 8) / Math.max(16, laneHeightPx - 16)));
          const val = Math.round((meta.min + relY * (meta.max - meta.min)) * 10) / 10;
          Engine.updateAutomationPoint(state, draggingAutoPoint.trackId, activeAutoLane, draggingAutoPoint.ptId, {
            timeSec: maybeSnap(clientXToSec(ev.clientX)),
            value: val
          });
          drawCanvas();
          return;
        }
        if (isSlipDragging && selectedClipId) {
          const curSec = clientXToSec(ev.clientX);
          const delta = curSec - dragAnchorSec - slipAccumSec;
          if (Math.abs(delta) >= 0.02 && Engine.slipClip(state, selectedClipId, -delta)) {
            slipAccumSec += delta;
            renderClipInspector();
            drawCanvas();
          }
          return;
        }
        if (!isDraggingSelection) return;
        selectionEnd = maybeSnap(clientXToSec(ev.clientX));
        syncRangeDigits();
        drawCanvas();
      });

      window.addEventListener("mouseup", (ev) => {
        if (clipDragState) {
          const drag = clipDragState;
          clipDragState = null;
          if (drag.mode === "trim-left" || drag.mode === "trim-right") commitClipEdgeDrag(drag);
          setAuditionTool(activeTool);
          updateAllDawUi();
          return;
        }
        if (isScrubbingPlayhead) {
          isScrubbingPlayhead = false;
          if (isPlaying) startPreviewPlayback();
          return;
        }
        if (draggingAutoPoint) {
          draggingAutoPoint = null;
          updateAllDawUi();
          return;
        }
        if (isSlipDragging) {
          isSlipDragging = false;
          updateAllDawUi();
          return;
        }
        if (!isDraggingSelection) return;
        isDraggingSelection = false;
        const upSec = maybeSnap(clientXToSec(ev.clientX));
        if (Math.abs(upSec - dragAnchorSec) < 0.15) {
          selectionStart = null;
          selectionEnd = null;
          playheadSec = upSec;
          const layout = Engine.computeTimelineLayout(state.clips);
          const hit =
            layout.items.find(
              (it) => it.clip.trackId === state.selectedTrackId && upSec >= it.timelineStart && upSec <= it.timelineEnd
            ) ||
            layout.items.find(
              (it) => upSec >= it.timelineStart && upSec <= it.timelineEnd
            );
          if (hit) syncClipSelection(hit.clip.id, ev.shiftKey);
          if (isPlaying) startPreviewPlayback();
        } else {
          selectionStart = Math.min(dragAnchorSec, upSec);
          selectionEnd = Math.max(dragAnchorSec, upSec);
          playheadSec = selectionStart;
        }
        updateAllDawUi();
      });

      const wrapEl = $("lsDawCanvasWrap");
      if (wrapEl) {
        wrapEl.addEventListener("wheel", (ev) => {
          if (!ev.ctrlKey && !ev.metaKey) return;
          ev.preventDefault();
          const factor = ev.deltaY < 0 ? 1.25 : 0.8;
          zoomLevel = Math.max(1, Math.min(20, Math.round(zoomLevel * factor * 10) / 10));
          drawCanvas();
        }, { passive: false });
        wrapEl.addEventListener("scroll", () => drawNavigatorCanvas());
      }

      const navCanvas = $("lsDawNavigatorCanvas");
      if (navCanvas && wrapEl) {
        const panNav = (clientX) => {
          const rect = navCanvas.getBoundingClientRect();
          const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
          wrapEl.scrollLeft = Math.max(0, frac * wrapEl.scrollWidth - wrapEl.clientWidth * 0.5);
          drawNavigatorCanvas();
        };
        navCanvas.addEventListener("mousedown", (ev) => { isNavDragging = true; panNav(ev.clientX); });
        window.addEventListener("mousemove", (ev) => { if (isNavDragging) panNav(ev.clientX); });
        window.addEventListener("mouseup", () => { isNavDragging = false; });
      }
    }

    // Audition CC Mode, Panel Tabs & Tools
    if ($("lsDawModeMultitrackBtn")) {
      $("lsDawModeMultitrackBtn").onclick = () => setAuditionCenterMode("multitrack");
    }
    if ($("lsDawModeMixerBtn")) {
      $("lsDawModeMixerBtn").onclick = () => setAuditionCenterMode("mixer");
    }
    if ($("lsAuToggleLeftBayBtn")) {
      $("lsAuToggleLeftBayBtn").onclick = () => {
        const split = $("lsAuMainSplit");
        const collapsed = split ? split.classList.toggle("is-left-collapsed") : false;
        $("lsAuToggleLeftBayBtn")?.classList.toggle("is-toggled", collapsed);
        window.requestAnimationFrame(() => drawCanvas());
      };
    }
    document.querySelectorAll("[data-daw-tool]").forEach((btn) => {
      btn.addEventListener("click", () => setAuditionTool(btn.dataset.dawTool));
    });
    document.querySelectorAll("[data-au-left-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("lsAuMainSplit")?.classList.remove("is-left-collapsed");
        $("lsAuToggleLeftBayBtn")?.classList.remove("is-toggled");
        setAuditionLeftTab(btn.dataset.auLeftTab);
      });
    });

    // Toolbar buttons
    if ($("lsDawPlayBtn")) {
      $("lsDawPlayBtn").onclick = () => {
        if (isPlaying || shuttleReverseRaf) {
          stopPreviewPlayback();
        } else {
          shuttleSpeed = 1.0;
          startPreviewPlayback();
        }
      };
    }
    if ($("lsDawGoStartBtn")) {
      $("lsDawGoStartBtn").onclick = () => {
        stopPreviewPlayback();
        playheadSec = 0;
        const wrap = $("lsDawCanvasWrap");
        if (wrap) wrap.scrollLeft = 0;
        updateAllDawUi();
      };
    }
    if ($("lsDawGoEndBtn")) {
      $("lsDawGoEndBtn").onclick = () => {
        stopPreviewPlayback();
        const layout = Engine.computeTimelineLayout(state.clips);
        playheadSec = layout.totalDuration || 0;
        updateAllDawUi();
      };
    }
    if ($("lsDawShuttleRevBtn")) {
      $("lsDawShuttleRevBtn").onclick = () => stepShuttle(-1);
    }
    if ($("lsDawShuttleFwdBtn")) {
      $("lsDawShuttleFwdBtn").onclick = () => stepShuttle(1);
    }
    if ($("lsDawRecordBtn")) {
      $("lsDawRecordBtn").onclick = () => {
        if (isRecording) stopDawMultitrackRecording();
        else startDawMultitrackRecording();
      };
    }
    if ($("lsDawStopBtn")) {
      $("lsDawStopBtn").onclick = () => {
        if (isRecording) {
          stopDawMultitrackRecording();
          return;
        }
        stopPreviewPlayback();
        playheadSec = 0;
        updateAllDawUi();
      };
    }
    if ($("lsDawLoopBtn")) {
      $("lsDawLoopBtn").onclick = () => {
        if (typeof Engine.setLoopRegion !== "function") return;
        const curReg = state.loopRegion || {};
        const curEnabled = Boolean(curReg.enabled);
        const startSec = selectionStart != null && selectionEnd != null && Math.abs(selectionEnd - selectionStart) >= 0.2
          ? Math.min(selectionStart, selectionEnd)
          : (curReg.startSec || 0);
        const layout = Engine.computeTimelineLayout(state.clips);
        const endSec = selectionStart != null && selectionEnd != null && Math.abs(selectionEnd - selectionStart) >= 0.2
          ? Math.max(selectionStart, selectionEnd)
          : (curReg.endSec > startSec + 0.2 ? curReg.endSec : Math.max(startSec + 2, layout.totalDuration || 10));
        Engine.setLoopRegion(state, { enabled: !curEnabled, startSec, endSec });
        updateAllDawUi();
        if (isPlaying) startPreviewPlayback();
      };
    }
    if ($("lsDawSnapBtn")) {
      $("lsDawSnapBtn").onclick = () => {
        snapEnabled = !snapEnabled;
        updateAllDawUi();
        setStatusNotice(`Timeline Snap to Grid/Markers: ${snapEnabled ? "ON" : "OFF"}`, false);
      };
    }
    if ($("lsDawDupClipBtn")) {
      $("lsDawDupClipBtn").onclick = () => {
        if (!selectedClipId || typeof Engine.duplicateClip !== "function") return;
        const copy = Engine.duplicateClip(state, selectedClipId);
        if (copy) {
          syncClipSelection(copy.id);
          updateAllDawUi();
          setStatusNotice(`Duplicated clip "${copy.label}".`, false);
        }
      };
    }
    if ($("lsDawJoinClipsBtn")) {
      $("lsDawJoinClipsBtn").onclick = () => {
        if (typeof Engine.joinClips !== "function") return;
        const ids = selectedClipIds.size >= 2 ? Array.from(selectedClipIds) : [selectedClipId].filter(Boolean);
        const merged = Engine.joinClips(state, ids);
        if (merged) {
          syncClipSelection(merged.id);
          updateAllDawUi();
          setStatusNotice(`Joined clips into "${merged.label}".`, false);
        } else {
          setStatusNotice("Select 2+ clips from the same stem/track (or select the first of two adjacent clips) to join.", true);
        }
      };
    }
    if ($("lsDawCutClipBtn")) {
      $("lsDawCutClipBtn").onclick = () => {
        const ids = selectedClipIds.size > 0 ? Array.from(selectedClipIds) : [selectedClipId].filter(Boolean);
        if (!ids.length || typeof Engine.cutClips !== "function") return;
        const n = Engine.cutClips(state, ids);
        if (n > 0) {
          syncClipSelection(state.clips[0] ? state.clips[0].id : null);
          updateAllDawUi();
          setStatusNotice(`Cut ${n} clip(s) to clipboard.`, false);
        }
      };
    }
    if ($("lsDawCopyClipBtn")) {
      $("lsDawCopyClipBtn").onclick = () => {
        const ids = selectedClipIds.size > 0 ? Array.from(selectedClipIds) : [selectedClipId].filter(Boolean);
        if (!ids.length || typeof Engine.copyClips !== "function") return;
        const n = Engine.copyClips(state, ids);
        clipboardClips = ids;
        setStatusNotice(`Copied ${n} clip(s) to clipboard.`, false);
      };
    }
    if ($("lsDawPasteClipBtn")) {
      $("lsDawPasteClipBtn").onclick = () => {
        if (typeof Engine.pasteClips !== "function") return;
        const pasted = Engine.pasteClips(state, playheadSec, state.selectedTrackId);
        if (pasted.length > 0) {
          syncClipSelection(pasted[0].id);
          updateAllDawUi();
          setStatusNotice(`Pasted ${pasted.length} clip(s) at ${formatTimecode(playheadSec, true)}.`, false);
        }
      };
    }
    if ($("lsDawRangeNormBtn")) {
      $("lsDawRangeNormBtn").onclick = () => {
        if (selectionStart == null || selectionEnd == null || Math.abs(selectionEnd - selectionStart) < 0.08) {
          setStatusNotice("Drag a selection range (or set In/Out) first to normalize a range.", true);
          return;
        }
        const a = Math.min(selectionStart, selectionEnd);
        const b = Math.max(selectionStart, selectionEnd);
        const layout = Engine.computeTimelineLayout(state.clips);
        let maxPeakDb = -80;
        layout.items.forEach((it) => {
          if (it.timelineEnd <= a || it.timelineStart >= b) return;
          const src = sourceBuffers[it.clip.sourceId];
          const buf = src && (src.stereo || src.ch1 || src.ch2);
          if (!buf) return;
          const clipRel0 = Math.max(0, a - it.timelineStart);
          const clipRel1 = Math.min(it.duration, b - it.timelineStart);
          const s0 = Math.max(0, Math.floor((it.clip.sourceStart + clipRel0) * buf.sampleRate));
          const s1 = Math.min(buf.length, Math.ceil((it.clip.sourceStart + clipRel1) * buf.sampleRate));
          if (s1 <= s0) return;
          const pkDb = truePeakDbInRange(buf, s0, s1);
          const effDb = pkDb + (Number(it.clip.gainDb) || 0);
          if (effDb > maxPeakDb) maxPeakDb = effDb;
        });
        const deltaDb = Math.max(-18, Math.min(18, -1.0 - maxPeakDb));
        const mod = typeof Engine.applyRangeGain === "function"
          ? Engine.applyRangeGain(state, a, b, deltaDb, state.selectedTrackId)
          : 0;
        if (mod > 0) {
          updateAllDawUi();
          setStatusNotice(`Normalized range (${deltaDb >= 0 ? "+" : ""}${deltaDb.toFixed(1)} dB across ${mod} segment(s)).`, false);
        }
      };
    }
    if ($("lsDawPrevMarkerBtn")) {
      $("lsDawPrevMarkerBtn").onclick = () => {
        const list = (state.markers || []).filter((m) => m.start_seconds < playheadSec - 0.15);
        if (list.length > 0) {
          playheadSec = list[list.length - 1].start_seconds;
          updateAllDawUi();
          if (isPlaying) startPreviewPlayback();
        }
      };
    }
    if ($("lsDawNextMarkerBtn")) {
      $("lsDawNextMarkerBtn").onclick = () => {
        const nextM = (state.markers || []).find((m) => m.start_seconds > playheadSec + 0.15);
        if (nextM) {
          playheadSec = nextM.start_seconds;
          updateAllDawUi();
          if (isPlaying) startPreviewPlayback();
        }
      };
    }
    if ($("lsDawSlipBackBtn")) {
      $("lsDawSlipBackBtn").onclick = (ev) => {
        if (!selectedClipId || typeof Engine.slipClip !== "function") return;
        const delta = ev.shiftKey ? -0.25 : -0.05;
        if (Engine.slipClip(state, selectedClipId, delta)) updateAllDawUi();
      };
    }
    if ($("lsDawSlipFwdBtn")) {
      $("lsDawSlipFwdBtn").onclick = (ev) => {
        if (!selectedClipId || typeof Engine.slipClip !== "function") return;
        const delta = ev.shiftKey ? 0.25 : 0.05;
        if (Engine.slipClip(state, selectedClipId, delta)) updateAllDawUi();
      };
    }
    if ($("lsDawNudgeBackBtn")) {
      $("lsDawNudgeBackBtn").onclick = (ev) => {
        if (!selectedClipId || typeof Engine.nudgeClip !== "function") return;
        const delta = ev.shiftKey ? -0.25 : -0.025;
        if (Engine.nudgeClip(state, selectedClipId, delta)) {
          updateAllDawUi();
        }
      };
    }
    if ($("lsDawNudgeFwdBtn")) {
      $("lsDawNudgeFwdBtn").onclick = (ev) => {
        if (!selectedClipId || typeof Engine.nudgeClip !== "function") return;
        const delta = ev.shiftKey ? 0.25 : 0.025;
        if (Engine.nudgeClip(state, selectedClipId, delta)) {
          updateAllDawUi();
        }
      };
    }
    if ($("lsDawNormClipBtn")) {
      $("lsDawNormClipBtn").onclick = () => {
        if (!selectedClipId || typeof Engine.normalizeClip !== "function") return;
        const clip = state.clips.find((c) => c.id === selectedClipId);
        const src = clip ? sourceBuffers[clip.sourceId] : null;
        if (!clip || !src) return;
        const buf = src.stereo || src.ch1 || src.ch2;
        if (!buf) return;
        const s0 = Math.max(0, Math.floor(clip.sourceStart * buf.sampleRate));
        const s1 = Math.min(buf.length, Math.ceil(clip.sourceEnd * buf.sampleRate));
        const peakDb = truePeakDbInRange(buf, s0, s1);
        if (Engine.normalizeClip(state, clip.id, -1.0, peakDb)) {
          updateAllDawUi();
          setStatusNotice(`Normalized "${clip.label}" to -1.0 dBTP (${clip.gainDb > 0 ? "+" : ""}${clip.gainDb.toFixed(1)} dB).`, false);
        }
      };
    }
    if ($("lsDawAutoToggleBtn")) {
      $("lsDawAutoToggleBtn").onclick = () => {
        showAutomation = !showAutomation;
        updateAllDawUi();
      };
    }
    if ($("lsDawAutoLaneSelect")) {
      $("lsDawAutoLaneSelect").onchange = function () {
        activeAutoLane = this.value || "gain";
        if (!showAutomation) showAutomation = true;
        updateAllDawUi();
      };
    }
    if ($("lsDawAutoClearBtn")) {
      $("lsDawAutoClearBtn").onclick = () => {
        if (typeof Engine.clearAutomationLane === "function" && Engine.clearAutomationLane(state, state.selectedTrackId, activeAutoLane)) {
          updateAllDawUi();
          setStatusNotice(`Cleared ${activeAutoLane} automation points on selected track.`, false);
        }
      };
    }
    if ($("lsDawHistoryBtn")) {
      $("lsDawHistoryBtn").onclick = (ev) => {
        ev.stopPropagation();
        historyMenuOpen = !historyMenuOpen;
        renderHistoryMenu();
      };
      document.addEventListener("click", (ev) => {
        if (historyMenuOpen && !ev.target.closest(".ls-daw-history-wrap")) {
          historyMenuOpen = false;
          renderHistoryMenu();
        }
      });
    }
    if ($("lsDawRulerModeSelect")) {
      $("lsDawRulerModeSelect").onchange = function () {
        if (typeof Engine.setTimelineConfig === "function") {
          Engine.setTimelineConfig(state, { rulerMode: this.value });
          updateAllDawUi();
        }
      };
    }
    if ($("lsDawBpmInput")) {
      $("lsDawBpmInput").onchange = function () {
        if (typeof Engine.setTimelineConfig === "function") {
          Engine.setTimelineConfig(state, { bpm: Number(this.value) || 96 });
          updateAllDawUi();
        }
      };
    }
    if ($("lsDawTrackHeightBtn")) {
      $("lsDawTrackHeightBtn").onclick = () => {
        laneHeightPx = laneHeightPx === 128 ? 156 : (laneHeightPx === 156 ? 188 : 128);
        updateAllDawUi();
      };
    }
    if ($("lsDawWaveScaleBtn")) {
      $("lsDawWaveScaleBtn").onclick = () => {
        waveScale = waveScale === 1 ? 2 : (waveScale === 2 ? 4 : 1);
        updateAllDawUi();
      };
    }
    if ($("lsDawSaveProjectBtn")) {
      $("lsDawSaveProjectBtn").onclick = async () => {
        if (typeof Engine.exportProjectManifest !== "function") return;
        const meta =
          window.LiveStudioBridge && typeof window.LiveStudioBridge.getSessionMeta === "function"
            ? window.LiveStudioBridge.getSessionMeta()
            : {};
        const sDate = meta.sessionDate || new Date().toISOString().slice(0, 10);
        const manifest = Engine.exportProjectManifest(state, meta);
        const projectUid = meta.projectUid || `proj_${sDate}_${Date.now()}`;
        manifest.projectUid = projectUid;
        try {
          window.localStorage.setItem(`bp_daw_project_${sDate}`, JSON.stringify(manifest));
        } catch (_) { }
        let savedLocal = false;
        if (window.LiveStudioRecorder && typeof window.LiveStudioRecorder.saveArtifactFile === "function") {
          savedLocal = await window.LiveStudioRecorder.saveArtifactFile(DAW_PROJECT_FILENAME, JSON.stringify(manifest, null, 2)).catch(() => false);
        }
        if (savedLocal && Journal) {
          const store = await sessionJournalStore({ sessionDate: sDate, sessionUid: meta.projectUid || null });
          if (store) await store.update((j, c) => Journal.recordProject(j, { file: DAW_PROJECT_FILENAME, markerCount: state.markers.length }, c)).catch(() => { });
        }
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          setStatusNotice(`Saved Studio Project locally (${savedLocal ? "SSD + browser cache" : "browser cache"}; offline mode).`, false);
          return;
        }
        try {
          const csrfMeta = document.querySelector('meta[name="csrf-token"]');
          const headers = { "Content-Type": "application/json" };
          if (csrfMeta) headers["X-CSRF-Token"] = csrfMeta.content;
          const res = await fetch("/api/admin/live-stream/projects", {
            method: "POST",
            credentials: "same-origin",
            headers,
            body: JSON.stringify({
              projectUid,
              sessionDate: sDate,
              title: meta.title || `Studio Project ${sDate}`,
              manifest
            })
          });
          const data = await res.json();
          if (!res.ok || !data.success) throw new Error(data.error || "Save project failed");
          setStatusNotice(`Saved Studio Project "${manifest.projectUid}" to DB & local folder.`, false);
        } catch (err) {
          setStatusNotice(`Saved locally; DB sync pending (${err.message}).`, false);
        }
      };
    }
    // A saved project names its audio by source id, but stems decoded after a reload get a new id. Every
    // source the project uses is pointed at the loaded audio: the same id, else the loaded recording of the
    // same kind and length (the session's own stems). Without this the clips would render silence.
    function bindProjectSources() {
      const loaded = Object.keys(sourceBuffers);
      const missing = [];
      Object.keys(state.sources || {}).forEach((id) => {
        if (sourceBuffers[id]) return;
        const want = state.sources[id];
        if (!state.clips.some((c) => c.sourceId === id)) return;
        const match = loaded.find((k) => {
          const b = sourceBuffers[k];
          return b && Boolean(b.hasTwoTracks) === Boolean(want.hasTwoTracks) && Math.abs((Number(b.duration) || 0) - (Number(want.duration) || 0)) < 0.05;
        });
        if (match) sourceBuffers[id] = sourceBuffers[match];
        else missing.push(want.name || id);
      });
      return missing;
    }

    async function hydrateAndApplyManifest(manifest, sDate, originLabel) {
      if (!manifest || typeof Engine.importProjectManifest !== "function") return false;
      let importReport;
      try {
        importReport = Engine.importProjectManifest(state, manifest);
      } catch (err) {
        setStatusNotice(err.message, true);
        return false;
      }
      if (importReport && importReport.droppedPlugins && importReport.droppedPlugins.length > 0) {
        setStatusNotice(
          `Project opened. Removed unsupported plugin(s): ${importReport.droppedPlugins.join(", ")}.`,
          true
        );
      }
      if (Object.keys(sourceBuffers).length === 0 && window.LiveStudioRecorder && typeof window.LiveStudioRecorder.readFileFromSessionDir === "function") {
        const ch1Name = manifest.localFiles?.ch1Dry || "Ch1_Vocals_DRY.wav";
        const ch2Name = manifest.localFiles?.ch2Dry || "Ch2_Instruments_DRY.wav";
        const [f1, f2] = await Promise.all([
          window.LiveStudioRecorder.readFileFromSessionDir(ch1Name),
          window.LiveStudioRecorder.readFileFromSessionDir(ch2Name)
        ]);
        if (f1 || f2) {
          const oldClips = state.clips;
          await loadDualStemFiles(f1, f2, `${sDate} Recording`);
          if (oldClips.length > 0) state.clips = oldClips;
        }
      }
      const missingAudio = bindProjectSources();
      updateAllDawUi();
      if (missingAudio.length > 0) {
        setStatusNotice(`Loaded Studio Project (${originLabel}) for ${sDate}, but this audio is not loaded: ${missingAudio.join(", ")}. Open the session's recording (or the file) first, then load the project again.`, true);
      } else {
        setStatusNotice(`Loaded Studio Project (${originLabel}) for ${sDate}.`, false);
      }
      return true;
    }

    hydrateManifestImpl = hydrateAndApplyManifest;
    probeExportFormats().catch(() => { });
    // Choosing a format says how big the file will be for this session.
    if ($("lsDawExportFormatSelect") && FinishSession) {
      $("lsDawExportFormatSelect").addEventListener("change", () => {
        const f = FinishSession.formatById($("lsDawExportFormatSelect").value);
        const dur = Engine.computeTimelineLayout(state.clips).totalDuration;
        if (!f || !(dur > 0)) return;
        const mb = FinishSession.estimateBytes(f.id, dur, f.rate || Number($("lsDawExportSampleRateSelect")?.value) || 48000) / (1024 * 1024);
        setStatusNotice(`${f.label}: about ${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB for ${formatTimecode(dur)}${f.container === "flac" ? " (FLAC depends on the music)" : ""}.`, false);
      });
    }

    if ($("lsDawLoadProjectBtn")) {
      $("lsDawLoadProjectBtn").onclick = async () => {
        const sDate =
          (window.LiveStudioBridge && window.LiveStudioBridge.getSessionDate()) ||
          new Date().toISOString().slice(0, 10);
        try {
          let manifest = null;
          let originLabel = "DB";
          if (typeof navigator === "undefined" || navigator.onLine !== false) {
            try {
              const res = await fetch(`/api/admin/live-stream/projects/${encodeURIComponent(sDate)}`, { credentials: "same-origin" });
              const data = await res.json();
              if (res.ok && data.success && data.project) {
                manifest = typeof data.project.manifestJson === "string"
                  ? JSON.parse(data.project.manifestJson)
                  : data.project.manifest;
              }
            } catch (_) { }
          }
          if (!manifest && window.LiveStudioRecorder && typeof window.LiveStudioRecorder.readFileFromSessionDir === "function") {
            // daw-project.json; older builds saved the DAW project over project.json (only use that
            // when it really is a DAW project, i.e. it has tracks).
            const dawFile = await window.LiveStudioRecorder.readFileFromSessionDir(DAW_PROJECT_FILENAME);
            const legacyFile = dawFile ? null : await window.LiveStudioRecorder.readFileFromSessionDir("project.json");
            const parsed = dawFile || legacyFile ? JSON.parse(await (dawFile || legacyFile).text()) : null;
            if (parsed && (dawFile || Array.isArray(parsed.tracks))) {
              manifest = parsed;
              originLabel = "Local SSD";
            }
          }
          if (!manifest) {
            const cachedRaw = window.localStorage.getItem(`bp_daw_project_${sDate}`);
            if (cachedRaw) {
              manifest = JSON.parse(cachedRaw);
              originLabel = "Local Cache";
            }
          }
          if (!manifest) throw new Error(`No saved studio project found for ${sDate}`);
          await hydrateAndApplyManifest(manifest, sDate, originLabel);
        } catch (err) {
          setStatusNotice("Load project: " + err.message, true);
        }
      };
    }

    if ($("lsDawImportProjectInput")) {
      $("lsDawImportProjectInput").onchange = async function () {
        const file = this.files && this.files[0];
        if (!file) return;
        try {
          const manifest = JSON.parse(await file.text());
          await hydrateAndApplyManifest(manifest, manifest.sessionDate || "Local File", file.name);
        } catch (err) {
          setStatusNotice("Open project.json failed: " + err.message, true);
        } finally {
          this.value = "";
        }
      };
    }
    if ($("lsDawSplitBtn")) {
      $("lsDawSplitBtn").onclick = () => {
        if (Engine.splitAt(state, playheadSec, state.selectedTrackId)) {
          updateAllDawUi();
        } else {
          setStatusNotice("Move the playhead inside a clip away from edges to split.", true);
        }
      };
    }
    if ($("lsDawSetInBtn")) {
      $("lsDawSetInBtn").onclick = () => {
        selectionStart = playheadSec;
        if (selectionEnd == null || selectionEnd < selectionStart) {
          selectionEnd = selectionStart;
        }
        updateAllDawUi();
      };
    }
    if ($("lsDawSetOutBtn")) {
      $("lsDawSetOutBtn").onclick = () => {
        selectionEnd = playheadSec;
        if (selectionStart == null) selectionStart = 0;
        updateAllDawUi();
      };
    }
    if ($("lsDawRippleCutBtn")) {
      $("lsDawRippleCutBtn").onclick = () => {
        if (selectionStart == null || selectionEnd == null || Math.abs(selectionEnd - selectionStart) < 0.1) {
          setStatusNotice("Select a range on the waveform (drag or Set In/Out) to Ripple Cut.", true);
          return;
        }
        const a = Math.min(selectionStart, selectionEnd);
        const b = Math.max(selectionStart, selectionEnd);
        if (Engine.rippleDeleteRange(state, a, b, { joinCrossfadeSec: 0.25 })) {
          playheadSec = a;
          selectionStart = null;
          selectionEnd = null;
          pushMarkersToStudioBridge();
          updateAllDawUi();
          setStatusNotice(`Cut ${(b - a).toFixed(1)}s cleanly with 0.25s crossfade & updated timestamps.`, false);
        }
      };
    }
    if ($("lsDawDeleteClipBtn")) {
      $("lsDawDeleteClipBtn").onclick = () => {
        if (!selectedClipId) return;
        if (Engine.rippleDeleteClip(state, selectedClipId, { joinCrossfadeSec: 0.25 })) {
          selectedClipId = state.clips[0] ? state.clips[0].id : null;
          pushMarkersToStudioBridge();
          updateAllDawUi();
        }
      };
    }
    if ($("lsDawAddMarkerBtn")) {
      $("lsDawAddMarkerBtn").onclick = async () => {
        // Suggest the next bhajan of the session plan; a title that matches the plan links the marker to it.
        const plan =
          window.LiveStudioBridge && typeof window.LiveStudioBridge.getSessionBhajans === "function"
            ? window.LiveStudioBridge.getSessionBhajans()
            : [];
        const norm = (v) => String(v || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const markedIds = new Set((state.markers || []).map((m) => Number(m.submission_id)).filter(Boolean));
        const next = plan.find((b) => !markedIds.has(Number(b.id)));
        // Where the playhead was when the button was pressed (a playing preview goes on while the question is open).
        const atSec = playheadSec;
        const answer = await UiKit.askInPage({
          title: "Add a bhajan marker",
          message: `At ${formatTimecode(atSec)}.`,
          fields: [
            { label: "Bhajan title", value: next ? next.title : "", required: true },
            { label: "Singer (empty: the plan's singer)", value: "", placeholder: (next && next.singer_name) || "Samiti Singer" }
          ],
          okLabel: "Add marker"
        });
        if (!answer) return;
        const title = answer[0];
        if (!title || !title.trim()) return;
        const typed = norm(title);
        const match =
          next && norm(next.title) === typed
            ? next
            : plan.find((b) => norm(b.title) === typed && !markedIds.has(Number(b.id))) ||
              plan.find((b) => norm(b.title) === typed) ||
              null;
        const singer = answer[1].trim() || (match && match.singer_name) || "Samiti Singer";
        Engine.addMarker(state, {
          submission_id: match ? match.id : null,
          bhajan_title: title.trim(),
          singer_name: singer.trim(),
          deity: (match && match.deity) || "",
          start_seconds: atSec
        });
        pushMarkersToStudioBridge();
        updateAllDawUi();
      };
    }
    if ($("lsDawConfirmMarkersBtn")) {
      $("lsDawConfirmMarkersBtn").onclick = () => {
        const n = Engine.confirmMarkers(state);
        pushMarkersToStudioBridge();
        updateAllDawUi();
        if (n) setStatusNotice(`Confirmed ${n} bhajan marker${n === 1 ? "" : "s"}.`, false);
      };
    }
    if ($("lsDawUndoBtn")) {
      $("lsDawUndoBtn").onclick = () => {
        if (Engine.undo(state)) {
          pushMarkersToStudioBridge();
          if (isPlaying) startPreviewPlayback();
          updateAllDawUi();
        }
      };
    }
    if ($("lsDawRedoBtn")) {
      $("lsDawRedoBtn").onclick = () => {
        if (Engine.redo(state)) {
          pushMarkersToStudioBridge();
          if (isPlaying) startPreviewPlayback();
          updateAllDawUi();
        }
      };
    }
    if ($("lsDawZoomInBtn")) {
      $("lsDawZoomInBtn").onclick = () => {
        zoomLevel = Math.min(20, Math.round(zoomLevel * 1.6 * 10) / 10);
        drawCanvas();
      };
    }
    if ($("lsDawZoomOutBtn")) {
      $("lsDawZoomOutBtn").onclick = () => {
        zoomLevel = Math.max(1, Math.round((zoomLevel / 1.6) * 10) / 10);
        drawCanvas();
      };
    }
    if ($("lsDawZoomSelBtn")) {
      $("lsDawZoomSelBtn").onclick = () => {
        if (selectionStart == null || selectionEnd == null || Math.abs(selectionEnd - selectionStart) < 0.1) {
          setStatusNotice("Drag a time selection range first to Zoom to Selection (;).", true);
          return;
        }
        const a = Math.min(selectionStart, selectionEnd);
        const selDur = Math.abs(selectionEnd - selectionStart);
        const totalDur = Math.max(10, Engine.computeTimelineLayout(state.clips).totalDuration);
        zoomLevel = Math.max(1, Math.min(20, Math.round((totalDur / selDur) * 0.85 * 10) / 10));
        drawCanvas();
        const wrap = $("lsDawCanvasWrap");
        if (wrap) {
          wrap.scrollLeft = Math.max(0, (a / totalDur) * wrap.scrollWidth - 40);
        }
      };
    }
    if ($("lsDawZoomFitBtn")) {
      $("lsDawZoomFitBtn").onclick = () => {
        zoomLevel = 1;
        drawCanvas();
      };
    }
    if ($("lsDawCollapseLowerBtn")) {
      $("lsDawCollapseLowerBtn").onclick = () => {
        const dock = $("lsDawLowerDock");
        if (!dock) return;
        const hidden = dock.classList.toggle("ls-is-hidden");
        $("lsDawCollapseLowerBtn").textContent = hidden ? "Show Dock" : "Hide Dock";
      };
    }
    if ($("lsDawShortcutsBtn")) {
      $("lsDawShortcutsBtn").onclick = () => {
        const dlg = $("lsDawShortcutsDialog");
        if (!dlg) return;
        if (typeof dlg.showModal === "function") dlg.showModal();
        else dlg.setAttribute("open", "");
      };
    }
    if ($("lsDawCloseShortcutsBtn")) {
      $("lsDawCloseShortcutsBtn").onclick = () => {
        const dlg = $("lsDawShortcutsDialog");
        if (!dlg) return;
        if (typeof dlg.close === "function") dlg.close();
        else dlg.removeAttribute("open");
      };
    }
    if ($("lsDawShortcutsDialog")) {
      $("lsDawShortcutsDialog").addEventListener("click", (ev) => {
        if (ev.target === $("lsDawShortcutsDialog")) {
          if (typeof ev.target.close === "function") ev.target.close();
          else ev.target.removeAttribute("open");
        }
      });
    }

    // Clip inspector inputs
    function bindInspectorSlider(elId, valId, suffix, prop) {
      const el = $(elId);
      const val = $(valId);
      if (!el) return;
      el.oninput = function () {
        if (!selectedClipId) return;
        const v = Number(this.value);
        if (val) val.textContent = `${v}${suffix}`;
        Engine.updateClipProps(state, selectedClipId, { [prop]: v });
        drawCanvas();
      };
    }
    bindInspectorSlider("lsDawClipGain", "lsDawClipGainVal", " dB", "gainDb");
    bindInspectorSlider("lsDawClipFadeIn", "lsDawClipFadeInVal", "s", "fadeInSec");
    bindInspectorSlider("lsDawClipFadeOut", "lsDawClipFadeOutVal", "s", "fadeOutSec");
    bindInspectorSlider("lsDawClipCrossfade", "lsDawClipCrossfadeVal", "s", "crossfadePrevSec");

    if ($("lsDawApplyTrimBtn")) {
      $("lsDawApplyTrimBtn").onclick = () => {
        if (!selectedClipId) return;
        const ns = Number($("lsDawTrimStart")?.value);
        const ne = Number($("lsDawTrimEnd")?.value);
        if (Engine.trimClip(state, selectedClipId, { newSourceStart: ns, newSourceEnd: ne })) {
          pushMarkersToStudioBridge();
          updateAllDawUi();
        }
      };
    }

    if ($("lsDawMasterTrimInput")) {
      $("lsDawMasterTrimInput").oninput = function () {
        const trimVal = Number(this.value) || 0;
        if (state.masterTrack) {
          Engine.updateTrackProps(state, "master", { inputTrimDb: trimVal });
        }
        if ($("lsDawMasterTrimVal")) {
          $("lsDawMasterTrimVal").textContent = `${trimVal > 0 ? "+" : ""}${trimVal} dB`;
        }
        syncLivePreviewTracks();
      };
    }
    if ($("lsDawLufsSelect")) {
      $("lsDawLufsSelect").onchange = function () {
        if ($("lsDawCustomLufsWrap")) {
          $("lsDawCustomLufsWrap").style.display = this.value === "custom" ? "inline-flex" : "none";
        }
      };
    }
    if ($("lsDawAnalyzeMixBtn")) {
      $("lsDawAnalyzeMixBtn").onclick = () => analyzeMixOffline();
    }
    if ($("lsDawRenderBtn")) {
      $("lsDawRenderBtn").onclick = () => renderEditedMixToMp3();
    }

    async function openSessionInDaw(recResult) {
      const rec = window.LiveStudioRecorder;
      // The session open until now keeps its edits (saved into its own folder before the switch).
      await flushAutosave();
      if (recResult && recResult.sessionUid && rec && typeof rec.openSessionForEditing === "function") {
        try {
          await rec.openSessionForEditing(recResult.sessionDate, recResult.sessionUid);
        } catch (err) {
          if (/being recorded/i.test(String(err && err.message))) {
            setStatusNotice(err.message, true);
            return false;
          }
          // No session folder (kept in memory only): nothing of this DAW may go into the previous one's.
          if (typeof rec.closeSession === "function") rec.closeSession();
        }
      }
      // A render of the previous session can never be uploaded as this one's master.
      disarmRender();
      switchStudioTab("daw");
      // Edits publish under the recording's own date (and link to that date's plan), even days later.
      if (recResult && recResult.sessionDate && window.LiveStudioBridge && typeof window.LiveStudioBridge.adoptSessionDate === "function") {
        try {
          await window.LiveStudioBridge.adoptSessionDate(recResult.sessionDate);
        } catch (_) { }
      }
      pullMarkersFromStudioBridge();
      if (referenceTrack && referenceTrack.active) await toggleReferenceAB(false);
      releaseReferenceTrack();
      forgetPreviousSessionAudio();
      if (recResult && (recResult.dryCh1File || recResult.dryCh2File)) {
        const srcId = await loadDualStemFiles(
          recResult.dryCh1File,
          recResult.dryCh2File,
          `${recResult.sessionDate} Recording`
        );
        // Finish Session: check, restore or start the mix, markers, the stream copy, a render to upload.
        if (srcId) await prepareSessionInDaw(recResult, srcId);
      } else if (recResult && recResult.masterFile) {
        await loadSingleAudioFile(recResult.masterFile, false, null);
      }
      // What was just opened (or restored from its daw-project.json) is the saved state.
      savedRevision = projectRevision();
      return true;
    }

    window.LiveStudioDaw = {
      // Is the transport playing? (The studio pauses its decorations meanwhile.)
      isPlaying: () => isPlaying,
      // Which engine is playing / rendered last, for support and tests.
      getEngineStatus: function () {
        return {
          preview: enginePreview ? "mix-engine" : (activePreviewGraph ? "web-audio" : "stopped"),
          previewUnderruns: enginePreview ? enginePreview.underruns : 0,
          previewLatencyFrames: enginePreview ? enginePreview.renderer.latency : 0,
          lastRender: lastRenderUsedMixEngine ? "mix-engine" : "web-audio",
          exportCores: lastExportCores,
          blockers: mixEngineBlockers(48000)
        };
      },
      // One session opens at a time: a second Open while the first was still loading put both into one
      // timeline (audit P7.2). The refused call says so and resolves to false; a finished open to true.
      openFromRecording: function (recResult) {
        if (openingSession) {
          setStatusNotice("A session is still opening. Wait for it to finish.", true);
          return Promise.resolve(false);
        }
        openingSession = openSessionInDaw(recResult).finally(() => {
          openingSession = null;
        });
        return openingSession;
      },
      isOpening: () => Boolean(openingSession),
      // A render in progress (the studio's leave guard asks first meanwhile).
      isRendering: () => isRendering,
      // Finish Session pieces for scripts and the coming UI.
      reference: {
        toggle: (on) => toggleReferenceAB(on),
        status: () => (referenceTrack
          ? {
            file: referenceTrack.file && referenceTrack.file.name,
            offsetSec: referenceTrack.offsetSec,
            confidence: referenceTrack.confidence,
            active: Boolean(referenceTrack.active),
            playing: Boolean(referenceTrack.audioEl && !referenceTrack.audioEl.paused),
            referenceTime: referenceTrack.audioEl ? referenceTrack.audioEl.currentTime : null,
            previewMuted: Boolean(enginePreview && enginePreview.out && enginePreview.out.gain.value === 0)
          }
          : null)
      },
      suggestMarkers: () => {
        const srcId = Object.keys(sourceBuffers).find((k) => sourceBuffers[k] && sourceBuffers[k].hasTwoTracks);
        return srcId ? suggestSessionMarkers(srcId) : 0;
      },
      confirmMarkers: (ids) => {
        const n = Engine.confirmMarkers(state, ids || null);
        pushMarkersToStudioBridge();
        updateAllDawUi();
        return n;
      },
      sessionJournal: async () => {
        const store = await sessionJournalStore();
        return store ? store.current() : null;
      },
      syncMarkersFromBridge: function () {
        pullMarkersFromStudioBridge();
        drawCanvas();
      },
      // Changes since the project was last written (autosave, save or render), by revision.
      hasUnsavedChanges: function () {
        if (!state || !Array.isArray(state.clips) || state.clips.length === 0) return false;
        return projectRevision() !== savedRevision;
      },
      markExportedClean: function () {
        savedRevision = projectRevision();
      },
      // Writes the pending autosave now (tests, and before the page closes).
      flushAutosave: () => flushAutosave(),
      // Scripted project edits until the mixer UI exists (and for tests), e.g. from the console:
      //   LiveStudioDaw.edit((state, m) => m.Mixer.addBus(state, { name: "Reverb" }))
      // fn changes the project with the LiveStreamMixer / LiveStreamDawEngine functions (they keep undo);
      // the DAW then redraws and a playing preview picks the change up. `sources` (the decoded audio) is
      // for reading only.
      edit: function (fn) {
        if (typeof fn !== "function") return undefined;
        const result = fn(state, {
          Engine,
          Mixer,
          MixEngine,
          Vst3,
          Editor: window.LiveStreamAudioEditor || null,
          sources: sourceBuffers
        });
        updateAllDawUi();
        refreshEnginePreview();
        return result;
      },
      switchTab: switchStudioTab
    };

    document.addEventListener("keydown", (ev) => {
      const pane = $("lsTabDawPane");
      if (!pane || pane.style.display === "none") return;
      const tag = ev.target && ev.target.tagName ? ev.target.tagName.toUpperCase() : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || ev.target?.isContentEditable) {
        return;
      }

      const key = String(ev.key || "").toLowerCase();
      const hasCtrl = Boolean(ev.ctrlKey || ev.metaKey);
      const hasAlt = Boolean(ev.altKey);

      // Ctrl+Alt+K or ? -> Adobe Audition Shortcuts Dialog
      if ((hasCtrl && hasAlt && key === "k") || (!hasCtrl && !hasAlt && ev.key === "?")) {
        ev.preventDefault();
        const dlg = $("lsDawShortcutsDialog");
        if (dlg && dlg.open) $("lsDawCloseShortcutsBtn")?.click();
        else $("lsDawShortcutsBtn")?.click();
        return;
      }

      // Alt+1 / Alt+2 -> Multitrack / Mixer Switch
      if (!hasCtrl && hasAlt && (key === "1" || key === "2")) {
        ev.preventDefault();
        setAuditionCenterMode(key === "2" ? "mixer" : "multitrack");
        return;
      }

      // Alt+= / Alt+- -> Track Lane Height
      if (!hasCtrl && hasAlt && (key === "=" || key === "+" || key === "-")) {
        ev.preventDefault();
        const heights = [98, 116, 148];
        const idx = heights.indexOf(laneHeightPx);
        if (key === "-") laneHeightPx = heights[Math.max(0, (idx < 0 ? 1 : idx) - 1)];
        else laneHeightPx = heights[Math.min(heights.length - 1, (idx < 0 ? 1 : idx) + 1)];
        updateAllDawUi();
        return;
      }

      if (hasCtrl && !hasAlt) {
        if (!ev.shiftKey && key === "z") {
          ev.preventDefault();
          $("lsDawUndoBtn")?.click();
        } else if ((key === "y") || (ev.shiftKey && key === "z")) {
          ev.preventDefault();
          $("lsDawRedoBtn")?.click();
        } else if (ev.shiftKey && key === "k") {
          ev.preventDefault();
          if (typeof Engine.splitAllAt === "function" && Engine.splitAllAt(state, playheadSec) > 0) {
            updateAllDawUi();
          }
        } else if (!ev.shiftKey && key === "k") {
          ev.preventDefault();
          $("lsDawSplitBtn")?.click();
        } else if (key === "j") {
          ev.preventDefault();
          $("lsDawJoinClipsBtn")?.click();
        } else if (key === "l") {
          ev.preventDefault();
          $("lsDawLoopBtn")?.click();
        } else if (key === "d") {
          ev.preventDefault();
          $("lsDawDupClipBtn")?.click();
        } else if (key === "a") {
          ev.preventDefault();
          selectedClipIds.clear();
          state.clips.forEach((c) => selectedClipIds.add(c.id));
          if (state.clips[0]) selectedClipId = state.clips[0].id;
          drawCanvas();
        } else if (key === "x") {
          ev.preventDefault();
          $("lsDawCutClipBtn")?.click();
        } else if (key === "c" && selectedClipId && typeof Engine.copyClips === "function") {
          ev.preventDefault();
          $("lsDawCopyClipBtn")?.click();
        } else if (key === "v" && (clipboardClips.length > 0 || (state.clipboard && state.clipboard.length > 0)) && typeof Engine.pasteClips === "function") {
          ev.preventDefault();
          $("lsDawPasteClipBtn")?.click();
        } else if (key === "s") {
          ev.preventDefault();
          $("lsDawSaveProjectBtn")?.click();
        } else if (key === "r") {
          ev.preventDefault();
          $("lsDawRecordBtn")?.click();
        }
        return;
      }

      if (hasCtrl || hasAlt) return;

      if (ev.code === "Space" && ev.shiftKey) {
        ev.preventDefault();
        $("lsDawRecordBtn")?.click();
      } else if (ev.code === "Space") {
        ev.preventDefault();
        $("lsDawPlayBtn")?.click();
      } else if (key === "v") {
        ev.preventDefault();
        setAuditionTool("move");
      } else if (key === "r") {
        ev.preventDefault();
        setAuditionTool("razor");
      } else if (key === "y") {
        ev.preventDefault();
        setAuditionTool("slip");
      } else if (key === "t") {
        ev.preventDefault();
        setAuditionTool("time");
      } else if (key === "s") {
        ev.preventDefault();
        $("lsDawSnapBtn")?.click();
      } else if (key === "j") {
        ev.preventDefault();
        stepShuttle(-1);
      } else if (key === "k") {
        ev.preventDefault();
        stopPreviewPlayback();
        updateAllDawUi();
      } else if (key === "l") {
        ev.preventDefault();
        stepShuttle(1);
      } else if (key === "m" || ev.key === "*") {
        ev.preventDefault();
        $("lsDawAddMarkerBtn")?.click();
      } else if (key === "i") {
        ev.preventDefault();
        $("lsDawSetInBtn")?.click();
      } else if (key === "o") {
        ev.preventDefault();
        $("lsDawSetOutBtn")?.click();
      } else if (key === "g") {
        ev.preventDefault();
        selectionStart = null;
        selectionEnd = null;
        updateAllDawUi();
      } else if (key === "b") {
        // A/B: the edit against the live stream copy (what listeners heard)
        ev.preventDefault();
        toggleReferenceAB();
      } else if (key === "=" || key === "+") {
        ev.preventDefault();
        $("lsDawZoomInBtn")?.click();
      } else if (key === "-") {
        ev.preventDefault();
        $("lsDawZoomOutBtn")?.click();
      } else if (ev.key === "\\") {
        ev.preventDefault();
        $("lsDawZoomFitBtn")?.click();
      } else if (ev.key === ";") {
        ev.preventDefault();
        $("lsDawZoomSelBtn")?.click();
      } else if (ev.key === "[") {
        ev.preventDefault();
        $("lsDawPrevMarkerBtn")?.click();
      } else if (ev.key === "]") {
        ev.preventDefault();
        $("lsDawNextMarkerBtn")?.click();
      } else if (ev.key === "Home") {
        ev.preventDefault();
        $("lsDawGoStartBtn")?.click();
      } else if (ev.key === "End") {
        ev.preventDefault();
        $("lsDawGoEndBtn")?.click();
      } else if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
        ev.preventDefault();
        const layout = Engine.computeTimelineLayout(state.clips);
        const stepSec = ev.shiftKey ? 1.0 : 0.1;
        playheadSec = Math.max(0, Math.min(layout.totalDuration || 60, playheadSec + (ev.key === "ArrowRight" ? stepSec : -stepSec)));
        updateAllDawUi();
      } else if (ev.shiftKey && (ev.key === "Backspace" || ev.key === "Delete")) {
        ev.preventDefault();
        if (selectionStart != null && selectionEnd != null && Math.abs(selectionEnd - selectionStart) >= 0.1) {
          $("lsDawRippleCutBtn")?.click();
        } else {
          $("lsDawDeleteClipBtn")?.click();
        }
      } else if (ev.key === "Delete" || ev.key === "Backspace") {
        ev.preventDefault();
        if (selectionStart != null && selectionEnd != null && Math.abs(selectionEnd - selectionStart) >= 0.1) {
          $("lsDawRippleCutBtn")?.click();
        } else if (selectedClipId && typeof Engine.deleteClipNonRipple === "function") {
          if (Engine.deleteClipNonRipple(state, selectedClipId)) {
            selectedClipId = state.clips[0] ? state.clips[0].id : null;
            updateAllDawUi();
          }
        }
      }
    });

    const viewBtns = document.querySelectorAll("#lsDawWorkspaceViewBar [data-daw-view-btn]");
    viewBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const view = btn.dataset.dawViewBtn || "all";
        viewBtns.forEach((b) => b.classList.toggle("is-active", b === btn));
        const lowerDock = $("lsDawLowerDock") || document.querySelector(".ls-daw-bottom-dock");
        const fxWrap = $("lsDawFxEditorDockWrap");
        const masterWrap = $("lsDawMasterExportDockWrap");
        if (lowerDock) lowerDock.classList.remove("ls-is-hidden");
        if ($("lsDawCollapseLowerBtn")) $("lsDawCollapseLowerBtn").textContent = "Hide Dock";
        if (fxWrap) fxWrap.classList.toggle("ls-is-hidden", view === "master");
        if (masterWrap) masterWrap.classList.toggle("ls-is-hidden", view === "fx");
        if (view !== "master") renderFxRack();
      });
    });

    const refreshDawTheme = () => {
      window.requestAnimationFrame(() => {
        renderTrackHeaders();
        renderFxRack();
        drawCanvas();
        if (activeCenterMode === "mixer") renderMixerConsole();
      });
    };
    window.addEventListener("themechange", refreshDawTheme);
    window.addEventListener("resize", refreshDawTheme);
    window.addEventListener("ls-hardware-catalog-changed", () => {
      if (state) {
        renderTrackHeaders();
        syncDawHardwareFeedState();
      }
    });
    window.addEventListener("ls-input-detect-ended", () => {
      if (learningTrackId) {
        learningTrackId = null;
        if (state) renderTrackHeaders();
      }
    });
    if (typeof MutationObserver === "function") {
      const themeObs = new MutationObserver(refreshDawTheme);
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

    setAuditionTool("time");
    setAuditionLeftTab("files");
    setAuditionCenterMode("multitrack");
    if ($("lsDawLowerDock")) $("lsDawLowerDock").classList.add("ls-is-hidden");
    if ($("lsDawCollapseLowerBtn")) $("lsDawCollapseLowerBtn").textContent = "Show Dock";
    updateAllDawUi();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", wireDawEvents);
  } else {
    wireDawEvents();
  }
})(window, document);
