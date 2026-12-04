// The studio's Publish section (2026-12-04, in place of the DAW): the final MP3 from the user's own DAW gets a marker
// where each bhajan begins and goes up to Cloudflare R2 linked to its session. The logic is in
// public/js/live-stream-publish-model.js; the page in public/js/live-stream-publish.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const P = require("../public/js/live-stream-publish-model");
const Markers = require("../public/js/live-stream-markers");
const r2Upload = require("../services/r2UploadService");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

const PLAN = [
  { id: 11, title: "Ganesha Sharanam", singer_name: "Asha", deity: "Ganesha" },
  { id: 12, title: "Govinda Hare", singer_name: "Bala", deity: "Krishna" },
  { id: 13, title: "Om Namah Shivaya", singer_name: "Chitra", deity: "Shiva" },
  { id: 14, title: "Sri Rama Jaya Rama", singer_name: "Dev", deity: "Rama" }
];

test("times: shown as h:mm:ss or m:ss, typed in any of those, nonsense refused", () => {
  assert.equal(P.formatClock(0), "0:00");
  assert.equal(P.formatClock(65.9), "1:05");
  assert.equal(P.formatClock(3725), "1:02:05");
  assert.equal(P.formatClock(65.37, true), "1:05.3");
  assert.equal(P.parseClock("1:02:05"), 3725);
  assert.equal(P.parseClock("62:05"), 3725);
  assert.equal(P.parseClock("125"), 125);
  assert.equal(P.parseClock(" 2:05.5 "), 125.5);
  for (const bad of ["", "1:75", "abc", "1::2", "-5", "1:2:3:4"]) assert.equal(P.parseClock(bad), null, bad);
});

test("a new marker takes the bhajan the plan says comes next, skipping those already marked", () => {
  let res = P.addMarker([], 10, PLAN, 3600);
  assert.equal(res.marker.submissionId, 11);
  assert.deepEqual([res.marker.title, res.marker.singer, res.marker.deity], ["Ganesha Sharanam", "Asha", "Ganesha"]);
  res = P.addMarker(res.list, 400, PLAN, 3600);
  assert.equal(res.marker.submissionId, 12);
  // Placed before the first one: the first bhajan is taken, so the next free one in the plan.
  res = P.addMarker(res.list, 5, PLAN, 3600);
  assert.equal(res.marker.submissionId, 13);
  assert.deepEqual(res.list.map((m) => m.start), [5, 10, 400], "kept in time order");
  // After the marker of plan item 13 (at 5 s)... no: the one before 900 s is 400 s (item 12) -> next free is 14.
  res = P.addMarker(res.list, 900, PLAN, 3600);
  assert.equal(res.marker.submissionId, 14);
  // Every planned bhajan has its marker: the next one has none to take.
  res = P.addMarker(res.list, 1200, PLAN, 3600);
  assert.equal(res.marker.submissionId, null);
  assert.equal(res.marker.title, "");
  // A marker never lands past the end of the recording.
  assert.equal(P.addMarker([], 99999, PLAN, 300).marker.start, 299.5);
  assert.equal(P.addMarker([], -4, [], 300).marker.start, 0);
});

test("markers move, take another bhajan or a typed one, and are removed; touching a suggestion confirms it", () => {
  let list = P.fromTimestamps([
    { submission_id: 11, bhajan_title: "Ganesha Sharanam", singer_name: "Asha", start_seconds: 3.5, suggested: true },
    { submission_id: 12, bhajan_title: "Govinda Hare", singer_name: "Bala", start_seconds: 300, suggested: true }
  ]);
  assert.ok(list.every((m) => m.suggested));
  const [a, b] = list;
  list = P.moveMarker(list, a.id, 4.25, 3600);
  assert.equal(list[0].start, 4.25);
  assert.equal(list[0].suggested, false);
  list = P.moveMarker(list, b.id, 1, 3600);
  assert.deepEqual(list.map((m) => m.id), [b.id, a.id], "re-sorted by time");
  list = P.assignMarker(list, b.id, PLAN[2]);
  assert.deepEqual([list[0].submissionId, list[0].title, list[0].singer], [13, "Om Namah Shivaya", "Chitra"]);
  list = P.assignMarker(list, b.id, null, { title: "  Sai Ram Dhun ", singer: "" });
  assert.deepEqual([list[0].submissionId, list[0].title, list[0].singer], [null, "Sai Ram Dhun", P.GENERIC_SINGER]);
  list = P.updateMarker(list, a.id, {});
  list = P.removeMarker(list, b.id);
  assert.deepEqual(list.map((m) => m.id), [a.id]);
  // Previous / next from the playhead.
  const three = P.fromTimestamps([{ bhajan_title: "x", start_seconds: 10 }, { bhajan_title: "y", start_seconds: 20 }, { bhajan_title: "z", start_seconds: 30 }]);
  assert.equal(P.neighbour(three, 20, -1).title, "x");
  assert.equal(P.neighbour(three, 20, 1).title, "z");
  assert.equal(P.neighbour(three, 5, -1), null);
});

test("what the server gets: whole seconds (the second the bhajan starts in), each ending where the next begins", () => {
  const list = P.fromTimestamps([
    { submission_id: 12, bhajan_title: "Govinda Hare", singer_name: "Bala", deity: "Krishna", start_seconds: 300.9 },
    { submission_id: 11, bhajan_title: "Ganesha Sharanam", singer_name: "Asha", start_seconds: 3.5 },
    { bhajan_title: "", start_seconds: 100 }
  ]);
  assert.deepEqual(P.toTimestamps(list, 1800.6), [
    { submission_id: 11, bhajan_title: "Ganesha Sharanam", singer_name: "Asha", deity: "", start_seconds: 3, end_seconds: 300, order_index: 0 },
    { submission_id: 12, bhajan_title: "Govinda Hare", singer_name: "Bala", deity: "Krishna", start_seconds: 300, end_seconds: 1800, order_index: 1 }
  ]);
  assert.deepEqual(P.toTimestamps([], 100), []);
});

test("before publishing: a marker without its bhajan or past the end stops it; the rest are worth a look", () => {
  const list = P.fromTimestamps([
    { submission_id: 11, bhajan_title: "Ganesha Sharanam", start_seconds: 3, suggested: true },
    { bhajan_title: "", start_seconds: 100 }
  ]);
  let r = P.reviewMarkers(list, PLAN, 600, Markers);
  assert.equal(r.blocking.length, 1);
  assert.match(r.blocking[0], /One marker has no bhajan yet/);
  assert.ok(r.warnings.some((w) => /is a suggestion/.test(w)));
  assert.ok(r.warnings.some((w) => /"Govinda Hare" from the plan has no marker/.test(w)));
  r = P.reviewMarkers(P.fromTimestamps([{ submission_id: 11, bhajan_title: "Ganesha Sharanam", start_seconds: 700 }]), PLAN, 600, Markers);
  assert.match(r.blocking[0], /starts outside the audio/);
  r = P.reviewMarkers([], PLAN, 600, Markers);
  assert.deepEqual(r.blocking, []);
  assert.ok(r.warnings.some((w) => /No bhajan markers/.test(w)));
});

test("the upload key: the date's folder, the file's checksum in its name, and accepted by the server", () => {
  const sha = "915e486a8d79ffffffffffffffffffffffffffffffffffffffffffffffffffff";
  const key = P.storageKeyFor("2026-12-03", sha, "Thursday Final Mix.MP3");
  assert.equal(key, "recordings/2026-12-03/session-2026-12-03/final-master-915e486a8d79.mp3");
  assert.equal(r2Upload.uploadKey(key, "2026-12-03"), key, "the server's key rule takes it");
  assert.equal(r2Upload.rejectNonFinalUpload({ key, contentType: "audio/mpeg", artifactRole: "final_master" }), null);
  assert.notEqual(P.storageKeyFor("2026-12-03", "a".repeat(64), "x.mp3"), key, "another file, another key (no stale copy under the new link)");
  assert.throws(() => P.storageKeyFor("", sha, "x.mp3"), /date/);
});

test("drafts: the markers survive a reload, per session date; anything else is ignored", () => {
  const list = P.fromTimestamps([{ submission_id: 11, bhajan_title: "Ganesha Sharanam", singer_name: "Asha", start_seconds: 3.456, suggested: true }]);
  const text = P.serializeDraft({ sessionDate: "2026-12-03", title: "Thursday", file: { name: "final.mp3", size: 123 }, markers: list });
  const back = P.parseDraft(text);
  assert.equal(back.sessionDate, "2026-12-03");
  assert.equal(back.title, "Thursday");
  assert.deepEqual(back.file, { name: "final.mp3", size: 123 });
  assert.deepEqual(back.markers.map((m) => [m.start, m.submissionId, m.title, m.suggested]), [[3.46, 11, "Ganesha Sharanam", true]]);
  for (const bad of ["", "{", "[]", JSON.stringify({ kind: "other", markers: [] })]) assert.equal(P.parseDraft(bad), null);
});

test("the waveform built a piece at a time, in any order, equals one built at once; its envelope feeds the suggestions", () => {
  const sr = 8000;
  const seconds = 20;
  const n = sr * seconds;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const on = t % 10 < 7 ? 1 : 0.001; // 7 s of music, 3 s of quiet
    left[i] = on * 0.5 * Math.sin(2 * Math.PI * 220 * t);
    right[i] = on * 0.3 * Math.sin(2 * Math.PI * 330 * t);
  }
  const whole = P.createWaveform(seconds, sr);
  whole.add([left, right], 0);
  const pieces = P.createWaveform(seconds, sr);
  assert.equal(pieces.range(0, 1), null, "nothing decoded yet");
  const cut = [0, 33333, 80000, 120001, n];
  [3, 0, 2, 1].forEach((k) => pieces.add([left.subarray(cut[k], cut[k + 1]), right.subarray(cut[k], cut[k + 1])], cut[k]));
  assert.deepEqual(Array.from(pieces.min), Array.from(whole.min));
  assert.deepEqual(Array.from(pieces.max), Array.from(whole.max));
  assert.equal(pieces.decodedUntil(), seconds);
  const r = whole.range(0, 1);
  assert.ok(r.max > 0.3 && r.max <= 0.4 && r.min < -0.3, "the mono mix's peaks");
  const quiet = whole.range(7.5, 9.5);
  assert.ok(quiet.max < 0.01);
  // The envelope is the one the marker suggestions read from samples.
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = (left[i] + right[i]) / 2;
  const ref = Markers.levelEnvelope(mono, sr, 0.5);
  const env = whole.envelope();
  assert.equal(env.length, ref.length);
  env.forEach((v, i) => assert.ok(Math.abs(v - ref[i]) < 1e-6, `window ${i}`));
});

test("the page: every element the Publish script uses is in the studio, its scripts load in order, and the DAW is gone", () => {
  const view = read("views/admin-live-stream.ejs");
  const src = read("public/js/live-stream-publish.js");
  const ids = [...new Set([...src.matchAll(/\$\("([A-Za-z0-9]+)"\)/g)].map((m) => m[1]))];
  assert.ok(ids.length >= 35, `${ids.length} elements`);
  ids.forEach((id) => assert.ok(view.includes(`id="${id}"`), `#${id} is in the page`));
  const order = ["live-stream-containers", "live-stream-r2-upload", "live-stream-session-journal", "live-stream-markers", "live-stream-publish-model", "live-stream-studio", "live-stream-publish"]
    .map((f) => view.indexOf(`<script src="/js/${f}.js`));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `script order ${order}`);
  assert.doesNotMatch(view, /lsTabDaw|lsDaw|live-stream-daw|Multitrack DAW/);
  for (const gone of ["live-stream-daw-ui.js", "live-stream-daw-engine.js", "live-stream-mix-engine.js", "live-stream-vst3.js", "live-stream-export-sinks.js"]) {
    assert.ok(!fs.existsSync(path.join(ROOT, "public/js", gone)), gone);
  }
  assert.ok(!fs.existsSync(path.join(ROOT, "models/StudioProject.js")));
  assert.ok(!fs.existsSync(path.join(ROOT, "scripts/bp_bridge/vst3_host.py")));
  // Only an MP3 is taken, nothing goes up before Publish, and a published recording is replaced only by a super admin.
  assert.match(view, /<input type="file" id="lsPubFileInput" class="ls-pub-file-input" accept="audio\/mpeg,\.mp3">/);
  assert.ok(src.includes("const canReplace = boot.canReplaceRecording === true;"));
  assert.match(read("controllers/liveStreamController.js"), /canReplaceRecording: isSuperAdmin\(req\)/);
});
