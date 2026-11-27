// Broadcast controller (public/js/live-stream-broadcast.js) with fake socket / worker / fetch / clock.
/* global queueMicrotask, setImmediate */
const test = require("node:test");
const assert = require("node:assert/strict");
const B = require("../public/js/live-stream-broadcast");

function makeTimers() {
  let now = 1000;
  let id = 0;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { const t = ++id; pending.set(t, { fn, at: now + ms, interval: 0 }); return t; },
    clearTimeout(t) { pending.delete(t); },
    setInterval(fn, ms) { const t = ++id; pending.set(t, { fn, at: now + ms, interval: ms }); return t; },
    clearInterval(t) { pending.delete(t); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [t, p] of pending) if (p.at <= target && (!next || p.at < next[1].at)) next = [t, p];
        if (!next) break;
        const [t, p] = next;
        now = p.at;
        if (p.interval) p.at += p.interval;
        else pending.delete(t);
        p.fn();
      }
      now = target;
    },
    timeoutDelays() { return [...pending.values()].filter((p) => !p.interval).map((p) => p.at - now); }
  };
}

function makeHarness({ startOk = true, withWorker = true } = {}) {
  const log = [];
  const sockets = [];
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(d) { this.sent.push(d); }
    close(code, reason) { this.readyState = 3; this.closedWith = [code, reason]; log.push("ws.close"); }
    open() { this.readyState = 1; if (this.onopen) this.onopen(); }
    drop() { this.readyState = 3; if (this.onclose) this.onclose(); }
    receive(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
  }
  const workers = [];
  class FakeWorker {
    constructor(url) { this.url = url; this.posted = []; workers.push(this); }
    postMessage(m, transfer) {
      this.posted.push({ m, transfer });
      if (m.type === "flush") {
        queueMicrotask(() => {
          this.onmessage({ data: { type: "chunk", buffer: new Uint8Array([7, 7, 7]).buffer } });
          log.push("encoder.flushed");
          this.onmessage({ data: { type: "flushed" } });
        });
      }
    }
    terminate() { this.terminated = true; log.push("encoder.terminate"); }
    chunk(bytes) { this.onmessage({ data: { type: "chunk", buffer: new Uint8Array(bytes).buffer } }); }
  }
  const fetchCalls = [];
  const fetch = async (url, opts) => {
    fetchCalls.push({ url, body: JSON.parse(opts.body) });
    log.push(`fetch ${url.split("/").pop()}`);
    const ok = url.endsWith("/start") ? startOk : true;
    return { ok, json: async () => (ok ? { success: true, ingestToken: "tok-1" } : { success: false, error: "server says no" }) };
  };
  const copied = [];
  let copyActive = false;
  const recorder = {
    startStreamCopy: async (o) => { copyActive = true; log.push(`copy.start ${o.sessionDate} ${o.bitrateKbps}`); },
    isStreamCopyActive: () => copyActive,
    pushStreamChunk: (u8) => copied.push(...u8),
    stopStreamCopy: async () => { copyActive = false; log.push("copy.stop"); return { file: { size: copied.length }, bytes: copied.length }; }
  };
  const states = [];
  const messages = [];
  const listeners = [];
  const stats = [];
  const timers = makeTimers();
  const ctl = B.createBroadcastController({
    fetch,
    WebSocket: FakeWS,
    Worker: withWorker ? FakeWorker : null,
    timers,
    random: () => 0,
    getRecorder: () => recorder,
    onState: (s) => states.push(s.status),
    onMessage: (t, e) => messages.push([t, e]),
    onListeners: (n) => listeners.push(n),
    onStats: (s) => stats.push(s)
  });
  return { ctl, sockets, workers, fetchCalls, copied, states, messages, listeners, stats, timers, log };
}

const START = { title: "Satsang", sessionDate: "2026-11-27", bitrateKbps: 192, accessMode: "public", notifyDevotees: false, sampleRate: 48000 };

test("go live: server start, SSD stream copy, encoder and ingest socket", async () => {
  const h = makeHarness();
  await h.ctl.start(START);
  assert.deepEqual(h.states, ["starting", "live"]);
  assert.equal(h.ctl.isLive(), true);
  assert.deepEqual(h.fetchCalls[0].body, { title: "Satsang", session_date: "2026-11-27", bitrate_kbps: 192, access_mode: "public", notify_devotees: false });
  assert.ok(h.log.includes("copy.start 2026-11-27 192"));
  assert.deepEqual(h.workers[0].posted[0].m, { type: "init", channels: 2, sampleRate: 48000, kbps: 192 });
  assert.ok(h.sockets[0].url.includes("tok-1"));
  await assert.rejects(h.ctl.start(START), /already running/);
});

test("every encoded chunk reaches the SSD copy; listeners get it only while connected", async () => {
  const h = makeHarness();
  await h.ctl.start(START);
  const enc = h.workers[0];
  enc.chunk([1, 2]); // socket not open yet
  h.sockets[0].open();
  enc.chunk([3, 4, 5]);
  assert.deepEqual(h.copied, [1, 2, 3, 4, 5]);
  assert.equal(h.sockets[0].sent.length, 1);
  assert.equal(h.ctl.getState().bytesSent, 3);
});

test("dropped connection reconnects with exponential backoff and keeps encoding", async () => {
  const h = makeHarness();
  await h.ctl.start(START);
  h.sockets[0].open();
  h.sockets[0].drop();
  assert.equal(h.ctl.getState().status, "reconnecting");
  assert.equal(h.ctl.isLive(), true, "still on air while reconnecting");
  assert.deepEqual(h.timers.timeoutDelays(), [1000]);
  // PCM keeps flowing to the encoder (and so to the SSD copy) during the outage.
  assert.equal(h.ctl.pushPcm(new Int16Array(4), new Int16Array(4)), true);
  h.workers[0].chunk([9]);
  assert.deepEqual(h.copied, [9]);

  h.timers.advance(1000);
  assert.equal(h.sockets.length, 2, "first retry after 1 s");
  h.sockets[1].drop();
  assert.deepEqual(h.timers.timeoutDelays(), [2000], "second retry waits 2 s");
  h.timers.advance(2000);
  h.sockets[2].open();
  assert.equal(h.ctl.getState().status, "live");
  assert.equal(h.ctl.getState().reconnectAttempts, 0, "backoff resets after a successful reconnect");
  assert.ok(h.messages.some(([t]) => /Reconnected/.test(t)));
  assert.equal(B.reconnectDelayMs(10, () => 0), 15000, "capped at 15 s");
});

test("stop flushes the encoder tail, closes the socket, tells the server, then finalizes the SSD copy", async () => {
  const h = makeHarness();
  await h.ctl.start(START);
  h.sockets[0].open();
  const res = await h.ctl.stop();
  assert.deepEqual(
    h.log.filter((l) => !l.startsWith("copy.start") && l !== "fetch start"),
    ["encoder.flushed", "ws.close", "encoder.terminate", "fetch stop", "copy.stop"]
  );
  assert.deepEqual(h.copied, [7, 7, 7], "flushed tail is in the stream copy");
  assert.equal(h.sockets[0].sent.length, 1, "and was sent to listeners");
  assert.deepEqual(h.sockets[0].closedWith, [1000, "Admin ended stream"]);
  assert.equal(res.streamCopy.bytes, 3);
  assert.deepEqual(h.states.slice(-2), ["stopping", "idle"]);
  assert.equal(h.ctl.pushPcm(new Int16Array(2), new Int16Array(2)), false);
  assert.equal((await h.ctl.stop()).alreadyStopped, true);
  h.timers.advance(60000);
  assert.equal(h.sockets.length, 1, "no reconnect after an intentional stop");
});

test("failed start leaves nothing running; encoder failure undoes the server start", async () => {
  const refused = makeHarness({ startOk: false });
  await assert.rejects(refused.ctl.start(START), /server says no/);
  assert.deepEqual(refused.states, ["starting", "idle"]);
  assert.equal(refused.workers.length + refused.sockets.length, 0);

  const noWorker = makeHarness({ withWorker: false });
  await assert.rejects(noWorker.ctl.start(START), /MP3 encoder/);
  assert.ok(noWorker.log.includes("fetch stop"), "server stream is stopped again");
  assert.ok(noWorker.log.includes("copy.stop"));
  assert.equal(noWorker.ctl.getState().status, "idle");
});

test("telemetry: pings once a second, reports listeners and elapsed / bytes", async () => {
  const h = makeHarness();
  await h.ctl.start(START);
  h.sockets[0].open();
  h.workers[0].chunk([1, 2, 3, 4]);
  h.timers.advance(2000);
  assert.equal(h.sockets[0].sent.filter((d) => typeof d === "string" && d.includes("ping")).length, 2);
  h.sockets[0].receive({ type: "pong", listeners: 12 });
  assert.deepEqual(h.listeners, [12]);
  assert.deepEqual(h.stats.at(-1), { elapsedMs: 2000, bytesSent: 4 });
  h.ctl.dispose();
  h.timers.advance(5000);
  assert.equal(h.stats.length, 2, "timers cleared on dispose");
});

test("a window superseded by another studio window stands down instead of fighting over the stream", async () => {
  const h = makeHarness();
  await h.ctl.start(START);
  h.sockets[0].open();
  h.sockets[0].readyState = 3;
  h.sockets[0].onclose({ code: B.SUPERSEDED_CLOSE_CODE });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.ctl.getState().status, "idle");
  assert.equal(h.timers.timeoutDelays().length, 0, "no reconnect scheduled");
  assert.ok(h.log.includes("copy.stop"), "this window's SSD stream copy is finalized");
  assert.ok(!h.log.includes("fetch stop"), "the server stream keeps running for the other window");
  assert.ok(h.messages.some(([t]) => /Another studio window/.test(t)));
  h.timers.advance(60000);
  assert.equal(h.sockets.length, 1);
});
