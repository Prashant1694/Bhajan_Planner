/**
 * The studio's Publish section: the final MP3 (the session as edited and mixed in the user's own DAW) is loaded
 * here, a marker is put where each bhajan begins, and Publish uploads it straight to Cloudflare R2 and links it
 * to its session's plan with those markers as timestamps.
 *
 * - The file plays from the disk through an <audio> element; nothing is uploaded until Publish is pressed.
 * - Its waveform is decoded a minute at a time (whole MP3 frames: live-stream-containers.js), so a two-hour file
 *   never sits decoded in memory. The same pass measures the level of each half second, from which the markers
 *   can be suggested (the quiet between bhajans: live-stream-markers.js).
 * - The markers are kept in this browser per session date while they are placed (a reload keeps them).
 * - The upload continues where it stopped when Publish is pressed again with the same file (a journal per date
 *   in this browser: live-stream-session-journal.js). Replacing a recording already published for the date is
 *   for super admins, as on the server.
 * Logic lives in live-stream-publish-model.js (tested); this file is the page.
 */
(function () {
  "use strict";

  const Model = window.LiveStreamPublishModel;
  const Markers = window.LiveStreamMarkers;
  const UiKit = window.LiveStudioUiKit;
  const Journal = window.LiveStreamSessionJournal;
  const Containers = window.LiveStreamContainers;
  const R2 = window.LiveStudioR2Upload;
  if (!Model || !UiKit) return;

  const $ = (id) => document.getElementById(id);
  const pane = $("lsTabPublishPane");
  if (!pane) return;

  const boot = (() => {
    try {
      return JSON.parse(($("lsStudioBoot") || {}).textContent || "{}");
    } catch (_) {
      return {};
    }
  })();
  const csrfToken =
    (document.querySelector('meta[name="csrf-token"]') && document.querySelector('meta[name="csrf-token"]').getAttribute("content")) ||
    window.csrfToken ||
    "";
  const canReplace = boot.canReplaceRecording === true;
  const r2Configured = Boolean(boot.r2Status && boot.r2Status.configured);

  const CHUNK_SEC = 60; // decoded at a time
  const OVERLAP_FRAMES = 2; // decoded before each piece so its first frame has the bytes it borrows
  const ZOOMS = [15, 60, 300];
  const MARKER_HIT_PX = 7;

  const el = {
    drop: $("lsPubDrop"),
    fileInput: $("lsPubFileInput"),
    fileName: $("lsPubFileName"),
    fileMeta: $("lsPubFileMeta"),
    fileNote: $("lsPubFileNote"),
    decode: $("lsPubDecode"),
    decodeFill: $("lsPubDecodeFill"),
    decodeText: $("lsPubDecodeText"),
    overview: $("lsPubOverview"),
    detail: $("lsPubDetail"),
    trackEmpty: $("lsPubTrackEmpty"),
    audio: $("lsPubAudio"),
    play: $("lsPubPlayBtn"),
    playLabel: $("lsPubPlayLabel"),
    back: $("lsPubBackBtn"),
    fwd: $("lsPubFwdBtn"),
    clock: $("lsPubClock"),
    prev: $("lsPubPrevMarkerBtn"),
    next: $("lsPubNextMarkerBtn"),
    add: $("lsPubAddMarkerBtn"),
    markerCount: $("lsPubMarkerCount"),
    markerList: $("lsPubMarkerList"),
    markerEmpty: $("lsPubMarkerEmpty"),
    suggest: $("lsPubSuggestBtn"),
    useLive: $("lsPubUseLiveBtn"),
    usePublished: $("lsPubUsePublishedBtn"),
    clear: $("lsPubClearBtn"),
    date: $("lsPubDateInput"),
    title: $("lsPubTitleInput"),
    published: $("lsPubPublished"),
    planList: $("lsPubPlanList"),
    planCount: $("lsPubPlanCount"),
    checks: $("lsPubChecks"),
    notify: $("lsPubNotifyCheck"),
    progress: $("lsPubProgress"),
    progressFill: $("lsPubProgressFill"),
    status: $("lsPubStatus"),
    publish: $("lsPubPublishBtn"),
    cancel: $("lsPubCancelBtn"),
    updateMarkers: $("lsPubUpdateMarkersBtn"),
    retry: $("lsRetryQueuedUploadsBtn")
  };

  const S = {
    date: (el.date && el.date.value) || boot.sessionDate || "",
    plan: [],
    existing: null, // the recording already published for the date, with its markers
    file: null,
    url: null,
    duration: 0,
    wave: null,
    decodeToken: 0,
    decoding: false,
    decodeNote: "",
    markers: [],
    selectedId: null,
    span: 60,
    viewStart: 0,
    follow: true,
    drag: null,
    uploading: false,
    abort: null,
    visible: !pane.classList.contains("ls-is-hidden"),
    draftFile: null,
    loadedDate: "", // the date whose markers are on the page (drafts are saved for it only)
    loadToken: 0
  };

  // ---- small helpers ------------------------------------------------------------------------------------------

  function setStatus(text, kind) {
    if (!el.status) return;
    el.status.textContent = text || "";
    el.status.classList.toggle("is-error", kind === "error");
    el.status.classList.toggle("is-ok", kind === "ok");
  }

  function show(node, on) {
    if (node) node.classList.toggle("ls-is-hidden", !on);
  }

  function mb(bytes) {
    return `${(Number(bytes || 0) / 1048576).toFixed(1)} MB`;
  }

  function prettyDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return iso || "";
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  }

  function defaultTitle(date) {
    return `Bhajan Session – ${date}`;
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
      body: JSON.stringify(body)
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }
    if (!res.ok || !data || data.success === false) {
      throw new Error((data && data.error) || `The server answered ${res.status}. Is this browser still signed in?`);
    }
    return data;
  }

  // ---- drafts: the markers are kept per session date while they are placed --------------------------------------

  const draftKey = (date) => `bp_publish_draft_${date}`;
  let draftTimer = null;

  function saveDraftSoon() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraftNow, 300);
  }

  function saveDraftNow() {
    clearTimeout(draftTimer);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(S.date) || S.loadedDate !== S.date) return;
    try {
      if (!S.markers.length && !(el.title && el.title.value.trim() && el.title.value.trim() !== defaultTitle(S.date))) {
        window.localStorage.removeItem(draftKey(S.date));
        return;
      }
      window.localStorage.setItem(
        draftKey(S.date),
        Model.serializeDraft({ sessionDate: S.date, title: el.title ? el.title.value : "", file: S.file || S.draftFile, markers: S.markers })
      );
    } catch (_) {
      /* storage full or off: the markers stay on the page */
    }
  }

  function dropDraft(date) {
    try {
      window.localStorage.removeItem(draftKey(date));
    } catch (_) { }
  }

  // ---- the session: date, plan, what is already published ---------------------------------------------------------

  async function loadSession(date) {
    const d = String(date || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    saveDraftNow(); // the date being left
    const token = ++S.loadToken;
    S.date = d;
    S.plan = [];
    S.existing = null;
    S.markers = [];
    S.selectedId = null;
    S.draftFile = null;
    let draft = null;
    try {
      draft = Model.parseDraft(window.localStorage.getItem(draftKey(d)));
    } catch (_) {
      draft = null;
    }
    if (draft) {
      S.markers = draft.markers;
      S.draftFile = draft.file;
    }
    S.loadedDate = d;
    if (el.title) el.title.value = (draft && draft.title) || defaultTitle(d);
    renderAll();

    const [plan, existing] = await Promise.all([
      fetch(`/api/admin/live-stream/bhajans?date=${encodeURIComponent(d)}`, { credentials: "same-origin" })
        .then((r) => r.json())
        .then((j) => (j && j.success && Array.isArray(j.bhajans) ? j.bhajans : []))
        .catch(() => []),
      fetch(`/admin/api/sessions/${encodeURIComponent(d)}/audio?files=0`, { credentials: "same-origin", headers: { Accept: "application/json" } })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => (j && j.success ? j.audio : null))
        .catch(() => null)
    ]);
    if (token !== S.loadToken) return; // another date was chosen meanwhile
    S.plan = plan;
    S.existing = existing;
    if (existing && el.title && (!draft || !draft.title) && existing.title) el.title.value = existing.title;
    if (draft && draft.markers.length) {
      setStatus(`Your markers for ${prettyDate(d)} are back from this browser (placed ${draft.savedAt ? new Date(draft.savedAt).toLocaleString() : "earlier"}).`);
    } else {
      setStatus("");
    }
    noteFileAgainstDraft();
    renderAll();
  }

  function noteFileAgainstDraft() {
    if (!S.file || !S.draftFile || !S.markers.length) return;
    if (S.draftFile.name !== S.file.name || S.draftFile.size !== S.file.size) {
      note(`These markers were placed on "${S.draftFile.name}". Check them on this file, or clear them.`);
    }
  }

  function note(text) {
    if (!el.fileNote) return;
    el.fileNote.textContent = text || "";
    show(el.fileNote, Boolean(text));
  }

  // ---- the file -----------------------------------------------------------------------------------------------

  async function chooseFile(file) {
    if (!file) return;
    if (S.uploading) {
      setStatus("Wait for the upload to finish (or cancel it) before choosing another file.", "error");
      return;
    }
    const isMp3 = /\.mp3$/i.test(file.name || "") || file.type === "audio/mpeg";
    if (!isMp3) {
      setStatus(`"${file.name}" is not an MP3. Export the final mix from your DAW as an MP3 and choose that.`, "error");
      return;
    }
    if (R2 && typeof R2.assertFinalAudioUpload === "function") {
      try {
        R2.assertFinalAudioUpload(file, "final_master");
      } catch (err) {
        setStatus(err.message, "error");
        return;
      }
    }
    pause();
    if (S.url) URL.revokeObjectURL(S.url);
    S.file = file;
    S.url = URL.createObjectURL(file);
    S.duration = 0;
    S.wave = null;
    S.viewStart = 0;
    note("");
    setStatus("");
    if (el.fileName) el.fileName.textContent = file.name;
    if (el.fileMeta) el.fileMeta.textContent = `${mb(file.size)} · reading…`;
    el.audio.src = S.url;
    el.audio.load();
    const duration = await new Promise((resolve) => {
      const done = () => {
        el.audio.removeEventListener("loadedmetadata", onMeta);
        el.audio.removeEventListener("error", onErr);
        resolve(Number.isFinite(el.audio.duration) ? el.audio.duration : 0);
      };
      const onMeta = () => done();
      const onErr = () => done();
      el.audio.addEventListener("loadedmetadata", onMeta);
      el.audio.addEventListener("error", onErr);
    });
    if (S.file !== file) return;
    if (!duration) {
      setStatus(`This browser cannot play "${file.name}". Export it again as a standard MP3.`, "error");
      if (el.fileMeta) el.fileMeta.textContent = mb(file.size);
      S.file = null;
      renderAll();
      return;
    }
    S.duration = duration;
    if (el.fileMeta) el.fileMeta.textContent = `${Model.formatClock(duration)} · ${mb(file.size)}`;
    S.draftFile = S.draftFile || { name: file.name, size: file.size };
    noteFileAgainstDraft();
    saveDraftSoon();
    renderAll();
    buildWaveform(file);
  }

  // ---- the waveform: whole MP3 frames, a minute at a time -----------------------------------------------------------

  async function buildWaveform(file) {
    const token = ++S.decodeToken;
    S.decoding = true;
    S.decodeNote = "";
    show(el.decode, true);
    setDecode(0, "Reading the waveform…");
    const splitter = Containers && Containers.createMp3FrameSplitter ? Containers.createMp3FrameSplitter() : null;
    if (!splitter) {
      finishDecode(token, "The waveform could not be drawn here, but the file plays and takes markers.");
      return;
    }
    const contexts = new Map();
    const ctxFor = (rate) => {
      if (!contexts.has(rate)) {
        let ctx = null;
        try {
          ctx = new OfflineAudioContext(2, 1, rate);
        } catch (_) {
          try {
            ctx = new OfflineAudioContext(2, 1, 48000);
          } catch (__) {
            ctx = null;
          }
        }
        contexts.set(rate, ctx);
      }
      return contexts.get(rate);
    };
    const bitrates = new Set();
    let first = true;
    let pending = [];
    let tail = [];
    let fileSamples = 0; // at the file's own rate, up to the start of `pending`
    let fileRate = 0;
    let decodedAny = false;

    const decodePiece = async () => {
      const real = pending;
      pending = [];
      if (!real.length) return;
      const pre = tail;
      tail = real.slice(-OVERLAP_FRAMES);
      const rate = real[0].sampleRate;
      const realSamples = real.reduce((n, f) => n + f.samples, 0);
      const startAtFile = fileSamples;
      fileSamples += realSamples;
      const ctx = ctxFor(rate);
      if (!ctx) return;
      const parts = pre.concat(real);
      const bytes = new Uint8Array(parts.reduce((n, f) => n + f.bytes.length, 0));
      let o = 0;
      parts.forEach((f) => {
        bytes.set(f.bytes, o);
        o += f.bytes.length;
      });
      let buf = null;
      try {
        buf = await ctx.decodeAudioData(bytes.buffer);
      } catch (_) {
        buf = null; // a damaged piece stays flat; the rest still draws
      }
      if (!buf || token !== S.decodeToken) return;
      if (!S.wave) S.wave = Model.createWaveform(Math.max(S.duration, fileSamples / rate), buf.sampleRate);
      const k = buf.sampleRate / rate;
      const want = Math.round(realSamples * k);
      const endAt = Math.round((startAtFile + realSamples) * k);
      const chans = [];
      for (let c = 0; c < Math.min(2, buf.numberOfChannels); c += 1) {
        const data = buf.getChannelData(c);
        // The overlap frames come first: keep the piece's own samples (its last `want`), placed so the piece
        // ends where its frames end.
        chans.push(data.length > want ? data.subarray(data.length - want) : data);
      }
      const n = chans[0].length;
      S.wave.add(chans, endAt - n);
      decodedAny = true;
    };

    try {
      const SLICE = 1 << 20;
      for (let off = 0; off < file.size; off += SLICE) {
        if (token !== S.decodeToken) return;
        const bytes = new Uint8Array(await file.slice(off, Math.min(file.size, off + SLICE)).arrayBuffer());
        const frames = splitter.push(bytes);
        if (off + SLICE >= file.size) frames.push(...splitter.flush());
        for (const f of frames) {
          if (first) {
            first = false;
            if (Containers.isMp3InfoFrame && Containers.isMp3InfoFrame(f.bytes)) continue; // no audio in it
          }
          fileRate = fileRate || f.sampleRate;
          bitrates.add(f.bitrateKbps);
          pending.push(f);
          if (pending.length * f.samples >= CHUNK_SEC * f.sampleRate) {
            await decodePiece();
            if (token !== S.decodeToken) return;
            setDecode(Math.min(99, Math.round(((off + SLICE) / file.size) * 100)), "Reading the waveform…");
            requestDraw(true);
          }
        }
      }
      await decodePiece();
    } catch (err) {
      if (token === S.decodeToken) finishDecode(token, `The waveform stopped part way (${err.message}); the file still plays and takes markers.`);
      return;
    }
    if (token !== S.decodeToken) return;
    if (!decodedAny) {
      finishDecode(token, "This file's frames could not be read for a waveform, but it plays and takes markers.");
      return;
    }
    const frameDuration = fileRate ? fileSamples / fileRate : 0;
    const notes = [];
    if (bitrates.size > 1) {
      notes.push(
        "This MP3 has a variable bitrate: a listener's jump to a bhajan can land up to a second away. " +
          "A constant bitrate (CBR) export from your DAW jumps exactly."
      );
    }
    if (frameDuration && Math.abs(frameDuration - S.duration) > 2) {
      notes.push(`The player reports ${Model.formatClock(S.duration)} but the file holds ${Model.formatClock(frameDuration)} of audio; export it again if jumps land wrong.`);
    }
    finishDecode(token, "", notes.join(" "));
  }

  function setDecode(pct, text) {
    if (el.decodeFill) el.decodeFill.style.width = `${pct}%`;
    if (el.decodeText) el.decodeText.textContent = pct > 0 && pct < 100 ? `${text} ${pct}%` : text;
  }

  function finishDecode(token, problem, extraNote) {
    if (token !== S.decodeToken) return;
    S.decoding = false;
    if (problem) {
      setDecode(100, problem);
    } else {
      setDecode(100, "Waveform ready.");
      setTimeout(() => {
        if (token === S.decodeToken && !S.decoding) show(el.decode, false);
      }, 2500);
    }
    if (extraNote) note(extraNote);
    else noteFileAgainstDraft();
    renderAll();
    requestDraw(true);
  }

  // ---- playback -----------------------------------------------------------------------------------------------

  const now = () => (S.file ? Number(el.audio.currentTime) || 0 : 0);
  const isPlaying = () => Boolean(S.file && !el.audio.paused && !el.audio.ended);

  function play() {
    if (!S.file) return;
    const p = el.audio.play();
    if (p && typeof p.catch === "function") p.catch(() => { });
  }

  function pause() {
    if (!el.audio.paused) el.audio.pause();
  }

  function seek(sec) {
    if (!S.file || !S.duration) return;
    el.audio.currentTime = Math.max(0, Math.min(S.duration - 0.05, Number(sec) || 0));
    S.follow = true;
    requestDraw();
  }

  function syncPlayButton() {
    const playing = isPlaying();
    if (el.play) {
      el.play.classList.toggle("is-playing", playing);
      el.play.setAttribute("aria-pressed", playing ? "true" : "false");
    }
    if (el.playLabel) el.playLabel.textContent = playing ? "Pause" : "Play";
  }

  ["play", "pause", "ended", "seeked"].forEach((ev) =>
    el.audio.addEventListener(ev, () => {
      syncPlayButton();
      requestDraw();
    })
  );

  // ---- drawing ------------------------------------------------------------------------------------------------

  let palette = null;
  function colors() {
    if (!palette) {
      palette = UiKit.readStudioPalette({
        bg: ["--studio-canvas-bg", "#fbf9ff"],
        wave: ["--studio-inst-wave", "#7c3aed"],
        waveDim: ["--studio-border-strong", "#c9c1e6"],
        marker: ["--studio-gold", "#e0900f"],
        markerText: ["--studio-text-on-gold", "#3a2400"],
        markerSoft: ["--studio-gold-soft", "rgba(245,166,35,0.15)"],
        playhead: ["--studio-playhead", "#e0900f"],
        text: ["--studio-text-secondary", "#4b4675"],
        muted: ["--studio-text-muted", "#6a6490"],
        grid: ["--studio-grid", "rgba(76,61,160,0.09)"],
        accent: ["--studio-accent", "#7c3aed"],
        suggested: ["--studio-cyan", "#0891b2"],
        view: ["--studio-accent-soft", "rgba(124,58,237,0.1)"],
        viewBorder: ["--studio-accent-border", "rgba(124,58,237,0.34)"]
      });
    }
    return palette;
  }

  let overviewCache = null; // { canvas, w, h, upto }
  let drawQueued = false;
  let lastCacheAt = 0;

  function requestDraw(waveChanged) {
    if (waveChanged) overviewCache = null;
    if (drawQueued || !S.visible) return;
    drawQueued = true;
    window.requestAnimationFrame(frame);
  }

  function frame() {
    drawQueued = false;
    if (!S.visible) return;
    if (S.follow && S.duration) {
      const t = now();
      const lead = S.span * 0.3;
      if (t < S.viewStart + S.span * 0.1 || t > S.viewStart + S.span * 0.9 || isPlaying()) {
        S.viewStart = Math.max(0, Math.min(Math.max(0, S.duration - S.span), t - lead));
      }
    }
    drawOverview();
    drawDetail();
    updateClock();
    if (isPlaying() || S.drag) requestDraw();
  }

  function canvasSize(canvas) {
    const r = canvas.getBoundingClientRect();
    return { w: Math.max(120, Math.round(r.width)), h: Math.max(40, Math.round(r.height)) };
  }

  function drawWave(ctx, x0, w, h, t0, t1, c) {
    const wave = S.wave;
    const mid = h / 2;
    const secPerPx = (t1 - t0) / w;
    const decoded = wave ? wave.decodedUntil() : 0;
    ctx.fillStyle = c.wave;
    for (let x = 0; x < w; x += 1) {
      const a = t0 + x * secPerPx;
      if (a >= S.duration) break;
      if (!wave || a >= decoded) {
        ctx.fillStyle = c.waveDim;
        ctx.fillRect(x0 + x, mid - 0.5, 1, 1);
        ctx.fillStyle = c.wave;
        continue;
      }
      const r = wave.range(a, a + secPerPx);
      if (!r) continue;
      const top = mid - Math.max(0.5, r.max * mid * 0.95);
      const bottom = mid - Math.min(-0.5, r.min * mid * 0.95);
      ctx.fillRect(x0 + x, top, 1, Math.max(1, bottom - top));
    }
  }

  function drawOverview() {
    const canvas = el.overview;
    if (!canvas) return;
    const size = canvasSize(canvas);
    const { ctx, w, h } = UiKit.prepareHiDpiCanvas(canvas, size.w, size.h, size);
    const c = colors();
    ctx.clearRect(0, 0, w, h);
    if (!S.duration) return;
    // The waveform is drawn once into a cache (again while it is being decoded, at most twice a second).
    const t = performance.now();
    if (!overviewCache || overviewCache.w !== w || overviewCache.h !== h || (S.decoding && t - lastCacheAt > 500 && overviewCache.upto !== (S.wave ? S.wave.decodedUntil() : 0))) {
      const off = document.createElement("canvas");
      const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
      off.width = Math.round(w * dpr);
      off.height = Math.round(h * dpr);
      const octx = off.getContext("2d");
      octx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawWave(octx, 0, w, h, 0, S.duration, c);
      overviewCache = { canvas: off, w, h, upto: S.wave ? S.wave.decodedUntil() : 0 };
      lastCacheAt = t;
    }
    ctx.drawImage(overviewCache.canvas, 0, 0, w, h);
    const x = (sec) => (sec / S.duration) * w;
    // The close-up's stretch.
    ctx.fillStyle = c.view;
    ctx.strokeStyle = c.viewBorder;
    const vx = x(S.viewStart);
    const vw = Math.max(2, x(Math.min(S.duration, S.viewStart + S.span)) - vx);
    ctx.fillRect(vx, 0, vw, h);
    ctx.strokeRect(vx + 0.5, 0.5, vw - 1, h - 1);
    // Markers: a line and a numbered flag.
    ctx.font = "700 10px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    S.markers.forEach((m, i) => {
      const mx = Math.round(x(m.start)) + 0.5;
      const color = m.suggested ? c.suggested : c.marker;
      ctx.strokeStyle = color;
      ctx.lineWidth = m.id === S.selectedId ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(mx, 0);
      ctx.lineTo(mx, h);
      ctx.stroke();
      const label = String(i + 1);
      const lw = Math.max(14, ctx.measureText(label).width + 6);
      ctx.fillStyle = color;
      ctx.fillRect(mx, 0, lw, 13);
      ctx.fillStyle = c.markerText;
      ctx.fillText(label, mx + 3, 7);
    });
    ctx.lineWidth = 1;
    // The playhead.
    const px = Math.round(x(now())) + 0.5;
    ctx.strokeStyle = c.playhead;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  function tickStep(span) {
    if (span <= 20) return 1;
    if (span <= 70) return 5;
    if (span <= 320) return 30;
    return 60;
  }

  function drawDetail() {
    const canvas = el.detail;
    if (!canvas) return;
    const size = canvasSize(canvas);
    const { ctx, w, h } = UiKit.prepareHiDpiCanvas(canvas, size.w, size.h, size);
    const c = colors();
    ctx.clearRect(0, 0, w, h);
    if (!S.duration) return;
    const t0 = S.viewStart;
    const t1 = t0 + S.span;
    const ruler = 16;
    const x = (sec) => ((sec - t0) / S.span) * w;
    // The ruler and its grid.
    ctx.fillStyle = c.muted;
    ctx.strokeStyle = c.grid;
    ctx.font = "600 10px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    const step = tickStep(S.span);
    for (let s = Math.ceil(t0 / step) * step; s <= t1; s += step) {
      const gx = Math.round(x(s)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(gx, ruler);
      ctx.lineTo(gx, h);
      ctx.stroke();
      ctx.fillText(Model.formatClock(s), gx + 3, ruler / 2);
    }
    ctx.save();
    ctx.translate(0, ruler);
    drawWave(ctx, 0, w, h - ruler, t0, t1, c);
    ctx.restore();
    // Markers: a line, a flag with the number and the bhajan.
    ctx.font = "700 11px system-ui, sans-serif";
    S.markers.forEach((m, i) => {
      if (m.start < t0 - 30 || m.start > t1) return;
      const mx = Math.round(x(m.start)) + 0.5;
      const color = m.suggested ? c.suggested : c.marker;
      ctx.strokeStyle = color;
      ctx.lineWidth = m.id === S.selectedId ? 2.5 : 1.5;
      ctx.beginPath();
      ctx.moveTo(mx, ruler);
      ctx.lineTo(mx, h);
      ctx.stroke();
      const dragging = S.drag && S.drag.id === m.id && S.drag.moved;
      const label = `${i + 1}  ${m.title || "Choose the bhajan"}${dragging ? `  ${Model.formatClock(m.start, true)}` : ""}`;
      const lw = Math.min(w - 4, ctx.measureText(label).width + 10);
      ctx.fillStyle = color;
      ctx.fillRect(mx, ruler, lw, 17);
      ctx.fillStyle = c.markerText;
      ctx.save();
      ctx.beginPath();
      ctx.rect(mx, ruler, lw, 17);
      ctx.clip();
      ctx.fillText(label, mx + 5, ruler + 9);
      ctx.restore();
    });
    ctx.lineWidth = 1;
    const px = Math.round(x(now())) + 0.5;
    if (px >= 0 && px <= w) {
      ctx.strokeStyle = c.playhead;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();
      ctx.lineWidth = 1;
    }
  }

  function updateClock() {
    if (!el.clock) return;
    const text = S.duration ? `${Model.formatClock(now(), true)} / ${Model.formatClock(S.duration)}` : "0:00 / 0:00";
    if (el.clock.textContent !== text) el.clock.textContent = text;
  }

  // ---- pointer: seek, select and drag markers ------------------------------------------------------------------

  function timeAtX(canvas, clientX) {
    const r = canvas.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)));
    return canvas === el.overview ? f * S.duration : S.viewStart + f * S.span;
  }

  function markerAtX(canvas, clientX) {
    const r = canvas.getBoundingClientRect();
    const px = clientX - r.left;
    let best = null;
    let bestD = MARKER_HIT_PX + 1;
    S.markers.forEach((m) => {
      const mx = canvas === el.overview ? (m.start / S.duration) * r.width : ((m.start - S.viewStart) / S.span) * r.width;
      const d = Math.abs(mx - px);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    });
    return best;
  }

  function wireCanvas(canvas) {
    if (!canvas) return;
    canvas.addEventListener("pointerdown", (ev) => {
      if (!S.duration || ev.button > 0) return;
      ev.preventDefault();
      canvas.focus({ preventScroll: true });
      const hit = markerAtX(canvas, ev.clientX);
      try {
        canvas.setPointerCapture(ev.pointerId);
      } catch (_) { }
      if (hit) {
        S.selectedId = hit.id;
        S.drag = { id: hit.id, canvas, startX: ev.clientX, moved: false, from: hit.start };
        S.follow = false;
      } else {
        S.drag = { scrub: true, canvas };
        seek(timeAtX(canvas, ev.clientX));
      }
      renderMarkerList();
      requestDraw();
    });
    canvas.addEventListener("pointermove", (ev) => {
      if (!S.drag || S.drag.canvas !== canvas) {
        if (S.duration) canvas.style.cursor = markerAtX(canvas, ev.clientX) ? "ew-resize" : "pointer";
        return;
      }
      if (S.drag.scrub) {
        seek(timeAtX(canvas, ev.clientX));
        return;
      }
      if (!S.drag.moved && Math.abs(ev.clientX - S.drag.startX) < 3) return;
      S.drag.moved = true;
      const sec = timeAtX(canvas, ev.clientX);
      S.markers = S.markers.map((m) => (m.id === S.drag.id ? Object.assign({}, m, { start: Math.max(0, Math.min(S.duration - 0.5, sec)), suggested: false }) : m));
      requestDraw();
    });
    const end = () => {
      if (!S.drag || S.drag.canvas !== canvas) return;
      const d = S.drag;
      S.drag = null;
      if (d.id) {
        const m = S.markers.find((x) => x.id === d.id);
        if (d.moved && m) {
          S.markers = Model.moveMarker(S.markers, d.id, m.start, S.duration);
          saveDraftSoon();
        } else if (m) {
          seek(m.start);
        }
        S.follow = true;
        renderAll();
      }
      requestDraw();
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
  }

  // ---- markers: add, list, edit -----------------------------------------------------------------------------------

  function addMarkerHere() {
    if (!S.duration) return;
    const res = Model.addMarker(S.markers, now(), S.plan, S.duration);
    S.markers = res.list;
    S.selectedId = res.marker.id;
    saveDraftSoon();
    renderAll();
    requestDraw();
    setStatus(
      res.marker.title
        ? `Marker ${S.markers.indexOf(res.marker) + 1} at ${Model.formatClock(res.marker.start)}: ${res.marker.title}. Choose another bhajan in the list if that is not the one.`
        : `Marker at ${Model.formatClock(res.marker.start)}: choose its bhajan in the list.`
    );
  }

  function jumpMarker(dir) {
    const m = Model.neighbour(S.markers, now(), dir);
    if (!m) return;
    S.selectedId = m.id;
    seek(m.start);
    renderMarkerList();
  }

  function planLabel(p, i) {
    return `${i + 1}. ${p.title}${p.singer_name ? ` — ${p.singer_name}` : ""}`;
  }

  function renderMarkerList() {
    const list = el.markerList;
    if (!list) return;
    list.textContent = "";
    if (el.markerCount) el.markerCount.textContent = String(S.markers.length);
    show(el.markerEmpty, S.markers.length === 0);
    S.markers.forEach((m, i) => {
      const n = i + 1;
      const li = document.createElement("li");
      li.className = "ls-pub-marker";
      li.dataset.id = m.id;
      li.classList.toggle("is-selected", m.id === S.selectedId);
      li.classList.toggle("is-suggested", Boolean(m.suggested));
      li.classList.toggle("is-untitled", !m.title);

      const num = document.createElement("span");
      num.className = "ls-pub-marker-num";
      num.textContent = String(n);
      li.appendChild(num);

      const time = document.createElement("input");
      time.type = "text";
      time.className = "ls-input ls-pub-marker-time";
      time.value = Model.formatClock(m.start);
      time.setAttribute("aria-label", `Start of marker ${n}`);
      time.dataset.act = "time";
      li.appendChild(time);

      const nudge = document.createElement("span");
      nudge.className = "ls-pub-marker-nudge";
      nudge.setAttribute("role", "group");
      nudge.setAttribute("aria-label", `Move marker ${n}`);
      [-1, 1].forEach((delta) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ls-btn-mini";
        b.dataset.act = "nudge";
        b.dataset.delta = String(delta);
        b.textContent = delta < 0 ? "−1 s" : "+1 s";
        b.setAttribute("aria-label", `Marker ${n} ${delta < 0 ? "one second earlier" : "one second later"}`);
        nudge.appendChild(b);
      });
      li.appendChild(nudge);

      const sel = document.createElement("select");
      sel.className = "ls-select ls-pub-marker-bhajan";
      sel.dataset.act = "bhajan";
      sel.setAttribute("aria-label", `Bhajan of marker ${n}`);
      const opt = (value, text, selected) => {
        const o = document.createElement("option");
        o.value = value;
        o.textContent = text;
        if (selected) o.selected = true;
        sel.appendChild(o);
      };
      opt("", "Choose the bhajan…", !m.title);
      S.plan.forEach((p, idx) => opt(`p:${p.id}`, planLabel(p, idx), m.submissionId != null && String(m.submissionId) === String(p.id)));
      const linked = m.submissionId != null && S.plan.some((p) => String(p.id) === String(m.submissionId));
      if (m.title && !linked) opt("custom", `${m.title} (not in the plan)`, true);
      opt("other", "Another bhajan (type its name)…", false);
      li.appendChild(sel);

      const who = document.createElement("span");
      who.className = "ls-pub-marker-who";
      who.textContent = [m.singer, m.deity].filter(Boolean).join(" · ");
      li.appendChild(who);

      const actions = document.createElement("span");
      actions.className = "ls-pub-marker-actions";
      const action = (act, text, label, title) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ls-btn-mini";
        b.dataset.act = act;
        b.textContent = text;
        b.setAttribute("aria-label", label);
        if (title) b.title = title;
        actions.appendChild(b);
      };
      action("play", "▶", `Play from marker ${n}`, "Play from here");
      if (m.suggested) action("ok", "✓", `Marker ${n} is right`, "It starts at the right place");
      action("remove", "✕", `Remove marker ${n}`, "Remove");
      li.appendChild(actions);
      list.appendChild(li);
    });
  }

  async function onMarkerListEvent(ev) {
    const target = ev.target;
    const li = target && target.closest ? target.closest(".ls-pub-marker") : null;
    if (!li) return;
    const id = li.dataset.id;
    const m = S.markers.find((x) => x.id === id);
    if (!m) return;
    const act = target.dataset.act;
    if (ev.type === "click" && target.tagName === "BUTTON") {
      if (act === "nudge") {
        S.markers = Model.moveMarker(S.markers, id, m.start + Number(target.dataset.delta || 0), S.duration);
        S.selectedId = id;
        seek(m.start + Number(target.dataset.delta || 0));
      } else if (act === "play") {
        S.selectedId = id;
        seek(m.start);
        play();
      } else if (act === "ok") {
        S.markers = Model.updateMarker(S.markers, id, {});
      } else if (act === "remove") {
        S.markers = Model.removeMarker(S.markers, id);
        if (S.selectedId === id) S.selectedId = null;
      } else {
        return;
      }
      saveDraftSoon();
      renderAll();
      requestDraw();
      return;
    }
    if (ev.type === "change" && act === "time") {
      const sec = Model.parseClock(target.value);
      if (sec == null || (S.duration && sec >= S.duration)) {
        target.value = Model.formatClock(m.start);
        setStatus(sec == null ? "Type the time as h:mm:ss or m:ss." : "That time is after the end of the recording.", "error");
        return;
      }
      S.markers = Model.moveMarker(S.markers, id, sec, S.duration);
      S.selectedId = id;
      seek(sec);
    } else if (ev.type === "change" && act === "bhajan") {
      const v = target.value;
      if (v.startsWith("p:")) {
        const p = S.plan.find((x) => `p:${x.id}` === v);
        S.markers = Model.assignMarker(S.markers, id, p || null);
      } else if (v === "other") {
        const answer = await UiKit.askInPage({
          title: "A bhajan that is not in the plan",
          fields: [
            { label: "Bhajan title", value: "", required: true },
            { label: "Singer", value: Model.GENERIC_SINGER }
          ],
          okLabel: "Use it"
        });
        if (answer && answer[0].trim()) {
          S.markers = Model.assignMarker(S.markers, id, null, { title: answer[0], singer: answer[1] });
        }
      } else if (v === "") {
        S.markers = Model.assignMarker(S.markers, id, null, { title: "" });
      } else {
        return;
      }
      S.selectedId = id;
    } else {
      return;
    }
    saveDraftSoon();
    renderAll();
    requestDraw();
  }

  function renderPlan() {
    const list = el.planList;
    if (!list) return;
    list.textContent = "";
    if (el.planCount) el.planCount.textContent = S.plan.length ? `(${S.plan.length})` : "";
    if (!S.plan.length) {
      const li = document.createElement("li");
      li.className = "ls-pub-plan-empty";
      li.textContent = "No bhajans are planned for this date. Markers can still be named by hand.";
      list.appendChild(li);
      return;
    }
    S.plan.forEach((p, i) => {
      const m = S.markers.find((x) => x.submissionId != null && String(x.submissionId) === String(p.id));
      const li = document.createElement("li");
      li.className = "ls-pub-plan-item";
      li.classList.toggle("is-marked", Boolean(m));
      const num = document.createElement("span");
      num.className = "ls-pub-plan-num";
      num.textContent = String(i + 1);
      const text = document.createElement("span");
      text.className = "ls-pub-plan-text";
      const strong = document.createElement("strong");
      strong.textContent = p.title;
      const small = document.createElement("small");
      small.textContent = [p.singer_name, p.deity].filter(Boolean).join(" · ");
      text.appendChild(strong);
      text.appendChild(small);
      const at = document.createElement("span");
      at.className = "ls-pub-plan-at";
      at.textContent = m ? Model.formatClock(m.start) : "not marked";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ls-btn-mini";
      btn.dataset.planId = String(p.id);
      btn.disabled = !S.duration;
      btn.textContent = m ? "Go to" : "Mark here";
      btn.setAttribute("aria-label", m ? `Go to the marker of ${p.title}` : `Mark ${p.title} at the playhead`);
      li.appendChild(num);
      li.appendChild(text);
      li.appendChild(at);
      li.appendChild(btn);
      list.appendChild(li);
    });
  }

  function onPlanClick(ev) {
    const btn = ev.target && ev.target.closest ? ev.target.closest("button[data-plan-id]") : null;
    if (!btn || !S.duration) return;
    const p = S.plan.find((x) => String(x.id) === btn.dataset.planId);
    if (!p) return;
    const m = S.markers.find((x) => x.submissionId != null && String(x.submissionId) === String(p.id));
    if (m) {
      S.selectedId = m.id;
      seek(m.start);
    } else {
      const res = Model.addMarker(S.markers, now(), [], S.duration);
      S.markers = Model.assignMarker(res.list, res.marker.id, p);
      S.selectedId = res.marker.id;
      saveDraftSoon();
    }
    renderAll();
    requestDraw();
  }

  function renderPublished() {
    const box = el.published;
    if (!box) return;
    box.textContent = "";
    const ex = S.existing;
    show(box, Boolean(ex));
    if (!ex) return;
    const head = document.createElement("strong");
    head.textContent = `Already published for ${prettyDate(S.date)}`;
    const line = document.createElement("span");
    const count = (ex.timestamps || []).length;
    line.textContent = `"${ex.title}" · ${Model.formatClock(ex.duration_seconds || 0)} · ${count} marker${count === 1 ? "" : "s"}`;
    const rule = document.createElement("span");
    rule.className = "ls-pub-published-rule";
    rule.textContent = canReplace
      ? "Publishing again replaces it (you are a super admin). Or update only its markers."
      : "Only a super admin can replace it. You can update its markers.";
    const link = document.createElement("a");
    link.href = `/plan-view?session_date=${encodeURIComponent(S.date)}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.className = "ls-pub-published-link";
    link.textContent = "Open its page";
    box.appendChild(head);
    box.appendChild(line);
    box.appendChild(rule);
    box.appendChild(link);
  }

  function renderChecks() {
    const ul = el.checks;
    if (!ul) return;
    ul.textContent = "";
    const review = Model.reviewMarkers(S.markers, S.plan, S.duration, Markers);
    const missing = S.plan.filter((p) => !S.markers.some((m) => m.submissionId != null && String(m.submissionId) === String(p.id))).length;
    const items = [
      [S.file && S.duration ? "ok" : "todo", S.file && S.duration ? `${S.file.name} (${Model.formatClock(S.duration)})` : "Choose the final MP3"],
      [
        S.markers.length && !review.blocking.length ? "ok" : S.markers.length ? "bad" : "warn",
        S.markers.length ? (review.blocking[0] || `${S.markers.length} marker${S.markers.length === 1 ? "" : "s"}, each with its bhajan`) : "No markers yet (listeners could not jump to a bhajan)"
      ],
      [
        !S.plan.length || !missing ? "ok" : "warn",
        !S.plan.length ? "No plan for this date" : missing ? `${missing} planned bhajan${missing === 1 ? " has" : "s have"} no marker` : "Every planned bhajan has its marker"
      ],
      [
        !S.existing ? "ok" : canReplace ? "warn" : "bad",
        !S.existing ? "Nothing published for this date yet" : canReplace ? "Replaces the recording published for this date" : "Already published: only a super admin can replace it"
      ],
      [r2Configured ? "ok" : "bad", r2Configured ? "Cloudflare R2 is set up" : "Cloudflare R2 keys are missing on the server"]
    ];
    items.forEach(([state, text]) => {
      const li = document.createElement("li");
      li.className = `ls-pub-check is-${state}`;
      const mark = document.createElement("span");
      mark.className = "ls-pub-check-mark";
      mark.setAttribute("aria-hidden", "true");
      mark.textContent = state === "ok" ? "✓" : state === "bad" ? "✕" : state === "warn" ? "!" : "·";
      const label = document.createElement("span");
      label.textContent = text;
      li.appendChild(mark);
      li.appendChild(label);
      ul.appendChild(li);
    });
    return review;
  }

  function renderButtons(review) {
    const hasFile = Boolean(S.file && S.duration);
    [el.play, el.back, el.fwd, el.add].forEach((b) => {
      if (b) b.disabled = !hasFile;
    });
    if (el.prev) el.prev.disabled = !hasFile || !S.markers.length;
    if (el.next) el.next.disabled = !hasFile || !S.markers.length;
    if (el.suggest) el.suggest.disabled = !hasFile || S.decoding || !S.wave || S.uploading;
    if (el.clear) el.clear.disabled = !S.markers.length || S.uploading;
    const bridge = window.LiveStudioBridge;
    const liveInfo = bridge && typeof bridge.getLiveMarkerInfo === "function"
      ? bridge.getLiveMarkerInfo(S.date)
      : { markers: bridge && typeof bridge.getLiveMarkersFor === "function" ? bridge.getLiveMarkersFor(S.date) : [], fromEarlierTake: false };
    const live = liveInfo.markers;
    show(el.useLive, live.length > 0 && !S.uploading);
    if (el.useLive) {
      el.useLive.textContent = `Use the ${live.length} marker${live.length === 1 ? "" : "s"} taken live${liveInfo.fromEarlierTake ? " (an earlier take)" : ""}`;
    }
    const pub = (S.existing && S.existing.timestamps) || [];
    show(el.usePublished, pub.length > 0 && !S.uploading);
    if (el.usePublished) el.usePublished.textContent = `Use the ${pub.length} published marker${pub.length === 1 ? "" : "s"}`;
    const blocked = !hasFile || review.blocking.length > 0 || !r2Configured || (S.existing && !canReplace);
    if (el.publish) {
      el.publish.disabled = Boolean(blocked || S.uploading);
      el.publish.textContent = S.existing && canReplace ? "Upload & replace" : "Upload & publish";
    }
    show(el.cancel, S.uploading);
    show(el.updateMarkers, Boolean(S.existing) && !S.uploading);
    if (el.updateMarkers) el.updateMarkers.disabled = !S.markers.length || S.markers.some((m) => !m.title);
    if (el.date) el.date.disabled = S.uploading;
    if (el.fileInput) el.fileInput.disabled = S.uploading;
    if (el.drop) el.drop.classList.toggle("is-disabled", S.uploading);
    show(el.trackEmpty, !hasFile);
    pane.classList.toggle("has-file", hasFile);
  }

  function renderAll() {
    renderMarkerList();
    renderPlan();
    renderPublished();
    const review = renderChecks();
    renderButtons(review);
    requestDraw();
  }

  // ---- starting points: suggestions, the live markers, the published ones --------------------------------------------

  async function replaceMarkersWith(list, what) {
    if (S.markers.length && !(await UiKit.confirmInPage(`Replace the ${S.markers.length} marker${S.markers.length === 1 ? "" : "s"} placed so far with ${what}?`, {
      title: "Replace the markers?",
      okLabel: "Replace them",
      danger: true
    }))) {
      return false;
    }
    S.markers = list;
    S.selectedId = list.length ? list[0].id : null;
    saveDraftSoon();
    renderAll();
    return true;
  }

  async function suggest() {
    if (!S.wave || !Markers || typeof Markers.suggestMarkers !== "function") return;
    const res = Markers.suggestMarkers({
      envelope: S.wave.envelope(),
      windowSec: S.wave.windowSec,
      durationSec: S.duration,
      plan: S.plan
    });
    if (!res.markers.length) {
      setStatus("No clear quiet between bhajans was found in this recording. Place the markers while you listen.", "error");
      return;
    }
    const list = Model.fromTimestamps(res.markers, { suggested: true });
    if (await replaceMarkersWith(list, `${list.length} suggested marker${list.length === 1 ? "" : "s"}`)) {
      setStatus(
        `Suggested ${list.length} marker${list.length === 1 ? "" : "s"} from the quiet between bhajans` +
          (res.unassignedPlan.length ? ` (${res.unassignedPlan.length} planned bhajan${res.unassignedPlan.length === 1 ? "" : "s"} left without one)` : "") +
          ". Check each: ▶ plays from it, drag it if it is off, ✓ when it is right.",
        "ok"
      );
    }
  }

  async function useLive() {
    const rows = window.LiveStudioBridge && window.LiveStudioBridge.getLiveMarkersFor ? window.LiveStudioBridge.getLiveMarkersFor(S.date) : [];
    if (!rows.length) return;
    const list = Model.fromTimestamps(rows, { suggested: true }).map((m) => Object.assign({}, m, { start: Math.min(m.start, Math.max(0, S.duration - 0.5)) }));
    if (await replaceMarkersWith(list, `the ${list.length} taken live`)) {
      setStatus("These are where the bhajans began in the raw recording: after your edits, drag each to where it begins in this MP3.", "ok");
    }
  }

  async function usePublished() {
    const rows = (S.existing && S.existing.timestamps) || [];
    if (!rows.length) return;
    const list = Model.fromTimestamps(rows, { suggested: false });
    if (await replaceMarkersWith(list, `the ${list.length} published`)) {
      setStatus("The published markers are loaded. Change them, then update them or publish the new file.", "ok");
    }
  }

  async function clearAll() {
    if (!S.markers.length) return;
    if (!(await UiKit.confirmInPage(`Remove all ${S.markers.length} markers?`, { title: "Clear the markers?", okLabel: "Remove them", danger: true }))) return;
    S.markers = [];
    S.selectedId = null;
    saveDraftSoon();
    renderAll();
  }

  // ---- publishing -----------------------------------------------------------------------------------------------

  // One journal per session date in this browser: an interrupted upload of the same file continues.
  async function journalFor(date) {
    if (!Journal || typeof Journal.createStore !== "function") return null;
    const key = `bp_publish_journal_${date}`;
    const store = Journal.createStore({
      read: async () => window.localStorage.getItem(key),
      write: async (text) => {
        try {
          window.localStorage.setItem(key, text);
          return true;
        } catch (_) {
          return false;
        }
      }
    });
    try {
      await store.load({ sessionDate: date, sessionUid: `session-${date}` });
      return store;
    } catch (_) {
      window.localStorage.removeItem(key);
      await store.load({ sessionDate: date, sessionUid: `session-${date}` });
      return store;
    }
  }

  function progress(pct, text) {
    show(el.progress, true);
    if (el.progressFill) el.progressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    if (text) setStatus(text);
  }

  async function confirmWarnings(review, verb) {
    if (!review.warnings.length) return true;
    return UiKit.confirmInPage(`${review.warnings.map((w) => `• ${w}`).join("\n")}\n\n${verb} anyway?`, {
      title: "Have a look first",
      okLabel: `${verb} anyway`
    });
  }

  async function publish() {
    if (S.uploading || !S.file || !S.duration) return;
    const date = S.date;
    const title = (el.title && el.title.value.trim()) || defaultTitle(date);
    const review = Model.reviewMarkers(S.markers, S.plan, S.duration, Markers);
    if (review.blocking.length) {
      setStatus(review.blocking[0], "error");
      return;
    }
    if (S.existing && !canReplace) {
      setStatus("This date already has a published recording. Only a super admin can replace it; you can update its markers.", "error");
      return;
    }
    if (!(await confirmWarnings(review, "Publish"))) return;
    if (S.existing && canReplace && !(await UiKit.confirmInPage(
      `${prettyDate(date)} already has "${S.existing.title}" published. Listeners will get this file and these markers instead.`,
      { title: "Replace the published recording?", okLabel: "Replace it", danger: true }
    ))) {
      return;
    }
    if (!R2 || typeof R2.uploadFileToR2AndPublish !== "function") {
      setStatus("The uploader did not load. Reload the page and try again.", "error");
      return;
    }
    pause();
    S.uploading = true;
    S.abort = new AbortController();
    renderAll();
    const file = S.file;
    try {
      progress(1, "Computing the file's checksum…");
      const sha = await R2.computeFileSha256(file, (f) => progress(1 + Math.round(f * 3), `Computing the file's checksum… ${Math.round(f * 100)}%`));
      const key = Model.storageKeyFor(date, sha, file.name);
      const store = await journalFor(date);
      if (store) {
        // An unfinished upload of another file for this date can never be completed now: cancel it on R2.
        const cur = store.current().upload;
        if (cur && cur.uploadId && !cur.completedAt && cur.fileSha256 && cur.fileSha256 !== sha) {
          await store.update((j, c) => Journal.dropUpload(j, "Another file was chosen.", c));
        }
        for (const old of store.current().abandonedUploads || []) {
          try {
            await R2.abortMultipartUpload({ key: old.key, uploadId: old.uploadId, csrfToken });
          } catch (_) { }
          await store.update((j, c) => Journal.clearAbandoned(j, old.uploadId, c));
        }
      }
      const timestamps = Model.toTimestamps(S.markers, S.duration);
      const res = await R2.uploadFileToR2AndPublish({
        file,
        sessionDate: date,
        sessionUid: `session-${date}`,
        title,
        storageKey: key,
        durationSeconds: Math.round(S.duration),
        timestamps,
        clearTimestamps: true,
        isPublished: true,
        notifyDevotees: Boolean(el.notify && el.notify.checked),
        artifactRole: "final_master",
        checksumSha256: sha,
        journal: store ? Journal.uploadAdapter(store) : null,
        csrfToken,
        signal: S.abort.signal,
        onProgress: (info) => progress(info.pct || 0, info.message || "")
      });
      if (store) {
        await store.update((j, c) => Journal.recordPublish(j, {
          key: res.storageKey,
          url: res.audioUrl,
          audioId: res.audio && res.audio.id,
          title: res.audio && res.audio.title,
          timestampCount: res.timestampCount,
          linkedCount: res.linkedTimestampCount,
          sha256: res.checksumSha256,
          file: file.name
        }, c));
        await store.flush();
      }
      dropDraft(date);
      progress(100);
      const unlinked = (res.timestampCount || 0) - (res.linkedTimestampCount || 0);
      setStatus(
        `Published "${res.audio ? res.audio.title : title}" for ${prettyDate(date)} with ${res.timestampCount} bhajan marker${res.timestampCount === 1 ? "" : "s"}` +
          (unlinked > 0 ? ` (${unlinked} not linked to a planned bhajan)` : "") +
          (res.pushSummary ? "; devotees were notified." : "."),
        "ok"
      );
      if (date === S.date) {
        S.existing = await fetch(`/admin/api/sessions/${encodeURIComponent(date)}/audio?files=0`, { credentials: "same-origin" })
          .then((r) => (r.ok ? r.json() : null))
          .then((j) => (j && j.success ? j.audio : null))
          .catch(() => S.existing);
      }
    } catch (err) {
      setStatus(err && err.cancelled ? err.message : `The upload did not finish: ${err && err.message ? err.message : err}`, err && err.cancelled ? "" : "error");
    } finally {
      S.uploading = false;
      S.abort = null;
      setTimeout(() => {
        if (!S.uploading) show(el.progress, false);
      }, 4000);
      renderAll();
    }
  }

  async function updateMarkersOnly() {
    const ex = S.existing;
    if (!ex || S.uploading) return;
    const duration = S.file && S.duration ? S.duration : Number(ex.duration_seconds) || 0;
    const review = Model.reviewMarkers(S.markers, S.plan, duration, Markers);
    if (review.blocking.length) {
      setStatus(review.blocking[0], "error");
      return;
    }
    if (S.file && S.duration && ex.duration_seconds && Math.abs(S.duration - ex.duration_seconds) > 2) {
      const ok = await UiKit.confirmInPage(
        `The MP3 loaded here is ${Model.formatClock(S.duration)} long; the published one is ${Model.formatClock(ex.duration_seconds)}. ` +
          "Markers placed on one land in the wrong places on the other.",
        { title: "Is this the published recording?", okLabel: "Update the markers anyway", danger: true }
      );
      if (!ok) return;
    }
    if (!(await confirmWarnings(review, "Update"))) return;
    if (el.updateMarkers) el.updateMarkers.disabled = true;
    try {
      const timestamps = Model.toTimestamps(S.markers, duration);
      const res = await postJson(`/admin/api/sessions/${encodeURIComponent(S.date)}/audio/timestamps`, { timestamps });
      S.existing = Object.assign({}, ex, { timestamps: res.timestamps || [] });
      dropDraft(S.date);
      setStatus(res.message || `Saved ${res.count} markers on the published recording.`, "ok");
    } catch (err) {
      setStatus(`The markers were not saved: ${err.message}`, "error");
    } finally {
      renderAll();
    }
  }

  async function retryQueued() {
    if (!R2 || typeof R2.retryPendingUploads !== "function" || S.uploading) return;
    if (el.retry) el.retry.disabled = true;
    try {
      const results = await R2.retryPendingUploads({
        csrfToken,
        // A queued upload of the file loaded here is sent from it (a large one has no copy in the browser).
        resolveFile: async (item) => (S.file && item.filename === S.file.name && Number(item.size) === S.file.size ? S.file : null),
        journalFor: async (item) => {
          const store = await journalFor(item.sessionDate);
          return store ? Journal.uploadAdapter(store) : null;
        },
        onProgress: (info) => progress(info.pct || 0, info.message || "")
      });
      const done = results.filter((r) => r.success).length;
      const skipped = results.filter((r) => r.skipped);
      setStatus(
        done
          ? `Published ${done} queued upload${done === 1 ? "" : "s"}.`
          : skipped.length
            ? `Nothing could be sent: ${skipped[0].reason}. Choose that MP3 again, then retry.`
            : "The queued uploads did not finish. Check the connection and retry.",
        done ? "ok" : "error"
      );
    } catch (err) {
      setStatus(`Retrying failed: ${err.message}`, "error");
    } finally {
      if (el.retry) el.retry.disabled = false;
      renderAll();
    }
  }

  // ---- wiring -------------------------------------------------------------------------------------------------------

  if (el.fileInput) {
    el.fileInput.addEventListener("change", () => {
      const f = el.fileInput.files && el.fileInput.files[0];
      el.fileInput.value = "";
      chooseFile(f);
    });
  }
  if (el.drop) {
    el.drop.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      el.drop.classList.add("is-over");
    });
    el.drop.addEventListener("dragleave", () => el.drop.classList.remove("is-over"));
    el.drop.addEventListener("drop", (ev) => {
      ev.preventDefault();
      el.drop.classList.remove("is-over");
      const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      chooseFile(f);
    });
  }
  wireCanvas(el.overview);
  wireCanvas(el.detail);
  if (el.play) el.play.addEventListener("click", () => (isPlaying() ? pause() : play()));
  if (el.back) el.back.addEventListener("click", () => seek(now() - 5));
  if (el.fwd) el.fwd.addEventListener("click", () => seek(now() + 5));
  if (el.add) el.add.addEventListener("click", addMarkerHere);
  if (el.prev) el.prev.addEventListener("click", () => jumpMarker(-1));
  if (el.next) el.next.addEventListener("click", () => jumpMarker(1));
  if (el.suggest) el.suggest.addEventListener("click", suggest);
  if (el.useLive) el.useLive.addEventListener("click", useLive);
  if (el.usePublished) el.usePublished.addEventListener("click", usePublished);
  if (el.clear) el.clear.addEventListener("click", clearAll);
  if (el.markerList) {
    el.markerList.addEventListener("click", onMarkerListEvent);
    el.markerList.addEventListener("change", onMarkerListEvent);
    el.markerList.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && ev.target && ev.target.dataset && ev.target.dataset.act === "time") ev.target.blur();
    });
  }
  if (el.planList) el.planList.addEventListener("click", onPlanClick);
  if (el.date) el.date.addEventListener("change", () => loadSession(el.date.value));
  if (el.title) el.title.addEventListener("input", saveDraftSoon);
  if (el.publish) el.publish.addEventListener("click", publish);
  if (el.updateMarkers) el.updateMarkers.addEventListener("click", updateMarkersOnly);
  if (el.retry) el.retry.addEventListener("click", retryQueued);
  if (el.cancel) {
    el.cancel.addEventListener("click", () => {
      if (!S.abort) return;
      el.cancel.disabled = true;
      setStatus("Cancelling the upload… (the parts already sent are kept: Publish continues from there)");
      S.abort.abort();
      setTimeout(() => {
        el.cancel.disabled = false;
      }, 1500);
    });
  }
  document.querySelectorAll("[data-pub-zoom]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const span = Number(btn.dataset.pubZoom);
      if (!ZOOMS.includes(span)) return;
      S.span = span;
      S.follow = true;
      document.querySelectorAll("[data-pub-zoom]").forEach((b) => {
        const on = b === btn;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
      requestDraw();
    });
  });

  // Keys while Publish shows, outside text fields and lists: Space, M, arrows, [ and ].
  document.addEventListener("keydown", (ev) => {
    if (!S.visible || !S.file || ev.ctrlKey || ev.metaKey || ev.altKey || ev.defaultPrevented) return;
    const t = ev.target;
    if (t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(t.tagName) || (t.closest && t.closest("dialog")))) {
      if (!(t.tagName === "BUTTON" && ev.key !== " " && ev.key !== "Enter")) return;
    }
    let handled = true;
    if (ev.key === " ") isPlaying() ? pause() : play();
    else if (ev.key === "m" || ev.key === "M") addMarkerHere();
    else if (ev.key === "ArrowLeft") seek(now() - (ev.shiftKey ? 1 : 5));
    else if (ev.key === "ArrowRight") seek(now() + (ev.shiftKey ? 1 : 5));
    else if (ev.key === "[") jumpMarker(-1);
    else if (ev.key === "]") jumpMarker(1);
    else handled = false;
    if (handled) ev.preventDefault();
  });

  window.addEventListener("ls:studio-tab", (ev) => {
    S.visible = Boolean(ev && ev.detail && ev.detail.tab === "publish");
    if (!S.visible) {
      pause();
      saveDraftNow();
    } else {
      palette = null;
      requestDraw(true);
    }
  });
  window.addEventListener("resize", () => requestDraw(true));
  if (typeof ResizeObserver === "function" && el.overview) {
    new ResizeObserver(() => requestDraw(true)).observe(el.overview);
  }
  if (typeof MutationObserver === "function") {
    new MutationObserver(() => {
      palette = null;
      requestDraw(true);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
  }
  window.addEventListener("pagehide", saveDraftNow);
  window.addEventListener("online", () => {
    if (!S.uploading && R2 && typeof R2.getPendingUploads === "function" && R2.getPendingUploads().length) {
      setStatus("The connection is back: retry the queued upload.");
    }
  });

  // For the studio (decorations pause while playing; the leave guard during an upload) and for tests.
  window.LiveStudioPublish = {
    isPlaying,
    isUploading: () => S.uploading,
    state: () => ({
      date: S.date,
      file: S.file ? { name: S.file.name, size: S.file.size } : null,
      duration: S.duration,
      decoding: S.decoding,
      decodedUntil: S.wave ? S.wave.decodedUntil() : 0,
      markers: S.markers.map((m) => Object.assign({}, m)),
      plan: S.plan.slice(),
      existing: S.existing,
      uploading: S.uploading
    }),
    chooseFile
  };

  loadSession(S.date);
})();
