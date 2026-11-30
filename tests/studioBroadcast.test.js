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

function makeHarness({ startOk = true, withWorker = true, respond = null } = {}) {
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
    const body = JSON.parse(opts.body);
    fetchCalls.push({ url, body });
    log.push(`fetch ${url.split("/").pop()}`);
    if (respond) {
      const r = await respond(url, body);
      if (r) return { ok: r.status < 400, status: r.status, json: async () => r.body };
    }
    const ok = url.endsWith("/start") ? startOk : true;
    return { ok, status: ok ? 200 : 500, json: async () => (ok ? { success: true, ingestToken: "tok-1" } : { success: false, error: "server says no" }) };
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
  assert.ok(!h.messages.some(([t]) => /Reconnected/.test(t)), "said only once the relay answers");
  h.sockets[2].receive({ type: "pong", listeners: 2 });
  assert.equal(h.ctl.getState().status, "live");
  assert.equal(h.ctl.getState().reconnectAttempts, 0, "backoff resets after a successful reconnect");
  assert.ok(h.messages.some(([t]) => /Reconnected/.test(t)));
  // At most 3 s apart: the relay keeps the stream for 120 s and every second waiting is silence (P3.3).
  assert.equal(B.reconnectDelayMs(10, () => 0), 3000, "capped at 3 s");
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

// ---------------------------------------------------------------------------------------------
// Audit P3.3: a short outage or a redeploy does not end the broadcast
// ---------------------------------------------------------------------------------------------

const tick = () => new Promise((r) => setImmediate(r));

test("P3.3: a connection that answers nothing for 5 s is replaced at once", async () => {
  const h = makeHarness();
  await h.ctl.start(START);
  h.sockets[0].open();
  h.timers.advance(3000);
  h.sockets[0].receive({ type: "pong", listeners: 4 });
  h.timers.advance(5000);
  assert.equal(h.sockets.length, 1, "answers keep it");
  h.timers.advance(1500);
  assert.deepEqual(h.sockets[0].closedWith, [4000, "No answer from the relay"]);
  assert.equal(h.ctl.getState().status, "reconnecting");
  h.timers.advance(1000);
  assert.equal(h.sockets.length, 2, "a new socket a second later");
});

test("P3.3: after a restart of the app (4401) the studio resumes the same stream with a new token", async () => {
  const h = makeHarness({
    respond: (url, body) => (body.resume_token ? { status: 200, body: { success: true, ingestToken: "tok-2", resumed: true } } : null)
  });
  await h.ctl.start(START);
  h.sockets[0].open();
  h.sockets[0].drop();
  h.timers.advance(1000);
  h.sockets[1].readyState = 3;
  h.sockets[1].onclose({ code: B.UNKNOWN_STREAM_CLOSE_CODE });
  await tick();
  const resume = h.fetchCalls.at(-1);
  assert.ok(resume.url.endsWith("/start"));
  assert.deepEqual(resume.body, { resume_token: "tok-1" }, "only the old token: no new stream, no notification");
  assert.equal(h.sockets.length, 3);
  assert.ok(h.sockets[2].url.includes("tok-2"), "the new token");
  h.sockets[2].open();
  assert.equal(h.ctl.getState().status, "live");
  assert.ok(!h.log.includes("fetch stop"));
});

test("P3.3: a stream the relay says has ended stops the studio with a message, and nothing is stopped on the server", async () => {
  const h = makeHarness({
    respond: (url, body) => (body.resume_token ? { status: 410, body: { success: false, error: "This broadcast has ended.", code: "stream_ended" } } : null)
  });
  await h.ctl.start(START);
  h.sockets[0].open();
  h.sockets[0].readyState = 3;
  h.sockets[0].onclose({ code: B.UNKNOWN_STREAM_CLOSE_CODE });
  await tick();
  assert.equal(h.ctl.getState().status, "idle");
  assert.ok(h.messages.some(([t, err]) => /This broadcast has ended\. Press Go Live to start again\./.test(t) && err));
  assert.ok(h.log.includes("copy.stop"), "the SSD stream copy is finalized");
  assert.ok(!h.log.includes("fetch stop"), "its stop would end whatever stream is live now");
  h.timers.advance(60000);
  assert.equal(h.sockets.length, 1, "no more reconnects");
});

test("P3.3: the studio gives up after the relay's grace period, and a first connection after a minute", async () => {
  const lost = makeHarness();
  await lost.ctl.start(START);
  lost.sockets[0].open();
  lost.sockets[0].receive({ type: "pong", listeners: 1 }); // a working connection: the relay answered
  lost.sockets[0].drop();
  for (let i = 0; i < 200 && lost.ctl.getState().status !== "idle"; i++) {
    lost.timers.advance(1000);
    const last = lost.sockets.at(-1);
    if (last.readyState === 0) last.drop();
  }
  assert.equal(lost.ctl.getState().status, "idle");
  assert.ok(lost.timers.now() >= 1000 + 120000, "not before 2 minutes");
  assert.ok(lost.timers.now() <= 1000 + 125000, "and not much later");
  assert.ok(lost.messages.some(([t]) => /within 2 minutes/.test(t)));
  assert.ok(!lost.log.includes("fetch stop"));

  // A socket that never opens (it hangs in "connecting"): replaced every 10 s, given up after a minute.
  const never = makeHarness();
  await never.ctl.start(START);
  for (let i = 0; i < 90 && never.ctl.getState().status !== "idle"; i++) never.timers.advance(1000);
  assert.equal(never.ctl.getState().status, "idle");
  assert.ok(never.timers.now() >= 1000 + 60000 && never.timers.now() <= 1000 + 65000);
  assert.ok(never.sockets.length >= 5, "it kept trying");
  assert.ok(never.messages.some(([t]) => /within a minute/.test(t)));
});

test("P3.3: Stop pressed while the server is still starting the stream: that stream is stopped and nothing runs", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const h = makeHarness({
    respond: async (url) => {
      if (url.endsWith("/start")) {
        await gate;
        return { status: 200, body: { success: true, ingestToken: "tok-late" } };
      }
      return null;
    }
  });
  const starting = h.ctl.start(START);
  await tick();
  assert.equal(h.ctl.getState().status, "starting");
  const stopping = h.ctl.stop();
  release();
  await Promise.all([starting, stopping]);
  await tick();
  assert.equal(h.ctl.getState().status, "idle");
  assert.equal(h.sockets.length, 0, "no socket");
  assert.equal(h.workers.length, 0, "no encoder");
  assert.equal(h.fetchCalls.filter((c) => c.url.endsWith("/stop")).length, 2, "the late stream is stopped too");
  h.timers.advance(120000);
  assert.equal(h.sockets.length, 0);
});

test("P3.3: a relay that keeps refusing the token while resuming fails still ends in time (no endless loop)", async () => {
  const h = makeHarness({
    respond: (url, body) => (body.resume_token ? { status: 503, body: { success: false, error: "Busy" } } : null)
  });
  await h.ctl.start(START);
  h.sockets[0].open();
  h.sockets[0].receive({ type: "pong", listeners: 1 });
  for (let i = 0; i < 400 && h.ctl.getState().status !== "idle"; i++) {
    const last = h.sockets.at(-1);
    if (last.readyState !== 3) {
      // Every socket opens and is closed at once with 4401; the resume request answers 503.
      last.readyState = 1;
      if (last.onopen) last.onopen();
      last.readyState = 3;
      if (last.onclose) last.onclose({ code: B.UNKNOWN_STREAM_CLOSE_CODE });
      await tick();
    }
    h.timers.advance(1000);
  }
  assert.equal(h.ctl.getState().status, "idle");
  assert.ok(h.timers.now() <= 1000 + 125000, "given up after about 2 minutes");
  assert.ok(h.fetchCalls.filter((c) => c.body.resume_token).length >= 10, "it asked to resume all along");
});

test("P3.3: a resume request that never answers still ends the broadcast after the grace period", async () => {
  const h = makeHarness({
    respond: (url, body) => (body.resume_token ? new Promise(() => {}) : null)
  });
  await h.ctl.start(START);
  h.sockets[0].open();
  h.sockets[0].receive({ type: "pong", listeners: 1 });
  h.sockets[0].readyState = 3;
  h.sockets[0].onclose({ code: B.UNKNOWN_STREAM_CLOSE_CODE });
  await tick();
  assert.equal(h.ctl.getState().status, "reconnecting");
  h.timers.advance(119000);
  assert.equal(h.ctl.getState().status, "reconnecting", "still waiting within the 2 minutes");
  h.timers.advance(2000);
  assert.equal(h.ctl.getState().status, "idle");
  assert.ok(h.messages.some(([t]) => /within 2 minutes/.test(t)));
});
