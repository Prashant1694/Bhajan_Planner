// Release plan S7d: listening. A bhajan's page lists the group's own recordings of it, newest first, each playing just
// this bhajan in the session player (from its start to its end); the player's "Repeat this bhajan" plays it again from
// its start, the bhajan it is at by the markers when none was chosen.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

async function bhajan(title) {
  const MasterBhajan = require("../models/MasterBhajan");
  const row = await MasterBhajan.create({ title, deity: "Krishna", shruti: "5", is_active: true });
  require("../services/catalogCache").invalidateMasterCache();
  return row;
}

async function recording(date, { published = true, duration = 3600, marks = [] } = {}) {
  const SessionAudio = require("../models/SessionAudio");
  const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
  const audio = await SessionAudio.create({ session_date: date, title: `Session ${date}`, audio_url: `/media/${date}.mp3`, duration_seconds: duration, is_published: published });
  for (const [i, m] of marks.entries()) {
    await SessionAudioTimestamp.create({ session_audio_id: audio.id, order_index: i, singer_name: m.singer || "Someone", deity: "Krishna", ...m });
  }
  return audio;
}

async function entry(date, title, masterId) {
  const BhajanSubmission = require("../models/BhajanSubmission");
  return BhajanSubmission.create({ session_date: date, singer_name: "S7d Singer", gender: "Male", deity: "Krishna", title, master_id: masterId, scale: "5", speed: "Medium" });
}

test("S7d: a bhajan's recordings: linked or by title, published only, newest first, one per session, each with its end", async () => {
  const { recordingsOf } = require("../services/bhajanRecordings");
  const b = await bhajan("S7d Govinda Gopala");
  const linked = await entry("2025-03-06", "S7d Govinda (as typed)", b.id);
  await recording("2025-03-06", { marks: [{ bhajan_title: "S7d Govinda (as typed)", submission_id: linked.id, start_seconds: 120, singer_name: "Asha" }, { bhajan_title: "Next one", start_seconds: 400 }] });
  await recording("2025-06-12", { marks: [{ bhajan_title: "s7d govinda gopala ", start_seconds: 700, end_seconds: 900, singer_name: "Ravi" }, { bhajan_title: "Next one", start_seconds: 950 }] });
  await recording("2025-09-04", { published: false, marks: [{ bhajan_title: "S7d Govinda Gopala", start_seconds: 10 }] });
  await recording("2025-10-02", {
    duration: 2000,
    marks: [
      { bhajan_title: "Opening", start_seconds: 0 },
      { bhajan_title: "S7d Govinda Gopala", start_seconds: 1500 },
      { bhajan_title: "S7d Govinda Gopala", start_seconds: 1800 }
    ]
  });

  const found = await recordingsOf(b);
  assert.deepEqual(
    found.map((r) => [r.date, r.start, r.end, r.singer]),
    [
      ["2025-10-02", 1500, 1800, "Someone"],
      ["2025-06-12", 700, 900, "Ravi"],
      ["2025-03-06", 120, 400, "Asha"]
    ],
    "newest first; the unpublished one is left out; sung twice in a session, the first time"
  );
  assert.equal(found[2].url, "/media/2025-03-06.mp3");
  assert.deepEqual(await recordingsOf(await bhajan("S7d Never Recorded")), []);
});

test("S7d: the bhajan's page lists them with what the player needs; a bhajan with none has no list", async () => {
  const b = await bhajan("S7d Page Bhajan");
  await recording("2025-11-06", { marks: [{ bhajan_title: "S7d Page Bhajan", start_seconds: 65, singer_name: "Meera" }, { bhajan_title: "After", start_seconds: 300 }] });
  const page = await request(app).get(`/bhajan/${b.id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-testid="bhajan-ours"/);
  const button = (page.text.match(/<button[^>]*data-action="bhajan-ours-play"[^>]*>/) || [])[0] || "";
  assert.match(button, /data-start="65"/);
  assert.match(button, /data-end="300"/);
  assert.match(button, /data-url="\/media\/2025-11-06\.mp3"/);
  assert.match(button, /data-date="2025-11-06"/);
  assert.match(page.text, /Meera · 1:05/);
  assert.match(page.text, /\/js\/session-audio-player\.js\?v=/, "the player comes with the page outside the app's frame");

  const none = await request(app).get(`/bhajan/${(await bhajan("S7d Quiet Bhajan")).id}`);
  assert.doesNotMatch(none.text, /data-testid="bhajan-ours"/);
});

// The session player in a small fake browser: its audio element and the time updates it listens to.
function fakePlayer() {
  const el = () => ({
    style: { removeProperty() {}, setProperty() {} },
    attrs: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return this.attrs[k] == null ? null : this.attrs[k];
    },
    removeAttribute(k) {
      delete this.attrs[k];
    },
    addEventListener() {},
    appendChild: (c) => c,
    querySelector: () => null,
    querySelectorAll: () => [],
    offsetWidth: 1,
    focus() {}
  });
  const document = { body: el(), documentElement: el(), createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  let audio = null;
  function Audio() {
    audio = {
      listeners: {},
      currentTime: 0,
      duration: 1000,
      paused: true,
      readyState: 1,
      addEventListener(t, f) {
        (this.listeners[t] = this.listeners[t] || []).push(f);
      },
      removeEventListener() {},
      play() {
        this.paused = false;
        return Promise.resolve();
      },
      pause() {
        this.paused = true;
      },
      load() {},
      removeAttribute() {},
      at(sec) {
        this.currentTime = sec;
        (this.listeners.timeupdate || []).forEach((f) => f());
      }
    };
    return audio;
  }
  const window = { document, navigator: {}, location: { origin: "http://x", href: "http://x/" }, CustomEvent: function () {}, dispatchEvent() {}, Audio };
  window.window = window;
  const fetch = () => Promise.resolve({ ok: false, json: () => ({}) });
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "public", "js", "session-audio-player.js"), "utf8"),
    vm.createContext({ window, document, navigator: {}, Audio, CustomEvent: window.CustomEvent, setTimeout, clearTimeout, console, URL, Promise, fetch })
  );
  return { player: window.SessionAudioPlayer, audio: () => audio, window };
}

test("S7d: the player plays just this bhajan, and repeats it when asked", () => {
  const { player, audio, window } = fakePlayer();
  // A play button with data-end, as the bhajan's page makes it.
  const button = { getAttribute: (k) => ({ "data-start": "120", "data-end": "400", "data-url": "/a.mp3", "data-date": "2026-01-01", "data-title": "T" })[k] || null };
  window.playSessionAudioBtn(button);
  const a = audio();
  assert.equal(a.currentTime, 120);
  a.at(250);
  assert.equal(a.paused, false, "still playing in the middle");
  a.at(399.8);
  assert.equal(a.paused, true, "stops at the bhajan's end");

  window.playSessionAudioBtn(button);
  assert.equal(player.toggleRepeat(), true);
  a.at(399.8);
  assert.equal(a.currentTime, 120, "again from its start");
  assert.equal(a.paused, false);
  player.close();
  assert.equal(player.toggleRepeat(), true, "closing the player turned repeat off");
});

test("S7d: Repeat with no bhajan chosen repeats the one the recording is at, by the markers", () => {
  const { player, audio } = fakePlayer();
  player.registerSession({
    audio_url: "/b.mp3",
    session_date: "2026-01-08",
    timestamps: [
      { start_seconds: 0, bhajan_title: "One", singer_name: "A" },
      { start_seconds: 300, bhajan_title: "Two", singer_name: "B" },
      { start_seconds: 600, bhajan_title: "Three", singer_name: "C" }
    ]
  });
  player.playAt(310, "", "", "/b.mp3");
  const a = audio();
  player.toggleRepeat();
  a.at(599.9);
  assert.equal(a.currentTime, 300, "the second bhajan again");
  a.at(650);
  a.at(999.8);
  assert.equal(a.currentTime, 600, "moved to the last one: it repeats that one, to the recording's end");
  player.toggleRepeat();
  a.at(999.8);
  assert.equal(a.currentTime, 999.8, "repeat off: it plays on");
});
