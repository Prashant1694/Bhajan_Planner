/**
 * Live broadcast controller: one state machine for going live, streaming, reconnecting and stopping.
 * DOM-free (the studio UI renders its state). fetch, WebSocket, Worker, timers and the recorder are
 * injectable, so reconnect/backoff and stop ordering are unit-tested (tests/studioBroadcast.test.js).
 *
 *   idle -> starting -> live <-> reconnecting -> stopping -> idle
 *                                  reconnecting -> idle (gave up, or the relay says the stream ended)
 *
 * Reconnecting (audit P3.3): retries come quickly (at most 3 s apart), a connection that answers nothing
 * for 5 s counts as lost, and the studio gives up after the relay's own grace period (120 s; 60 s for a
 * first connection). A relay that no longer knows the stream (the app restarted) closes the socket with
 * 4401, and the studio asks it to resume the same stream.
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
  const SOCKET_CONNECTING = 0;
  // Close code the relay sends to a broadcaster replaced by a newer connection (services/liveStreamService.js).
  const SUPERSEDED_CLOSE_CODE = 4001;
  // ... and to a socket whose token is not the live stream's: resume the stream.
  const UNKNOWN_STREAM_CLOSE_CODE = 4401;
  const RECONNECT_BASE_MS = 1000;
  // Every second of waiting is silence for the listeners, and the relay keeps the stream for 120 s.
  const RECONNECT_MAX_MS = 3000;
  // The relay answers the ping sent every second: nothing heard for this long means the connection is
  // gone, even when the browser has not noticed (a Wi-Fi drop often closes nothing).
  const ANSWER_DEADLINE_MS = 5000;
  // A socket still connecting after this is abandoned and tried again.
  const CONNECTING_DEADLINE_MS = 10000;
  const RECONNECT_GIVE_UP_MS = 120000;
  const FIRST_CONNECT_DEADLINE_MS = 60000;

  // Exponential backoff with a little jitter: 1 s, 2 s, then 3 s (the cap).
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
    // Bumped by start, stop and every ending: an await that comes back to an older generation does nothing.
    let generation = 0;
    // Since when the studio has had no working connection (null while connected), and whether this
    // broadcast ever had one.
    let lostAt = null;
    let everConnected = false;
    let lastHeardAt = 0;
    let socketOpenedAt = 0;
    // The message for the relay's first answer on a new socket (a socket it refuses also opens first).
    let pendingAnnouncement = null;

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
      } catch { }
    }

    function giveUpAfterMs() {
      return everConnected ? RECONNECT_GIVE_UP_MS : FIRST_CONNECT_DEADLINE_MS;
    }

    function gaveUp() {
      return lostAt != null && timers.now() - lostAt >= giveUpAfterMs();
    }

    // The broadcast ends here (the relay ends its side by itself). Nothing is sent to the server: its stop
    // ends whatever stream is live, which may by now be another one.
    function endBroadcast(message) {
      generation += 1;
      stopTimers();
      closeSocket();
      terminateEncoder();
      token = null;
      lostAt = null;
      setStatus(STATUS.IDLE, { startedAt: null, reconnectAttempts: 0 });
      onMessage(message, true);
      stopStreamCopy();
    }

    function endAfterGivingUp() {
      endBroadcast(
        everConnected
          ? "The connection to the broadcast relay could not be restored within 2 minutes, so the broadcast ended. Press Go Live to start again."
          : "Could not connect to the broadcast relay within a minute, so the broadcast did not start. Check the connection and press Go Live again."
      );
    }

    function scheduleReconnect() {
      if (lostAt == null) lostAt = timers.now();
      if (gaveUp()) {
        endAfterGivingUp();
        return;
      }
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

    // The relay no longer knows this stream (4401: the app restarted, or its grace period ended): ask it to
    // resume the same stream with this token; it answers with a new one.
    async function resumeStream() {
      const gen = generation;
      if (lostAt == null) lostAt = timers.now();
      if (gaveUp()) {
        endAfterGivingUp();
        return;
      }
      setStatus(STATUS.RECONNECTING, { reconnectAttempts: st.reconnectAttempts + 1 });
      onMessage("The broadcast relay restarted: resuming the stream...", true);
      let outcome = null;
      try {
        outcome = await postJson("/api/admin/live-stream/start", { resume_token: token });
      } catch { }
      if (gen !== generation || !token) return;
      const res = outcome && outcome.res;
      const data = (outcome && outcome.data) || {};
      if (res && res.ok && data.success && data.ingestToken) {
        token = data.ingestToken;
        openSocket();
        return;
      }
      if (res && [401, 403, 409, 410].includes(res.status)) {
        endBroadcast(
          res.status === 401
            ? "Your admin session has ended, so the broadcast could not be resumed. Sign in again and press Go Live."
            : `${data.error || "The broadcast ended on the server."} Press Go Live to start again.`
        );
        return;
      }
      scheduleReconnect(); // the relay is not reachable yet: the next socket asks again
    }

    // A socket that answers nothing (or never finishes connecting) is replaced.
    function dropDeadSocket(reason) {
      closeSocket(4000, reason);
      if (token && isLive()) scheduleReconnect();
    }

    function openSocket() {
      if (!token || !WebSocketImpl) return;
      closeSocket();
      const sock = new WebSocketImpl(ingestUrl(token));
      sock.binaryType = "arraybuffer";
      ws = sock;
      socketOpenedAt = timers.now();
      sock.onopen = () => {
        if (ws !== sock) return;
        const wasReconnecting = st.status === STATUS.RECONNECTING;
        // (The outage ends with the relay's first answer, below: a socket it closes at once with 4401
        // also opens first.)
        lastHeardAt = timers.now();
        if (wasReconnecting) setStatus(STATUS.LIVE, { reconnectAttempts: 0 });
        pendingAnnouncement = wasReconnecting ? "Reconnected to the broadcast relay." : "Connected to broadcast relay — streaming live audio!";
      };
      sock.onmessage = (ev) => {
        if (ws === sock) {
          lastHeardAt = timers.now();
          everConnected = true;
          lostAt = null;
          if (pendingAnnouncement) {
            onMessage(pendingAnnouncement, false);
            pendingAnnouncement = null;
          }
        }
        try {
          const msg = JSON.parse(ev.data);
          if (msg && msg.type === "pong" && typeof msg.listeners === "number") {
            st.listeners = msg.listeners;
            onListeners(msg.listeners);
          }
        } catch { }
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
        if (ev && ev.code === UNKNOWN_STREAM_CLOSE_CODE) {
          if (token && isLive()) resumeStream();
          return;
        }
        if (token && isLive()) scheduleReconnect();
      };
    }

    // Once a second: stats, the ping the relay answers, and the connection's health.
    function startTelemetry() {
      timers.clearInterval(telemetryTimer);
      telemetryTimer = timers.setInterval(() => {
        const now = timers.now();
        if (st.startedAt) onStats({ elapsedMs: now - st.startedAt, bytesSent: st.bytesSent });
        if (ws && ws.readyState === SOCKET_OPEN) {
          if (now - lastHeardAt > ANSWER_DEADLINE_MS) {
            dropDeadSocket("No answer from the relay");
            return;
          }
          try {
            ws.send(JSON.stringify({ type: "ping" }));
          } catch { }
          return;
        }
        if (ws && ws.readyState === SOCKET_CONNECTING && now - socketOpenedAt > CONNECTING_DEADLINE_MS) {
          dropDeadSocket("Connecting took too long");
          return;
        }
        if (isLive() && gaveUp()) endAfterGivingUp();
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
      } catch { }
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
      } catch { }
      return { res, data };
    }

    async function notifyServerStopped() {
      try {
        await postJson("/api/admin/live-stream/stop", {});
      } catch { }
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
      const gen = ++generation;
      everConnected = false;
      lostAt = null;
      setStatus(STATUS.STARTING, { bytesSent: 0, listeners: 0, reconnectAttempts: 0, startedAt: null, bitrateKbps: kbps });

      let started = null;
      try {
        const { res, data } = await postJson("/api/admin/live-stream/start", {
          title: opts.title || "Live Bhajan Session",
          session_date: opts.sessionDate || "",
          bitrate_kbps: kbps,
          access_mode: opts.accessMode || "public",
          notify_devotees: Boolean(opts.notifyDevotees)
        });
        if (!res.ok || !data.success) throw new Error(data.error || "Failed to start broadcast");
        started = data.ingestToken;
      } catch (err) {
        if (gen === generation) setStatus(STATUS.IDLE);
        throw err;
      }
      // Stopped while the server was starting the stream: it is ours, so it is stopped again.
      if (gen !== generation) {
        await notifyServerStopped();
        return getState();
      }
      token = started;

      const rec = getRecorder();
      if (rec && typeof rec.startStreamCopy === "function") {
        try {
          await rec.startStreamCopy({ sessionDate: opts.sessionDate, bitrateKbps: kbps });
        } catch (copyErr) {
          onMessage("Live stream copy could not be saved to the SSD: " + copyErr.message, true);
        }
      }
      if (gen !== generation) {
        await stopStreamCopy();
        return getState();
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
      lostAt = timers.now(); // not connected yet: the first connection has a minute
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
      generation += 1;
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
      generation += 1;
      lostAt = null;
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
      generation += 1;
      stopTimers();
      closeSocket();
      terminateEncoder();
      token = null;
      flushWaiter = null;
      st = Object.assign({}, st, { status: STATUS.IDLE });
    }

    return { start, stop, pushPcm, getState, isLive, dispose };
  }

  return {
    STATUS,
    SUPERSEDED_CLOSE_CODE,
    UNKNOWN_STREAM_CLOSE_CODE,
    ANSWER_DEADLINE_MS,
    RECONNECT_GIVE_UP_MS,
    FIRST_CONNECT_DEADLINE_MS,
    reconnectDelayMs,
    createBroadcastController
  };
});
