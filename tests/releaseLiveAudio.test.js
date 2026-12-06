// Release plan S4: live audio and the studio before release (listeners reconnecting, the studio following the
// server, confirmations, one "live now" push after the audio flows, one "recording is out" push, the session
// player's markers and lock screen, 128 kbps, a start burst sized in seconds, alarms, the markers of each take).
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { Op } = require("sequelize");
const { setupTestDb } = require("./setup");
const { studioSource } = require("./helpers/studioSources");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const liveStreamService = require("../services/liveStreamService");
const Notification = require("../models/Notification");
const SessionPermission = require("../models/SessionPermission");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test.after(async () => {
  await liveStreamService.stopStream().catch(() => {});
  liveStreamService.shutdownLiveStream();
});

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}

async function signedInAdmin() {
  const agent = request.agent(app).set("X-Forwarded-For", "10.44.0.1");
  const page = await agent.get("/admin-login");
  const res = await agent
    .post("/admin-login")
    .type("form")
    .send({ username: process.env.SUPER_ADMIN_USER, password: process.env.SUPER_ADMIN_PASS, _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: csrfOf(dash.text) };
}

// MPEG-1 Layer III frames at 128 kbps, 44.1 kHz (417 bytes each): `seconds` of them.
function mp3Frames(seconds, kbps = 128) {
  const frameBytes = Math.floor((144 * kbps * 1000) / 44100);
  const count = Math.ceil((seconds * kbps * 1000) / 8 / frameBytes);
  const frame = Buffer.alloc(frameBytes, 0x11);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x64;
  return Buffer.concat(Array.from({ length: count }, () => frame));
}

// A stand-in for a listener's answer: what was written to it.
function fakeListener() {
  const req = { on() {} };
  const res = {
    written: 0,
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    write(buf) {
      this.written += buf.length;
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    on() {},
    destroy() {
      this.destroyed = true;
    }
  };
  return { req, res };
}

const waitFor = async (check, ms = 3000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
};

test("S4.7: a stream starts at 128 kbps, and a new listener's start burst is about 4 seconds of it, not 64 KB", async () => {
  await liveStreamService.startStream({ title: "S4 burst", sessionDate: "2027-03-04" });
  assert.equal(liveStreamService.getPublicState().bitrateKbps, 128);
  liveStreamService.broadcastAudioChunk(mp3Frames(10));
  const { req, res } = fakeListener();
  liveStreamService.addAudioListener(req, res, { address: "10.44.1.1" });
  const fourSeconds = (128 * 1000 * 4) / 8;
  assert.ok(res.written > 0 && res.written <= fourSeconds, `burst ${res.written} bytes, at most ${fourSeconds}`);
  assert.ok(res.written > fourSeconds - 1000, "close to four seconds");
  await liveStreamService.stopStream();
});

test("S4.1: no old audio is sent to a listener who joins during a dropout", async (t) => {
  await liveStreamService.startStream({ title: "S4 stale", sessionDate: "2027-03-04" });
  liveStreamService.broadcastAudioChunk(mp3Frames(5));
  const realNow = Date.now;
  t.after(() => {
    Date.now = realNow;
  });
  Date.now = () => realNow() + 10_000; // ten seconds with nothing from the hall
  const { req, res } = fakeListener();
  liveStreamService.addAudioListener(req, res, { address: "10.44.1.2" });
  assert.equal(res.written, 0, "the stale burst is not replayed");
  Date.now = realNow;
  await liveStreamService.stopStream();
});

test("S4.3: the live push waits for the audio to flow and goes once per session date", async () => {
  const { agent, csrf } = await signedInAdmin();
  const date = "2027-03-11";
  const key = `live_stream:${date}`;
  const start = () =>
    agent
      .post("/api/admin/live-stream/start")
      .set("X-CSRF-Token", csrf)
      .send({ title: "S4 push", session_date: date, notify_devotees: true });

  const first = await start();
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.stream.bitrateKbps, 128, "the default bitrate");
  assert.deepEqual(first.body.pushSummary, { waitingForAudio: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await Notification.count({ where: { event_key: key } }), 0, "no push before any audio");

  liveStreamService.broadcastAudioChunk(mp3Frames(1)); // one second: not yet
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await Notification.count({ where: { event_key: key } }), 0, "no push after one second of audio");
  liveStreamService.broadcastAudioChunk(mp3Frames(1.5));
  assert.ok(await waitFor(async () => (await Notification.count({ where: { event_key: key } })) === 1), "pushed once the audio flows");

  // Started again the same evening (a dropped connection, a mistaken End): not announced again.
  await agent.post("/api/admin/live-stream/stop").set("X-CSRF-Token", csrf).send({});
  const again = await start();
  assert.equal(again.status, 200, again.text);
  liveStreamService.broadcastAudioChunk(mp3Frames(3));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await Notification.count({ where: { event_key: key } }), 1);

  // A stream ended before any audio announces nothing later.
  await agent.post("/api/admin/live-stream/stop").set("X-CSRF-Token", csrf).send({});
  const other = "2027-03-18";
  const quiet = await agent
    .post("/api/admin/live-stream/start")
    .set("X-CSRF-Token", csrf)
    .send({ title: "S4 quiet", session_date: other, notify_devotees: true });
  assert.equal(quiet.status, 200);
  await agent.post("/api/admin/live-stream/stop").set("X-CSRF-Token", csrf).send({});
  await liveStreamService.startStream({ title: "S4 next", sessionDate: "2027-03-25" });
  liveStreamService.broadcastAudioChunk(mp3Frames(3));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await Notification.count({ where: { event_key: `live_stream:${other}` } }), 0);
  await liveStreamService.stopStream();
});

test("S4.4: saving a published recording again does not tell everyone again", async () => {
  const { agent, csrf } = await signedInAdmin();
  const date = "2027-04-01";
  const save = (title) =>
    agent
      .post(`/admin/api/sessions/${date}/audio`)
      .set("X-CSRF-Token", csrf)
      .send({ audio_url: "/audio/s4-recording.mp3", title, duration_seconds: 600, is_published: true });
  assert.equal((await save("First title")).status, 200);
  assert.equal((await save("A corrected title")).status, 200);
  assert.equal((await save("A corrected title")).status, 200);
  assert.equal(await Notification.count({ where: { event_key: `session_audio:${date}` } }), 1);
  // The studio's Publish uses the same key, so a recording published there and saved here is one notice.
  assert.match(read("services/r2UploadService.js"), /eventKey: `session_audio:\$\{cleanDate\}`/);
});

test("S4.9: the stream's title comes from the session, and the listener's player is not written as activity", async () => {
  const { agent } = await signedInAdmin();
  await SessionPermission.upsert({ date: "2027-04-04", type: "festival", description: "Easter Sunday bhajans" });
  const festival = await agent.get("/admin/live-stream?date=2027-04-04");
  assert.equal(festival.status, 200);
  const titleOf = (html) => (html.match(/id="lsStreamTitle" value="([^"]*)"/) || [])[1];
  assert.equal(titleOf(festival.text), "Easter Sunday bhajans");
  const plain = await agent.get("/admin/live-stream?date=2027-04-08");
  assert.equal(titleOf(plain.text), "Thursday Bhajan Satsang");
  const sunday = await agent.get("/admin/live-stream?date=2027-04-11");
  assert.equal(titleOf(sunday.text), "Sunday Bhajan Satsang");

  const ActivityLog = require("../models/ActivityLog");
  const { flushActivityBuffer } = require("../middleware/activityTracker");
  for (let i = 0; i < 3; i += 1) await request(app).get("/api/live-stream/status");
  await flushActivityBuffer();
  assert.equal(await ActivityLog.count({ where: { page_url: { [Op.like]: "/api/live-stream/%" } } }), 0);
});

test("S4.1: the listener's player reopens its event stream after a restart and says when the hall is reconnecting", () => {
  const src = read("public/js/live-stream-player.js");
  assert.match(src, /sseRetryTimer/);
  assert.match(src, /readyState !== 2\) return; \/\/ 2: EventSource\.CLOSED/, "a closed stream (the server restarted) is reopened");
  assert.match(src, /js\.live\.waitingHall/);
  assert.match(src, /icon-512x512\.png/, "the lock screen's large artwork");
  for (const lang of ["en", "hi", "gu"]) {
    const phrases = JSON.parse(read(`locales/${lang}.json`));
    assert.ok(phrases["js.live.waitingHall"], `${lang}: js.live.waitingHall`);
  }
  // A playing recording keeps the app from reloading for an update.
  assert.match(read("public/js/app-shell-router.js"), /SessionAudioPlayer[\s\S]{0,120}getState\(\)\.playing/);
});

test("S4.2 and S4.8: the studio follows the server, asks before replacing or ending a stream, and raises the alarms", () => {
  const src = studioSource();
  assert.match(src, /ON AIR from another window or device/);
  assert.match(src, /ON AIR · MUTED/);
  assert.match(src, /DEAD_AIR_MS/);
  assert.match(src, /is-alarm/);
  assert.match(src, /function okToReplaceElsewhere/);
  assert.match(src, /function nextInLineup/);
  assert.match(src, /lsNextBhajanBtn/);
  const view = read("views/admin-live-stream.ejs");
  assert.match(view, /id="lsNextBhajanBtn"/);
  assert.match(view, /<option value="128"[^>]*selected/);
  assert.match(read("public/js/live-stream-broadcast.js"), /128/);
});

test("S4.6: each recording take starts its own markers, and Publish says when they are an earlier take's", () => {
  const src = read("public/js/live-stream-studio.js");
  const start = src.indexOf("function startMarkersForNewTake");
  assert.ok(start > 0);
  // The markers so far are put aside (not lost) and the list starts empty.
  const body = src.slice(start, src.indexOf("\n  }", start));
  assert.match(body, /__takes/);
  assert.match(body, /capturedTimestamps = \[\]/);
  // Called once the recorder has started, on both paths (the bridge's and the browser's).
  const from = src.indexOf("async function startRecordingWorkflow");
  const workflow = src.slice(from, src.indexOf("bridgeAutoStopSeen = false;", from));
  assert.match(workflow, /startMarkersForNewTake\(/);
  assert.ok(workflow.lastIndexOf("startMarkersForNewTake(") > workflow.lastIndexOf("startRecording("));
  assert.match(src, /getLiveMarkerInfo: \(date\) => liveMarkerInfo\(date\)/);
  assert.match(read("public/js/live-stream-publish.js"), /an earlier take/);
});

test("S4.6: an earlier take's markers are offered only when the last take has none", () => {
  // The studio's liveMarkerInfo, run against a stand-in for localStorage.
  const src = read("public/js/live-stream-studio.js");
  const pick = (name) => {
    const at = src.indexOf(`function ${name}(`);
    return src.slice(at, src.indexOf("\n  }\n", at) + 4);
  };
  const store = new Map();
  const window = { localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) } };
  const liveMarkerInfo = new Function("window", `${pick("readEarlierTakes")}\n${pick("liveMarkerInfo")}\nreturn liveMarkerInfo;`)(window);
  const date = "2027-05-06";
  assert.deepEqual(liveMarkerInfo(date), { markers: [], fromEarlierTake: false });
  store.set(`bp_studio_timestamps_${date}__takes`, JSON.stringify([{ beforeTake: "t2", markers: [{ start_seconds: 30 }] }]));
  assert.deepEqual(liveMarkerInfo(date), { markers: [{ start_seconds: 30 }], fromEarlierTake: true });
  store.set(`bp_studio_timestamps_${date}`, JSON.stringify([{ start_seconds: 5 }, { start_seconds: 400 }]));
  assert.deepEqual(liveMarkerInfo(date), { markers: [{ start_seconds: 5 }, { start_seconds: 400 }], fromEarlierTake: false });
});

test("S4.5: the session player shows the markers of the recording it plays and has its own lock-screen controls", () => {
  const src = read("public/js/session-audio-player.js");
  // Another session's recording: its markers are fetched by its date, and only used when they are that recording's.
  assert.match(src, /\/api\/sessions\/" \+ encodeURIComponent\(date\) \+ "\/audio"/);
  assert.match(src, /resolveUrl\(audio\.audio_url\) !== resolvedUrl/);
  assert.match(src, /btn\.closest\("\[data-date\]"\)/);
  // The lock screen: title per bhajan, previous / next bhajan, seeking, the large artwork; released on close.
  assert.match(src, /new window\.MediaMetadata/);
  for (const action of ["previoustrack", "nexttrack", "seekto", "seekbackward", "seekforward"]) assert.ok(src.includes(`"${action}"`), action);
  assert.match(src, /icon-512x512\.png/);
  assert.match(src, /function releaseMediaSession/);
  // The speed button says what it is.
  assert.match(src, /aria-label", tr\("js\.audio\.speed"\) \+ ": "/);
  // The play buttons carry their session's date.
  assert.match(read("views/singer-hub.ejs"), /data-action="hub-play" data-date=/);
  assert.match(read("views/plan-view.ejs"), /data-action="plan-play" data-date=/);
  // The live player clears the recordings' buttons when it takes the lock screen.
  assert.match(read("public/js/live-stream-player.js"), /"previoustrack", "nexttrack"\]\.forEach/);
});

test("S4.5: previous goes to the start of the bhajan playing, or the one before it within 3 seconds of its start", () => {
  const src = read("public/js/session-audio-player.js");
  const prev = src.slice(src.indexOf("previousBhajan: function"), src.indexOf("nextBhajan: function"));
  assert.match(prev, /cur - currentTimestamps\[idx\]\.start_seconds > 3 \? idx : Math\.max\(0, idx - 1\)/);
});

test("S4.10: the DAW's leftovers are gone", () => {
  assert.ok(!read("public/js/live-stream-wav-utils.js").includes("createSincResampler"));
  assert.ok(!read("public/js/live-stream-encoder-worker.js").includes("ackEncodes"));
  assert.ok(!read("public/js/live-stream-studio.js").includes("lsMasterGrVal"));
  const recorder = read("public/js/live-stream-recorder.js");
  assert.ok(!recorder.includes("sessionJournalProblems"));
  assert.ok(!read("public/js/live-stream-bridge-storage.js").includes("binaryRequest"));
  assert.ok(!read("public/js/live-stream-bridge-storage.js").includes("VST3"));
});
