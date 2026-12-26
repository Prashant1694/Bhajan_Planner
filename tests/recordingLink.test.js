// A bhajan's recording (2026-12-02): an admin pastes one link per bhajan (a YouTube video, a sound file or a page),
// it is kept in a tidy form, and the bhajan's page plays it without leaving the app: YouTube's own player from
// youtube-nocookie.com on a tap, a sound file's player, or a link out. The catalogue file gave the first one, and
// since 2026-12-26 the 848 the user's script found for the development site (so every site has them).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb, sequelize } = require("./setup");
const { parseRecording, seconds } = require("../services/recordingLink");

process.env.BP_TEST_SHELL = "1";

const ROOT = path.join(__dirname, "..");
const GANESHA = 383; // Jaya Sri Ganesha Vighna Nasha Gajanana
const GANESHA_LINK = "https://youtu.be/pqgGpCGcyT0";
const seedFile = () => JSON.parse(fs.readFileSync(path.join(ROOT, "master_bhajans.json"), "utf8"));
let app;

function extractCsrf(html) {
  const meta = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  return meta ? meta[1] : "";
}

async function loginAsSuperAdmin() {
  const agent = request.agent(app);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: extractCsrf(page.text)
  });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: extractCsrf(dash.text) };
}

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

test("a YouTube link in any of its forms becomes one video, with its start and end, from youtube-nocookie.com", () => {
  const id = "pqgGpCGcyT0";
  for (const link of [
    "https://youtu.be/pqgGpCGcyT0",
    "https://youtu.be/pqgGpCGcyT0?si=AbCdEf123",
    "youtu.be/pqgGpCGcyT0",
    "https://www.youtube.com/watch?v=pqgGpCGcyT0&list=PL123&index=4",
    "https://m.youtube.com/watch?v=pqgGpCGcyT0",
    "https://music.youtube.com/watch?v=pqgGpCGcyT0&feature=share",
    "https://www.youtube.com/shorts/pqgGpCGcyT0",
    "https://www.youtube.com/live/pqgGpCGcyT0?feature=shared",
    "https://www.youtube.com/embed/pqgGpCGcyT0",
    "https://www.youtube-nocookie.com/embed/pqgGpCGcyT0",
    "  https://YOUTU.BE/pqgGpCGcyT0  "
  ]) {
    const r = parseRecording(link);
    assert.ok(r, link);
    assert.equal(r.kind, "youtube", link);
    assert.equal(r.id, id, link);
    assert.equal(r.canonical, GANESHA_LINK, link);
    assert.equal(r.start, 0, link);
  }
  const r = parseRecording(GANESHA_LINK);
  assert.equal(r.embed, "https://www.youtube-nocookie.com/embed/pqgGpCGcyT0?autoplay=1&playsinline=1&rel=0");
  assert.equal(r.href, "https://www.youtube.com/watch?v=pqgGpCGcyT0");
  assert.equal(r.thumb, "https://i.ytimg.com/vi/pqgGpCGcyT0/hqdefault.jpg");
  assert.equal(r.source, "YouTube");

  // A start time as YouTube writes it ("at" a moment), and an end when one video holds a whole session.
  const at = parseRecording("https://youtu.be/pqgGpCGcyT0?si=x&t=95");
  assert.equal(at.canonical, "https://youtu.be/pqgGpCGcyT0?t=95");
  assert.equal(at.embed, "https://www.youtube-nocookie.com/embed/pqgGpCGcyT0?autoplay=1&playsinline=1&rel=0&start=95");
  assert.equal(at.href, "https://www.youtube.com/watch?v=pqgGpCGcyT0&t=95s");
  assert.equal(at.from, "1:35");
  const part = parseRecording("https://www.youtube.com/watch?v=pqgGpCGcyT0&t=1h2m5s&end=4000");
  assert.equal(part.canonical, "https://youtu.be/pqgGpCGcyT0?t=3725&end=4000");
  assert.match(part.embed, /&start=3725&end=4000$/);
  assert.equal(part.from, "1:02:05");
  assert.equal(parseRecording("https://www.youtube.com/embed/pqgGpCGcyT0?start=30&end=10").canonical, "https://youtu.be/pqgGpCGcyT0?t=30", "an end before the start is dropped");
  assert.equal(parseRecording("https://www.youtube.com/watch?v=pqgGpCGcyT0#t=1m").start, 60);
  assert.deepEqual(["90", "90s", "1m30s", "1:30", "0:01:30", "", "abc", "-5", "999999"].map(seconds), [90, 90, 90, 90, 90, 0, 0, 0, 0]);
});

test("a sound file plays in the browser's player; any other page opens; anything else is refused", () => {
  const mp3 = parseRecording("https://example.org/bhajans/ganesha%20bhajan.mp3");
  assert.equal(mp3.kind, "audio");
  assert.equal(mp3.src, "https://example.org/bhajans/ganesha%20bhajan.mp3");
  assert.equal(mp3.source, "example.org");
  assert.equal(parseRecording("https://cdn.example.org/a.M4A?x=1").kind, "audio");

  const page = parseRecording("https://www.sssmediacentre.org/bhajans/738");
  assert.equal(page.kind, "link");
  assert.equal(page.source, "sssmediacentre.org");
  // A YouTube page that is not one video (a channel, a playlist) is a link out.
  assert.equal(parseRecording("https://www.youtube.com/@SriSathyaSaiBhajans").kind, "link");
  assert.equal(parseRecording("https://www.youtube.com/playlist?list=PL123").kind, "link");
  assert.equal(parseRecording("https://youtu.be/short").kind, "link", "not an 11-character video id");

  for (const bad of [
    "",
    "   ",
    null,
    "http://example.org/a.mp3",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "mailto:someone@example.org",
    "https://user:pass@example.org/a.mp3",
    "https://localhost/a.mp3",
    "ftp://example.org/a.mp3",
    "https://example.org/a b.mp3",
    "https://example.org/" + "a".repeat(500)
  ]) {
    assert.equal(parseRecording(bad), null, String(bad));
  }
});

test("the catalogue file gave Jaya Sri Ganesha its official recording; the page plays it in YouTube's player on a tap", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const row = await MasterBhajan.findByPk(GANESHA, { raw: true });
  assert.equal(row.title, "Jaya Sri Ganesha Vighna Nasha Gajanana");
  assert.equal(row.recording_url, GANESHA_LINK);

  const res = await request(app).get(`/bhajan/${GANESHA}`).set("X-App-Shell", "1");
  assert.equal(res.status, 200);
  // The new page (R8): Listen in the shrine, by the title; the player docked above the buttons at the bottom, hidden
  // until then, and loaded only then (no picture from YouTube before a tap).
  const shrine = res.text.slice(res.text.indexOf('<header class="sd-bhajan__shrine'), res.text.indexOf("</header>"));
  assert.match(shrine, /<button type="button" class="sd-bhajan__listen no-print" data-action="bhajan-listen" data-testid="bhajan-recording-play" aria-expanded="false" aria-controls="bhajanDock"><svg[^>]*>[\s\S]*?<\/svg>Listen<\/button>/);
  const at = res.text.indexOf('data-testid="bhajan-recording"');
  assert.ok(at > res.text.indexOf('<div class="sd-bhajan__foot no-print">') && at < res.text.indexOf('<nav class="sd-bhajan__bar"'), "docked above the buttons");
  const dock = res.text.slice(res.text.lastIndexOf("<div", at), res.text.indexOf('<nav class="sd-bhajan__bar"'));
  assert.match(dock, /^<div class="sd-bhajan__dock" id="bhajanDock" data-role="dock" data-testid="bhajan-recording" data-kind="youtube" data-embed="https:\/\/www\.youtube-nocookie\.com\/embed\/pqgGpCGcyT0\?autoplay=1&amp;playsinline=1&amp;rel=0" data-title="Jaya Sri Ganesha Vighna Nasha Gajanana, the recording on YouTube" hidden>/);
  assert.match(dock, /<p class="sd-bhajan__dock-title">The recording<\/p>/);
  assert.match(dock, /<a href="https:\/\/www\.youtube\.com\/watch\?v=pqgGpCGcyT0" target="_blank" rel="noopener noreferrer">YouTube<svg/);
  assert.match(dock, /data-action="bhajan-listen-close"><svg[^>]+aria-label="Stop and close"/);
  assert.match(dock, /<div class="sd-bhajan__player" data-role="player"><\/div>/);
  assert.doesNotMatch(res.text, /<iframe|i\.ytimg\.com/, "YouTube's player (and its picture) load only on a tap");
  assert.doesNotMatch(dock, /\son[a-z]+=|\sstyle="/);

  // A bhajan without a recording has no Listen and no dock.
  const other = await MasterBhajan.findOne({ where: { is_active: true, recording_url: null }, raw: true });
  const plain = await request(app).get(`/bhajan/${other.id}`).set("X-App-Shell", "1");
  assert.equal(plain.status, 200);
  assert.ok(!plain.text.includes('data-testid="bhajan-recording"'));
  assert.ok(!plain.text.includes('data-testid="bhajan-recording-play"'));

  // YouTube's player may be framed, from youtube-nocookie.com only.
  const csp = res.headers["content-security-policy"] || "";
  assert.match(csp, /frame-src 'self' https:\/\/accounts\.google\.com https:\/\/www\.youtube-nocookie\.com;/);

  // The Songbook's catalogue carries the file's links, and no empty one where a bhajan has none.
  const catalog = (await request(app).get("/api/master-bhajans/catalog.json")).body;
  const withLink = catalog.bhajans.filter((b) => "recording_url" in b);
  const pairs = (list) => list.map((b) => [b.id, b.recording_url]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(pairs(withLink), pairs(seedFile().filter((b) => b.recording_url)));
  assert.ok(withLink.length < catalog.bhajans.length);
});

test("admins add, change and clear a recording link in the Songbook editor; it is kept tidy; a bad one is refused", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { invalidateMasterCache } = require("../services/catalogCache");
  const auth = await loginAsSuperAdmin();
  const target = await MasterBhajan.findOne({ where: { is_active: true, recording_url: null }, order: [["id", "ASC"]], raw: true });
  const update = (fields) =>
    auth.agent
      .post(`/api/admin/update-master-bhajan/${target.id}`)
      .set("X-CSRF-Token", auth.csrf)
      .set("Accept", "application/json")
      .send(fields);
  const page = async () => {
    invalidateMasterCache();
    return (await request(app).get(`/bhajan/${target.id}`).set("X-App-Shell", "1")).text;
  };

  // The editor has the field.
  const bank = await auth.agent.get("/master-bank").set("X-App-Shell", "1");
  assert.match(bank.text, /<input type="text" class="sd-input" id="editBhajanRecording" name="recording_url" inputmode="url" autocomplete="off" spellcheck="false" maxlength="500" placeholder="https:\/\/youtu\.be\/…" aria-describedby="editBhajanRecordingHint">/);
  const script = fs.readFileSync(path.join(ROOT, "public/js/songbook.js"), "utf8");
  assert.match(script, /if \(recording\) recording\.value = adding \? "" : b\.recording_url \|\| "";/);
  assert.match(script, /if \(recording\) payload\.recording_url = recording\.value\.trim\(\);/);

  // A YouTube share link, kept as one tidy link with its start time; the page plays from there.
  let res = await update({ recording_url: "https://youtu.be/pqgGpCGcyT0?si=TrackMe&t=95" });
  assert.equal(res.status, 200);
  assert.equal(res.body.recording_url, "https://youtu.be/pqgGpCGcyT0?t=95");
  assert.equal((await MasterBhajan.findByPk(target.id, { raw: true })).recording_url, "https://youtu.be/pqgGpCGcyT0?t=95");
  let html = await page();
  assert.match(html, /data-embed="https:\/\/www\.youtube-nocookie\.com\/embed\/pqgGpCGcyT0\?autoplay=1&amp;playsinline=1&amp;rel=0&amp;start=95"/);
  assert.match(html, /<p class="sd-bhajan__dock-title">The recording, from 1:35<\/p>/);

  // A save of other fields leaves the link as it is.
  res = await update({ tempo: "Slow" });
  assert.equal(res.status, 200);
  assert.equal((await MasterBhajan.findByPk(target.id, { raw: true })).recording_url, "https://youtu.be/pqgGpCGcyT0?t=95");

  // A sound file: the browser's player. Another page: a link that opens it.
  await update({ recording_url: "https://example.org/bhajans/one.mp3" });
  html = await page();
  assert.match(html, /data-testid="bhajan-recording" data-kind="audio" hidden>/);
  assert.match(html, /<audio class="sd-bhajan__audio" controls preload="none" src="https:\/\/example\.org\/bhajans\/one\.mp3"><\/audio>/);
  assert.match(html, /<span class="sd-caption">example\.org<\/span>/);
  await update({ recording_url: "https://www.sssmediacentre.org/bhajans/738" });
  html = await page();
  assert.match(html, /<a class="sd-bhajan__listen no-print" href="https:\/\/www\.sssmediacentre\.org\/bhajans\/738" target="_blank" rel="noopener noreferrer" data-testid="bhajan-recording-play"><svg[^>]*>.*?<\/svg>Listen<svg/s);
  assert.ok(!html.includes('data-testid="bhajan-recording"'), "a page elsewhere opens there: no dock");

  // Refused: not https, or not a web address; nothing changes.
  for (const bad of ["http://example.org/one.mp3", "javascript:alert(1)", "not a link", "https://example.org/" + "a".repeat(520)]) {
    res = await update({ recording_url: bad });
    assert.equal(res.status, 400, bad);
    assert.match(res.body.error, /Recording link must/, bad);
  }
  assert.equal((await MasterBhajan.findByPk(target.id, { raw: true })).recording_url, "https://www.sssmediacentre.org/bhajans/738");

  // Empty: no recording, no Listen.
  res = await update({ recording_url: "" });
  assert.equal(res.status, 200);
  assert.equal(res.body.recording_url, "");
  assert.equal((await MasterBhajan.findByPk(target.id, { raw: true })).recording_url, null);
  assert.ok(!(await page()).includes('data-testid="bhajan-recording-play"'));

  // A bhajan added with a link has it.
  const added = await auth.agent
    .post("/api/add-master-bhajan")
    .set("X-CSRF-Token", auth.csrf)
    .set("Accept", "application/json")
    .send({ title: "Recording Test Bhajan", deity: "Sai", recording_url: "www.youtube.com/watch?v=pqgGpCGcyT0" });
  assert.equal(added.status, 200);
  assert.equal(added.body.bhajan.recording_url, GANESHA_LINK);
});

test("a recording link in the catalogue file reaches a corrected bhajan with none, never replaces an admin's own", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { syncMasterBhajans } = require("../services/databaseInitializer");
  const fileChanged = async () => {
    await sequelize.query("DELETE FROM _app_meta WHERE key = 'master_bhajans_sha256'");
    await syncMasterBhajans();
  };
  const link = async () => (await MasterBhajan.findByPk(GANESHA, { raw: true })).recording_url;

  // Not corrected: the file's content, link and all.
  await MasterBhajan.update({ recording_url: null }, { where: { id: GANESHA } });
  await fileChanged();
  assert.equal(await link(), GANESHA_LINK);

  // Corrected by an admin, with no link: the file's link reaches it; the correction stays.
  await MasterBhajan.update({ recording_url: null, admin_modified: true, raga: "Corrected raag" }, { where: { id: GANESHA } });
  await fileChanged();
  assert.equal(await link(), GANESHA_LINK);
  assert.equal((await MasterBhajan.findByPk(GANESHA, { raw: true })).raga, "Corrected raag");

  // An admin's own link stays.
  await MasterBhajan.update({ recording_url: "https://youtu.be/AAAAAAAAAAA" }, { where: { id: GANESHA } });
  await fileChanged();
  assert.equal(await link(), "https://youtu.be/AAAAAAAAAAA");

  // The file's links are tidy, and each one is a link the editor would take.
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, "master_bhajans.json"), "utf8"));
  const linked = seed.filter((b) => b.recording_url);
  assert.ok(linked.length >= 849, String(linked.length));
  for (const b of linked) assert.equal(parseRecording(b.recording_url).canonical, b.recording_url, b.title);
  // The bank shows another bhajan's words under these two, so no video could be told to be theirs: none is guessed.
  for (const id of [2582, 2421]) assert.equal(seed.find((b) => b.id === id).recording_url, undefined);
});

// The live site on 2026-12-26: 2.0.0 with one recording link, some bhajans corrected or added by its admins, and a
// catalogue file that now brings the 848 links found for the development site.
test("a site with one link gets all of the file's at one start, and nothing else of any bhajan changes", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { Op } = require("sequelize");
  const { syncMasterBhajans } = require("../services/databaseInitializer");
  const file = seedFile().filter((b) => b.recording_url);
  const [corrected, archived, own] = file.filter((b) => b.id !== GANESHA);

  await MasterBhajan.update({ recording_url: null }, { where: { id: { [Op.ne]: GANESHA } } });
  await MasterBhajan.update({ recording_url: GANESHA_LINK }, { where: { id: GANESHA } });
  await MasterBhajan.update({ title: "Title corrected on the site", lyrics: "Words corrected on the site", admin_modified: true }, { where: { id: corrected.id } });
  await MasterBhajan.update({ is_active: false }, { where: { id: archived.id } });
  await MasterBhajan.update({ recording_url: "https://youtu.be/CCCCCCCCCCC" }, { where: { id: own.id } });
  const added = await MasterBhajan.create({ title: "Added on the site", deity: "Sai", origin: "admin" });
  const rows = async () => MasterBhajan.findAll({ order: [["id", "ASC"]], raw: true });
  const withoutLink = (list) => list.map(({ recording_url: _link, ...rest }) => rest);

  const before = await rows();
  await sequelize.query("UPDATE _app_meta SET value = 'the file before the links' WHERE key = 'master_bhajans_sha256'");
  await syncMasterBhajans();
  const after = await rows();

  assert.deepEqual(withoutLink(after), withoutLink(before), "titles, words, corrections, archived bhajans: all as they were");
  const links = new Map(after.map((b) => [b.id, b.recording_url]));
  for (const b of file) assert.equal(links.get(b.id), b.id === own.id ? "https://youtu.be/CCCCCCCCCCC" : b.recording_url, b.title);
  assert.equal(links.get(added.id), null, "a bhajan the site added has no link in the file");
  assert.equal(after.filter((b) => b.recording_url).length, file.length);

  // A restart with the same file does nothing more: a link an admin takes away stays away.
  await MasterBhajan.update({ recording_url: null }, { where: { id: corrected.id } });
  await syncMasterBhajans();
  assert.equal((await MasterBhajan.findByPk(corrected.id, { raw: true })).recording_url, null);
});

test("the page script docks YouTube's player on Listen, and takes it away when the sheet closes or Sing opens", () => {
  const script = fs.readFileSync(path.join(ROOT, "public/js/bhajan-page.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(script, /const PLAYER = \/\^https:\\\/\\\/www\\\.youtube-nocookie\\\.com\\\/embed\\\/\[A-Za-z0-9_-\]\{11\}\\\?\/;/);
  assert.match(script, /frame\.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";/);
  assert.match(script, /frame\.dataset\.testid = "bhajan-recording-player";/);
  assert.match(script, /case "bhajan-listen":\n\s+if \(root\.querySelector\("\[data-role='dock'\]"\) && !root\.querySelector\("\[data-role='dock'\]"\)\.hidden\) closeDock\(root, false\);\n\s+else openDock\(root\);/);
  assert.match(script, /window\.addEventListener\("bp:detailclose", \(\) => \{\n\s+document\.querySelectorAll\("\[data-bhajan-root\]"\)\.forEach\(\(root\) => \{\n\s+closeDock\(root, false\);\n\s+closeSing\(root\);/);
  // YouTube's player must stay in sight while it plays: the Sing view (over everything) stops it first.
  assert.match(script, /function openSing\(root\) \{\n\s+const dialog = root\.querySelector\("#bhajanSing"\);\n\s+if \(!dialog\) return;\n\s+closeDock\(root, true\);/);
  const router = fs.readFileSync(path.join(ROOT, "public/js/app-shell-router.js"), "utf8").replace(/\r\n/g, "\n");
  const close = router.slice(router.indexOf("function closeDetailSheetDom()"), router.indexOf("function closeDetail()"));
  assert.match(close, /window\.dispatchEvent\(new CustomEvent\("bp:detailclose"\)\);/);
});
