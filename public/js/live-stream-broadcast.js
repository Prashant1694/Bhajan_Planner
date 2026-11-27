/**
 * Live broadcast controller: one state machine for going live, streaming, reconnecting and stopping.
 * DOM-free (the studio UI renders its state). fetch, WebSocket, Worker, timers and the recorder are
 * injectable, so reconnect/backoff and stop ordering are unit-tested (tests/studioBroadcast.test.js).
 *
 *   idle -> starting -> live <-> reconnecting -> stopping -> idle
 *
 * Encoded MP3 chunks go to listeners through the ingest socket and, byte for byte, to the SSD stream copy
 * (recorder.pushStreamChunk) whether or not the socket is connected, so a network drop leaves no gap in
 * the operator's copy. Broadcasting is independent of raw-stem recording.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStudioBroadcast = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const STATUS = Object.freeze({
    IDLE: "idle",
    STARTING: "starting",
    LIVE: "live",
    RECONNECTING: "reconnecting",
    STOPPING: "stopping"
  });
  const SOCKET_OPEN = 1;
  // Close code the relay sends to a broadcaster replaced by a newer connection (services/liveStreamService.js).
  const SUPERSEDED_CLOSE_CODE = 4001;
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 15000;

  // Exponential backoff with a little jitter: 1 s, 2 s, 4 s ... capped at 15 s.
  function reconnectDelayMs(attempt, random = Math.random) {
    const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.max(0, attempt)));
    return Math.round(exp + random() * 250);
  }

  const noop = () => { };

  function createBroadcastController(deps = {}) {
    const fetchImpl = deps.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    const WebSocketImpl = deps.WebSocket || (typeof WebSocket === "function" ? WebSocket : null);
    const WorkerImpl = deps.Worker || (typeof Worker === "function" ? Worker : null);
    const timers = deps.timers || {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (t) => clearTimeout(t),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (t) => clearInterval(t),
      now: () => Date.now()
    };
    const random = deps.random || Math.random;
    const getRecorder = typeof deps.getRecorder === "function" ? deps.getRecorder : () => null;
    const headers = typeof deps.headers === "function" ? deps.headers : () => ({ "Content-Type": "application/json" });
    const ingestUrl = typeof deps.ingestUrl === "function"
      ? deps.ingestUrl
      : (token) => `/ws/live-stream/ingest?token=${encodeURIComponent(token)}`;
    const encoderUrl = deps.encoderUrl || "/js/live-stream-encoder-worker.js?v=1.0";
    const flushTimeoutMs = deps.flushTimeoutMs ?? 1500;
    const onState = deps.onState || noop;
    const onMessage = deps.onMessage || noop;
    const onListeners = deps.onListeners || noop;
    const onStats = deps.onStats || noop;

    let st = {
      status: STATUS.IDLE,
      startedAt: null,
      bytesSent: 0,
      listeners: 0,
      reconnectAttempts: 0,
      bitrateKbps: null
    };
    let token = null;
    let ws = null;
    let encoder = null;
    let reconnectTimer = null;
    let telemetryTimer = null;
    let flushWaiter = null;

    function getState() {
      return Object.assign({}, st);
    }

    function setStatus(status, extra) {
      st = Object.assign({}, st, extra || {}, { status });
      onState(getState());
    }

    // "On air" for the UI: live or briefly reconnecting.
    function isLive() {
      return st.status === STATUS.LIVE || st.status === STATUS.RECONNECTING;
    }

    function onEncoderMessage(ev) {
      const msg = ev && ev.data;
      if (!msg) return;
      if (msg.type === "chunk" && msg.buffer) {
        const u8 = new Uint8Array(msg.buffer);
        const rec = getRecorder();
        if (rec && typeof rec.isStreamCopyActive === "function" && rec.isStreamCopyActive()) {
          rec.pushStreamChunk(u8);
        }
        if (ws && ws.readyState === SOCKET_OPEN && (isLive() || st.status === STATUS.STOPPING)) {
          ws.send(msg.buffer);
          st.bytesSent += u8.byteLength;
        }
      } else if (msg.type === "flushed" && flushWaiter) {
        const done = flushWaiter;
        flushWaiter = null;
        done();
      }
    }

    function closeSocket(code, reason) {
      if (!ws) return;
      const sock = ws;
      ws = null;
      sock.onclose = null;
      try {
        sock.close(code, reason);
      } catch (_) { }
    }

    function scheduleReconnect() {
      const attempt = st.reconnectAttempts;
      const delay = reconnectDelayMs(attempt, random);
      setStatus(STATUS.RECONNECTING, { reconnectAttempts: attempt + 1 });
      onMessage(`Connection interrupted — reconnecting in ${(delay / 1000).toFixed(1)} s (attempt ${attempt + 1})...`, true);
      timers.clearTimeout(reconnectTimer);
      reconnectTimer = timers.setTimeout(() => {
        reconnectTimer = null;
        if (token && st.status === STATUS.RECONNECTING) openSocket();
      }, delay);
    }

    function openSocket() {
      if (!token || !WebSocketImpl) return;
      closeSocket();
      const sock = new WebSocketImpl(ingestUrl(token));
      sock.binaryType = "arraybuffer";
      ws = sock;
      sock.onopen = () => {
        if (ws !== sock) return;
        const wasReconnecting = st.status === STATUS.RECONNECTING;
        if (wasReconnecting) setStatus(STATUS.LIVE, { reconnectAttempts: 0 });
        onMessage(wasReconnecting ? "Reconnected to the broadcast relay." : "Connected to broadcast relay — streaming live audio!", false);
      };
      sock.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg && msg.type === "pong" && typeof msg.listeners === "number") {
            st.listeners = msg.listeners;
            onListeners(msg.listeners);
          }
        } catch (_) { }
      };
      sock.onclose = (ev) => {
        if (ws !== sock) return;
        ws = null;
        if (ev && ev.code === SUPERSEDED_CLOSE_CODE) {
          // Another studio window took over this broadcast. Reconnecting would knock it off again
          // (and back), so this window stops sending instead.
          standDown();
          return;
        }
        if (token && isLive()) scheduleReconnect();
      };
    }

    function startTelemetry() {
      timers.clearInterval(telemetryTimer);
      telemetryTimer = timers.setInterval(() => {
        if (st.startedAt) onStats({ elapsedMs: timers.now() - st.startedAt, bytesSent: st.bytesSent });
        if (ws && ws.readyState === SOCKET_OPEN) {
          try {
            ws.send(JSON.stringify({ type: "ping" }));
          } catch (_) { }
        }
      }, 1000);
    }

    function stopTimers() {
      timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      timers.clearInterval(telemetryTimer);
      telemetryTimer = null;
    }

    function terminateEncoder() {
      if (!encoder) return;
      try {
        encoder.terminate();
      } catch (_) { }
      encoder = null;
    }

    // Waits for the encoder's last MP3 frames ("flushed"), so the tail reaches listeners and the copy.
    function flushEncoder() {
      if (!encoder) return Promise.resolve();
      return new Promise((resolve) => {
        let timer = null;
        const done = () => {
          timers.clearTimeout(timer);
          resolve();
        };
        flushWaiter = done;
        timer = timers.setTimeout(() => {
          if (flushWaiter === done) flushWaiter = null;
          resolve();
        }, flushTimeoutMs);
        try {
          encoder.postMessage({ type: "flush" });
        } catch (_) {
          flushWaiter = null;
          done();
        }
      });
    }

    async function postJson(url, body) {
      const res = await fetchImpl(url, {
        method: "POST",
        credentials: "same-origin",
        headers: headers(),
        body: JSON.stringify(body || {})
      });
      let data = {};
      try {
        data = await res.json();
      } catch (_) { }
      return { res, data };
    }

    async function notifyServerStopped() {
      try {
        await postJson("/api/admin/live-stream/stop", {});
      } catch (_) { }
    }

    async function stopStreamCopy() {
      const rec = getRecorder();
      if (!rec || typeof rec.stopStreamCopy !== "function") return null;
      try {
        return await rec.stopStreamCopy();
      } catch (copyErr) {
        onMessage("Could not finalize the live stream copy: " + copyErr.message, true);
        return null;
      }
    }

    /**
     * opts: { title, sessionDate, bitrateKbps, accessMode, notifyDevotees, sampleRate }
     */
    async function start(opts = {}) {
      if (st.status !== STATUS.IDLE) throw new Error("A broadcast is already running.");
      if (!fetchImpl) throw new Error("Network requests are unavailable in this browser.");
      const kbps = Number(opts.bitrateKbps) || 320;
      setStatus(STATUS.STARTING, { bytesSent: 0, listeners: 0, reconnectAttempts: 0, startedAt: null, bitrateKbps: kbps });

      try {
        const { res, data } = await postJson("/api/admin/live-stream/start", {
          title: opts.title || "Live Bhajan Session",
          session_date: opts.sessionDate || "",
          bitrate_kbps: kbps,
          access_mode: opts.accessMode || "public",
          notify_devotees: Boolean(opts.notifyDevotees)
        });
        if (!res.ok || !data.success) throw new Error(data.error || "Failed to start broadcast");
        token = data.ingestToken;
      } catch (err) {
        setStatus(STATUS.IDLE);
        throw err;
      }

      const rec = getRecorder();
      if (rec && typeof rec.startStreamCopy === "function") {
        try {
          await rec.startStreamCopy({ sessionDate: opts.sessionDate, bitrateKbps: kbps });
        } catch (copyErr) {
          onMessage("Live stream copy could not be saved to the SSD: " + copyErr.message, true);
        }
      }

      try {
        if (!WorkerImpl) throw new Error("This browser cannot run the MP3 encoder (Web Workers unavailable).");
        encoder = new WorkerImpl(encoderUrl);
        encoder.onmessage = onEncoderMessage;
        encoder.postMessage({ type: "init", channels: 2, sampleRate: Number(opts.sampleRate) || 48000, kbps });
      } catch (err) {
        // The server already marked the stream live: undo that instead of leaving a dead stream.
        terminateEncoder();
        token = null;
        await notifyServerStopped();
        await stopStreamCopy();
        setStatus(STATUS.IDLE);
        throw err;
      }

      setStatus(STATUS.LIVE, { startedAt: timers.now() });
      openSocket();
      startTelemetry();
      return getState();
    }

    // Master PCM from the capture worklet (Int16 left/right; buffers are transferred to the encoder).
    function pushPcm(left, right) {
      if (!encoder || !isLive()) return false;
      encoder.postMessage({ type: "encode", left, right }, [left.buffer, right.buffer]);
      return true;
    }

    // Superseded by another studio window: stop locally without telling the server (the stream continues
    // from the other window). The SSD stream copy of this window is finalized.
    function standDown() {
      stopTimers();
      terminateEncoder();
      token = null;
      setStatus(STATUS.IDLE, { startedAt: null, reconnectAttempts: 0 });
      onMessage("Another studio window took over this broadcast. This window stopped sending.", true);
      stopStreamCopy();
    }

    // Order matters: flush encoder -> close socket -> tell the server -> finalize the SSD stream copy.
    async function stop() {
      if (st.status === STATUS.IDLE || st.status === STATUS.STOPPING) {
        return { streamCopy: null, alreadyStopped: true };
      }
      setStatus(STATUS.STOPPING);
      stopTimers();
      await flushEncoder();
      closeSocket(1000, "Admin ended stream");
      terminateEncoder();
      token = null;
      await notifyServerStopped();
      const streamCopy = await stopStreamCopy();
      setStatus(STATUS.IDLE, { startedAt: null, reconnectAttempts: 0 });
      return { streamCopy, alreadyStopped: false };
    }

    // Immediate teardown (page unload / tests). Does not contact the server.
    function dispose() {
      stopTimers();
      closeSocket();
      terminateEncoder();
      token = null;
      flushWaiter = null;
      st = Object.assign({}, st, { status: STATUS.IDLE });
    }

    return { start, stop, pushPcm, getState, isLive, dispose };
  }

  return { STATUS, SUPERSEDED_CLOSE_CODE, reconnectDelayMs, createBroadcastController };
});
