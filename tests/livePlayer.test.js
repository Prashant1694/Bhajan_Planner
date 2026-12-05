// The listener's live player (public/js/live-stream-player.js), run in a VM with a fake audio element,
// event stream, fetch and clock: audit P3.4 (it stopped at every 15-minute cut, retried a 401 for ever and
// never noticed a stalled stream).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "public", "js", "live-stream-player.js"), "utf8");
// The page's translator (window.BPI18n), in English: the words of locales/en.json.
const EN = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "locales", "en.json"), "utf8"));
function englishT(key, params = {}) {
  const plural = params.count !== undefined && EN[`${key}.${params.count === 1 ? "one" : "other"}`];
  const text = plural || EN[key] || key;
  return text.replace(/\{(\w+)\}/g, (m, name) => (params[name] !== undefined ? String(params[name]) : m));
}

function makeTimers() {
  let now = 1_000_000;
  let id = 0;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const t = ++id;
      pending.set(t, { fn, at: now + (ms || 0), interval: 0 });
      return t;
    },
    clearTimeout(t) {
      pending.delete(t);
    },
    setInterval(fn, ms) {
      const t = ++id;
      pending.set(t, { fn, at: now + ms, interval: ms });
      return t;
    },
    clearInterval(t) {
      pending.delete(t);
    },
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
    }
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function loadPlayer({ status }) {
  const timers = makeTimers();
  const audios = [];
  class FakeAudio {
    constructor() {
      this.listeners = {};
      this.paused = true;
      this.ended = false;
      this.error = null;
      this.currentTime = 0;
      this.srcs = [];
      this._src = "";
      audios.push(this);
    }
    addEventListener(name, fn) {
      (this.listeners[name] = this.listeners[name] || []).push(fn);
    }
    emit(name) {
      for (const fn of this.listeners[name] || []) fn();
    }
    play() {
      this.paused = false;
      this.ended = false;
      return Promise.resolve();
    }
    pause() {
      if (this.paused) return;
      this.paused = true;
      this.emit("pause");
    }
    load() {}
    removeAttribute(name) {
      if (name === "src") this._src = "";
    }
    set src(value) {
      this._src = value;
      this.srcs.push(value);
    }
    get src() {
      return this._src;
    }
  }
  const sources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.handlers = {};
      sources.push(this);
    }
    addEventListener(name, fn) {
      this.handlers[name] = fn;
    }
    close() {
      this.closed = true;
    }
    status(obj) {
      this.handlers.status({ data: JSON.stringify(obj) });
    }
  }
  const fetchCalls = [];
  const fetchImpl = async (url) => {
    fetchCalls.push(url);
    return { ok: true, json: async () => status() };
  };
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        style: {},
        classList: { add() {}, remove() {}, toggle() {} },
        setAttribute() {},
        getAttribute() {
          return null;
        },
        appendChild() {},
        textContent: "",
        innerHTML: "",
        value: "80"
      });
    }
    return elements.get(id);
  };
  const window = {
    location: { search: "", href: "" },
    crypto: { getRandomValues: (bytes) => bytes.fill(7) },
    addEventListener() {},
    MediaMetadata: function MediaMetadata() {},
    BPI18n: { t: englishT, number: String }
  };
  const document = {
    readyState: "complete",
    visibilityState: "visible",
    getElementById: element,
    createElement: () => element(`new-${elements.size}`),
    body: { appendChild() {} },
    addEventListener() {}
  };
  const context = {
    window,
    document,
    Audio: FakeAudio,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
    navigator: {},
    URLSearchParams,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    Date: { now: () => timers.now() },
    Math,
    Uint8Array,
    Array,
    Promise,
    JSON,
    Number,
    String,
    Boolean,
    Object
  };
  vm.runInNewContext(SOURCE, context);
  await flush();
  return { player: window.LiveStreamPlayer, audios, sources, fetchCalls, timers, elements };
}

const LIVE = { isLive: true, canListen: true, title: "Satsang", bitrateKbps: 192, accessMode: "public", listenerCount: 3 };

async function playing(h) {
  h.player.play();
  await flush();
  const audio = h.audios[0];
  audio.emit("playing");
  return audio;
}

test("P3.4: the end of an answer (the 14-minute cut) reconnects at once, with the same listener id", async () => {
  const h = await loadPlayer({ status: () => LIVE });
  const audio = await playing(h);
  assert.equal(audio.srcs.length, 1);
  const lid = new URL(audio.srcs[0], "https://x.test").searchParams.get("lid");
  assert.match(lid, /^p[0-9a-f]{24}$/);
  audio.ended = true;
  audio.paused = true;
  audio.emit("pause"); // the end of the media pauses it: not a stop
  audio.emit("ended");
  assert.equal(audio.srcs.length, 2, "a new answer at once (no waiting)");
  assert.equal(new URL(audio.srcs[1], "https://x.test").searchParams.get("lid"), lid, "the same listener id");
  assert.equal(h.player.getState().isPlaying, true);
});

test("P3.4: an error checks the status, then retries after 2 to 30 s (with jitter)", async () => {
  const h = await loadPlayer({ status: () => LIVE });
  const audio = await playing(h);
  const statusCalls = () => h.fetchCalls.filter((u) => u.includes("/api/live-stream/status")).length;
  const before = statusCalls();
  audio.emit("error");
  await flush();
  assert.equal(statusCalls(), before + 1, "the status first");
  h.timers.advance(999);
  assert.equal(audio.srcs.length, 1, "not before a second");
  h.timers.advance(1001);
  assert.equal(audio.srcs.length, 2, "within 2 s");
  // Each further error waits longer, never more than 30 s.
  const waits = [];
  for (let i = 0; i < 6; i++) {
    const n = audio.srcs.length;
    audio.emit("error");
    await flush();
    let waited = 0;
    while (audio.srcs.length === n && waited <= 31000) {
      h.timers.advance(250);
      waited += 250;
    }
    assert.equal(audio.srcs.length, n + 1, "one retry per error");
    waits.push(waited);
  }
  assert.ok(waits.every((w) => w <= 30000), `never more than 30 s: ${waits}`);
  assert.ok(waits.at(-1) >= 15000, `later retries wait longer: ${waits}`);
});

test("P3.4: a stream for signed-in singers: no endless retries, the bar asks to sign in", async () => {
  let current = LIVE;
  const h = await loadPlayer({ status: () => current });
  const audio = await playing(h);
  current = { ...LIVE, accessMode: "singers_only", canListen: false };
  audio.emit("error"); // the 401
  await flush();
  assert.equal(h.player.getState().isPlaying, false);
  h.timers.advance(120000);
  assert.equal(audio.srcs.length, 1, "no retries");
  assert.match(h.elements.get("liveBarSub").textContent, /Sign in to listen to this stream/);
});

test("P3.4: no progress for 15 s: the source is loaded again", async () => {
  const h = await loadPlayer({ status: () => LIVE });
  const audio = await playing(h);
  for (let i = 0; i < 30; i++) {
    audio.currentTime += 1;
    audio.emit("timeupdate");
    h.timers.advance(1000);
  }
  assert.equal(audio.srcs.length, 1, "progress keeps it");
  h.timers.advance(21000);
  assert.equal(audio.srcs.length, 2, "a stall replaces it");
});

test("P3.4: the stream goes offline (the app restarting) and back within 3 minutes: it plays on by itself", async () => {
  const h = await loadPlayer({ status: () => LIVE });
  const audio = await playing(h);
  const events = h.sources.at(-1);
  events.status({ ...LIVE, isLive: false });
  assert.equal(audio.paused, true, "the audio stops");
  h.timers.advance(60000);
  const sse = h.sources.at(-1);
  sse.status(LIVE);
  assert.equal(audio.srcs.length, 2, "and starts again by itself");
  assert.equal(h.player.getState().isPlaying, true);

  // Gone for longer than 3 minutes: the listener presses Play again.
  h.sources.at(-1).status({ ...LIVE, isLive: false });
  h.timers.advance(4 * 60000);
  h.sources.at(-1).status({ ...LIVE, isLive: false });
  h.sources.at(-1).status(LIVE);
  assert.equal(audio.srcs.length, 2, "not after 3 minutes");
  assert.equal(h.player.getState().isPlaying, false);
});

test("P3.4: a pause from the phone's controls or unplugged earphones is a stop", async () => {
  const h = await loadPlayer({ status: () => LIVE });
  const audio = await playing(h);
  audio.paused = true;
  audio.emit("pause");
  assert.equal(h.player.getState().isPlaying, false);
  h.timers.advance(60000);
  assert.equal(audio.srcs.length, 1, "it stays stopped");
});
