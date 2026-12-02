// The YouTube linking script (2026-12-02): scripts/link-youtube-recordings.js finds each bhajan of the bank among the
// videos of the two channels the user named (Sri Sathya Sai Bhajans, then Prasanthi Mandir Live), says on the terminal
// what it found and what it did not, and gives each found video to its bhajan. Checked here: the matching on real
// titles of the two channels, the site's endpoint for a link alone, the catalogue sync that keeps such links, and the
// whole script against this app and a stand-in for the YouTube Data API.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb, sequelize } = require("./setup");
const match = require("../scripts/youtube-recordings/match");

process.env.BP_TEST_SHELL = "1";

let app;

function extractCsrf(html) {
  const meta = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  return meta ? meta[1] : "";
}

async function loginAsAdmin() {
  const agent = request.agent(app);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username: "regular_admin", password: "AdminPass#12345", _csrf: extractCsrf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: extractCsrf(dash.text) };
}

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

// ---------------------------------------------------------------- the matching
test("titles are compared as they sound: spaces, long vowels, aspirates, Rama and Ram, Jai and Jaya", () => {
  const same = [
    ["Jaya Sri Ganesha Vighna Nasha Gajanana", "738 - Jaya Sri Ganesha Vighnanasha Gajanana | Sri Sathya Sai Bhajans"],
    ["Anandamaya Bhagawan Hey Premamaya Bhagawan", "2841 - Anandamaya Bhagavan He Premamaya Bhagavan | Centenary Birthday Special Offering"],
    ["Devi Bhavani Ma Jaya Sai Bhavani Ma", "206 - Devi Bhavani Maa Jaya Sai Bhavani Maa | Radio Sai Bhajans"],
    ["Harey Krishna Harey Krishna Krishna Krishna Harey Harey", "Hare Krishna Hare Krishna Krishna Krishna Hare Hare |Prasanthi Mandir Live Bhajans |Sai Kulwant Hall"],
    ["Jai Jai Jai Jai Ganapathi Deva (3)", "22 - Jai Jai Jai Jai Ganapati Deva | Sri Sathya Sai Bhajans"],
    ["Kaali Kaali Maha Kaali Kapalini", "Kali Kali Mahakali Kapalini | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall"],
    ["Vittala  Hari Vittala (3)", "43  - Vitthala Hari Vitthala | Sri Sathya Sai Bhajans"],
    ["Gowri Nandana Gajanana (Hey)", "Hey Gauri Nandana Gajanana | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall"],
    ["Hari Bhajana Bina Sukha Shanti Nahin", "Hari Bhajana Bina Sukha Shanti Nahin - Multi Lingual | Devotional Song | Staff Members of SSSMC"]
  ];
  for (const [bhajan, video] of same) assert.equal(match.similarityOfTitles(bhajan, video), 1, bhajan);
  // The same skeleton (only the letter a differs): Rama and Ram, Shri Rama and Sri Ram.
  assert.equal(match.similarityOfTitles("Sri Ram Jaya Ram Jaya Jaya Ram", "296 - Shri Rama Jaya Rama Jaya Jaya Rama | Radio Sai Bhajans"), 0.99);
  // Close spellings of one bhajan: linked (0.9 and more).
  assert.ok(match.similarityOfTitles("Manasa Bhajorey Guru Charanam", "03 - Manasa Bhajare Guru Charanam | Sri Sathya Sai Bhajans") >= 0.9);
  assert.ok(match.similarityOfTitles("Subah Aur Shyam Bol Hari Naam", "271  - Subah Aur Shaam Bol Hari Nam | Radio Sai Bhajans") >= 0.9);
  // Different bhajans with like words: never linked.
  const different = [
    ["Jaya Jaya Gokula Bala", "Jaya Jaya Gopala Bala | x"],
    ["Om Namah Shivaya", "Om Namah Shivaya Om Namah Shivaya | x"],
    ["Sai Ram Sai Ram", "Sai Shyam Sai Shyam | x"],
    ["Mathuradhipathey Nanda Mukunda", "Mathuradhipate Krishna Mukunda | Prasanthi Mandir Live Bhajans"],
    ["Hari Hari Narayana", "305 - Hari Hari Govinda Narayana | Radio Sai Bhajans"],
    ["Govinda Hare Gopala Hare", "Govinda Hare Gopala Hare Hey Gopi Gopa Bala | x"]
  ];
  for (const [bhajan, video] of different) assert.ok(match.similarityOfTitles(bhajan, video) < 0.9, bhajan);
});

test("only single sung bhajans count: no Shorts, sessions, collections, instrumentals or stotrams", () => {
  const sort = (title, seconds, channel = 0, live = "none") => match.sortVideo({ title, seconds, channel, live });
  assert.deepEqual(sort("738 - Jaya Sri Ganesha Vighnanasha Gajanana | Sri Sathya Sai Bhajans", 250), { ok: true, reason: "", rank: 0 });
  assert.equal(sort("Hari Bol Hari Bol Hari Hari Bol", 59).reason, "short");
  assert.equal(sort("Parthishwara Sri Sai Prabho #centenarycelebrations #shorts", 120).reason, "short");
  assert.equal(sort("Dec 02, 2026 | Morning | Live Vedam, Bhajans & Arati | Prasanthi Nilayam", 6101, 1).reason, "long");
  assert.equal(sort("2852 - Vighneshwara Prarthana Vol - 9 | Must Listen Ganesha Bhajans | Sri Sathya Sai Bhajans", 600).reason, "collection");
  assert.equal(sort("10 Popular Ganesha Bhajans | Soothing Bhajans | Special Video", 800).reason, "collection");
  assert.equal(sort("Shankara Shiva Shankara | Veena & Violin Instrumental | Deepthi Prasad & Durga Prasad", 300, 1).reason, "other");
  assert.equal(sort("Krishnashtakam | Stotram | Sri Krishna Janmashtami 2026 | Prasanthi Bhajan Group", 300, 1).reason, "other");
  assert.equal(sort("Ganesha Pancharatnam Stotram | Sai Youth from Sangareddy District", 300, 1).reason, "other");
  assert.equal(sort("Sai Ram Sai Ram | Live", 300, 1, "live").reason, "live");
  // A bhajan may be called Veena ...: only the labels after the title say "instrumental".
  assert.equal(sort("Veena Pustaka Dharini | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", 300, 1).ok, true);
  // The kinds: the usual rendition before Baba Sings; the mandir's bhajans before others, then devotional songs.
  assert.equal(sort("2844 - Om Sai Ram | Baba Sings | Sri Sathya Sai Bhajans", 300).rank, 1);
  assert.equal(sort("Bhaja Mana Govinda Gopala | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", 169, 1).rank, 0);
  assert.equal(sort("Bho Shambho Shiva Shambho | Master H Sooryanarayanan | Sai Kulwant Hall", 504, 1).rank, 1);
  assert.equal(sort("Maa Jeevanadharama | Devotional Song | Sai Youth from Sangareddy District", 300, 1).rank, 2);
  assert.equal(match.parseDuration("PT1H2M3S"), 3723);
  assert.equal(match.parseDuration("PT59S"), 59);
  assert.equal(match.parseDuration("P0D"), 0);
});

test("each bhajan gets its best video: the same title first, then Sri Sathya Sai Bhajans, then the closer title", () => {
  const v = (id, title, channel, seconds = 240, views = 0) => ({ id, title, channel, seconds, views, live: "none" });
  const videos = [
    v("pmlRadhe001", "Radhe Govinda Krishna Murari | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", 1, 200, 900000),
    v("sssbRadhe01", "377 - Radhe Govinda Krishna Murari | Radio Sai Bhajans", 0, 186, 10),
    v("pmlMathura1", "Mathuradhipate Krishna Mukunda | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", 1),
    v("sssbShiva01", "70 - Shiva Shiva Shivaya Namah Om | Sri Sathya Sai Bhajans", 0),
    v("shortGovind", "Govinda Bolo Gopala Bolo #shorts", 0, 59)
  ];
  const bank = [
    { id: 1101, title: "Radhey Govinda Krishna Murari" },
    { id: 993, title: "Mathuradhipathey Krishna Mukunda" },
    { id: 994, title: "Mathuradhipathey Nanda Mukunda" },
    { id: 2264, title: "Shiva Shiva Shivaya Namah Om" },
    { id: 2758, title: "Shiva Shiva Shivaya Nama Om... Bhava Bhava Bhavaya Nama Om" },
    { id: 1933, title: "Govinda Bolo Gopala Bolo" }
  ];
  const r = new Map(match.findMatches(bank, videos).map((x) => [x.bhajan.id, x]));
  // Both channels have it: Sri Sathya Sai Bhajans first (the user's order), however watched the other is.
  assert.equal(r.get(1101).status, "found");
  assert.equal(r.get(1101).pick.video.id, "sssbRadhe01");
  assert.equal(r.get(993).pick.video.id, "pmlMathura1");
  // A close title of another bhajan: MAYBE, not linked.
  assert.equal(r.get(994).status, "maybe");
  assert.equal(r.get(994).note, "a close title, not the same");
  // A video goes to the bhajan it fits best; the other is told so.
  assert.equal(r.get(2264).pick.video.id, "sssbShiva01");
  assert.equal(r.get(2758).status, "maybe");
  assert.equal(r.get(2758).note, "its video fits #2264 Shiva Shiva Shivaya Namah Om better");
  // Only a Short has it: NOT FOUND (with the closest title for the log).
  assert.equal(r.get(1933).status, "none");
});

// ---------------------------------------------------------------- the site: a link alone, kept by the sync
test("the site sets a bhajan's recording link alone: tidy, only if it has none when asked, not a correction", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const auth = await loginAsAdmin();
  const target = await MasterBhajan.findOne({ where: { is_active: true, recording_url: null, origin: "seed", admin_modified: false }, order: [["id", "ASC"]], raw: true });
  const send = (id, body, csrf = auth.csrf) => auth.agent.post(`/api/admin/master-bhajans/${id}/recording`).set("X-CSRF-Token", csrf).set("Accept", "application/json").send(body);

  let res = await send(target.id, { recording_url: "https://www.youtube.com/watch?v=pqgGpCGcyT0&si=Track", only_if_empty: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, changed: true, recording_url: "https://youtu.be/pqgGpCGcyT0" });
  let row = await MasterBhajan.findByPk(target.id, { raw: true });
  assert.equal(row.recording_url, "https://youtu.be/pqgGpCGcyT0");
  assert.equal(Boolean(row.admin_modified), false, "a link alone is not a correction: the words still follow the catalogue");
  assert.equal(row.title, target.title);
  // The catalogue the app reads has it at once.
  const catalog = (await request(app).get("/api/master-bhajans/catalog.json")).body;
  assert.equal(catalog.bhajans.find((b) => b.id === target.id).recording_url, "https://youtu.be/pqgGpCGcyT0");

  // Only if it has none: a bhajan that has a link keeps it, and the answer says which.
  res = await send(target.id, { recording_url: "https://youtu.be/AAAAAAAAAAA", only_if_empty: true });
  assert.deepEqual(res.body, { success: true, changed: false, recording_url: "https://youtu.be/pqgGpCGcyT0" });
  // Otherwise it is replaced; an empty one takes it away.
  res = await send(target.id, { recording_url: "https://youtu.be/AAAAAAAAAAA" });
  assert.deepEqual(res.body, { success: true, changed: true, recording_url: "https://youtu.be/AAAAAAAAAAA" });
  res = await send(target.id, { recording_url: "" });
  assert.deepEqual(res.body, { success: true, changed: true, recording_url: "" });
  assert.equal((await MasterBhajan.findByPk(target.id, { raw: true })).recording_url, null);

  // Refused: a bad link, no link field, a bad number, a bhajan that is not there; without sign-in or form token.
  res = await send(target.id, { recording_url: "javascript:alert(1)" });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Recording link must/);
  assert.equal((await send(target.id, {})).status, 400);
  res = await send(0, { recording_url: "" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "Invalid bhajan ID.");
  assert.equal((await send(999999, { recording_url: "https://youtu.be/pqgGpCGcyT0" })).status, 404);
  assert.equal((await send(target.id, { recording_url: "https://youtu.be/pqgGpCGcyT0" }, "wrong-token")).status, 403);
  const anon = await request(app).post(`/api/admin/master-bhajans/${target.id}/recording`).set("Accept", "application/json").send({ recording_url: "https://youtu.be/pqgGpCGcyT0" });
  assert.ok([401, 403].includes(anon.status), String(anon.status));
  assert.equal((await MasterBhajan.findByPk(target.id, { raw: true })).recording_url, null);
});

test("a catalogue change never takes a link given on the site away, and gives its own to bhajans with none", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { syncMasterBhajans } = require("../services/databaseInitializer");
  const fileChanged = async () => {
    await sequelize.query("DELETE FROM _app_meta WHERE key = 'master_bhajans_sha256'");
    await syncMasterBhajans();
  };
  const plain = await MasterBhajan.findOne({ where: { is_active: true, origin: "seed", admin_modified: false, recording_url: null }, order: [["id", "DESC"]], raw: true });
  await MasterBhajan.update({ recording_url: "https://youtu.be/BBBBBBBBBBB", lyrics: "Changed on the site" }, { where: { id: plain.id } });
  await fileChanged();
  const after = await MasterBhajan.findByPk(plain.id, { raw: true });
  assert.equal(after.recording_url, "https://youtu.be/BBBBBBBBBBB", "the site's link stays");
  assert.equal(after.lyrics, plain.lyrics, "the words follow the catalogue (the bhajan is not a correction)");
  // The catalogue's own link still reaches a bhajan with none (Jaya Sri Ganesha).
  await MasterBhajan.update({ recording_url: null }, { where: { id: 383 } });
  await fileChanged();
  assert.equal((await MasterBhajan.findByPk(383, { raw: true })).recording_url, "https://youtu.be/pqgGpCGcyT0");
  await MasterBhajan.update({ recording_url: null }, { where: { id: plain.id } });
});

// ---------------------------------------------------------------- the whole script
// A stand-in for the YouTube Data API v3: the two channels, their upload lists in pages, the videos' details.
function fakeYouTube(videosByChannel) {
  const calls = [];
  const all = new Map();
  Object.values(videosByChannel).forEach((list) => list.forEach((v) => all.set(v.id, v)));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    calls.push(url.pathname);
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.searchParams.get("key") !== "test-key") return send(400, { error: { code: 400, message: "API key not valid. Please pass a valid API key.", errors: [{ reason: "keyInvalid" }] } });
    if (url.pathname === "/channels") {
      const items = url.searchParams
        .get("id")
        .split(",")
        .map((id) => ({ id, contentDetails: { relatedPlaylists: { uploads: "UU" + id.slice(2) } }, statistics: { videoCount: String((videosByChannel[id] || []).length) } }));
      return send(200, { items });
    }
    if (url.pathname === "/playlistItems") {
      const list = videosByChannel["UC" + url.searchParams.get("playlistId").slice(2)] || [];
      const at = Number(url.searchParams.get("pageToken") || 0);
      const page = list.slice(at, at + 3);
      return send(200, { items: page.map((v) => ({ contentDetails: { videoId: v.id } })), ...(at + 3 < list.length ? { nextPageToken: String(at + 3) } : {}) });
    }
    if (url.pathname === "/videos") {
      const items = url.searchParams
        .get("id")
        .split(",")
        .map((id) => all.get(id))
        .filter((v) => v && !v.removed)
        .map((v) => ({ id: v.id, snippet: { title: v.title, liveBroadcastContent: "none" }, contentDetails: { duration: v.duration }, statistics: { viewCount: String(v.views || 0) } }));
      return send(200, { items });
    }
    return send(404, { error: { message: "no such endpoint" } });
  });
  return { server, calls };
}

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

test("the script, from start to end: says each bhajan's result, links the found videos, changes nothing on a dry run", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { run } = require("../scripts/link-youtube-recordings");
  const SSSB = match.CHANNELS[0].id;
  const PML = match.CHANNELS[1].id;
  const titles = Object.fromEntries((await MasterBhajan.findAll({ where: { id: [655, 1201, 993, 994, 1933, 383, 2240, 1101] }, raw: true })).map((b) => [b.id, b.title]));
  assert.deepEqual(titles, {
    383: "Jaya Sri Ganesha Vighna Nasha Gajanana",
    655: "Ananda Sagara Muralidhara",
    993: "Mathuradhipathey Krishna Mukunda",
    994: "Mathuradhipathey Nanda Mukunda",
    1101: "Radhey Govinda Krishna Murari",
    1201: "Vanamali Vasudeva Jaganmohana Radha Ramana",
    1933: "Govinda Bolo Gopala Bolo",
    2240: "Shiva Shambho Hara Hara Shambho"
  });
  const yt = fakeYouTube({
    [SSSB]: [
      { id: "sssbAnanda1", title: "2490 - Ananda Sagara Muralidhara | Sri Sathya Sai Bhajans", duration: "PT4M10S", views: 5000 },
      { id: "sssbGanesh1", title: "738 - Jaya Sri Ganesha Vighnanasha Gajanana | Sri Sathya Sai Bhajans", duration: "PT4M2S" },
      { id: "sssbRadhe01", title: "377 - Radhe Govinda Krishna Murari | Radio Sai Bhajans", duration: "PT3M6S", views: 10 },
      { id: "sssbVol9xxx", title: "2852 - Vighneshwara Prarthana Vol - 9 | Must Listen Ganesha Bhajans | Sri Sathya Sai Bhajans", duration: "PT25M" },
      { id: "sssbShort01", title: "Govinda Bolo Gopala Bolo #shorts", duration: "PT59S" },
      { id: "sssbGone001", title: "A removed video", duration: "PT4M", removed: true }
    ],
    [PML]: [
      { id: "pmlVanamal1", title: "Vanamali Vasudeva Jagan Mohana Radha Ramana | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", duration: "PT2M51S" },
      { id: "pmlMathura1", title: "Mathuradhipate Krishna Mukunda | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", duration: "PT3M30S" },
      { id: "pmlRadhe001", title: "Radhe Govinda Krishna Murari | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", duration: "PT3M20S", views: 900000 },
      { id: "pmlShivaIns", title: "Shiva Shambho Hara Hara Shambho | Veena & Violin Instrumental | Deepthi Prasad & Durga Prasad", duration: "PT4M" },
      { id: "pmlSession1", title: "Dec 02, 2026 | Morning | Live Vedam, Bhajans & Arati | Prasanthi Nilayam", duration: "PT1H41M41S" }
    ]
  });
  const ytPort = await listen(yt.server);
  const site = http.createServer(app);
  const sitePort = await listen(site);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "yt-link-"));
  const only = new Set([655, 1201, 993, 994, 1933, 383, 2240, 1101]);
  const base = { site: `http://127.0.0.1:${sitePort}`, youtubeApi: `http://127.0.0.1:${ytPort}`, key: "test-key", user: "regular_admin", pass: "AdminPass#12345", only, cacheDir: path.join(work, "cache"), out: path.join(work, "out"), pauseMs: 0, color: false };
  const links = async () => Object.fromEntries((await MasterBhajan.findAll({ where: { id: [...only] }, raw: true })).map((b) => [b.id, b.recording_url || ""]));
  const before = await links();
  try {
    // A dry run: everything found and said; nothing changes; a list is written.
    let lines = [];
    let totals = await run({ ...base, dryRun: true, log: (l) => lines.push(l) });
    let text = lines.join("\n");
    assert.deepEqual([totals.found, totals.linked, totals.maybe, totals.none], [4, 0, 1, 2], text);
    assert.match(text, /Step 1 of 5: the bank\n {2}1,024 active bhajans; 1 has a link \(kept\); 7 to look for/);
    assert.match(text, /Step 2 of 5: signing in to the site\n {2}not needed: a dry run changes nothing/);
    assert.match(text, / {2}Sri Sathya Sai Bhajans \(@SriSathyaSaiBhajans\): 6 videos; reading them\n {4}5 videos read/);
    assert.match(text, / {2}6 bhajan videos kept of 10\n {2}set aside: 1 Short, 2 sessions and long videos, 0 collections, 0 live or coming, 1 instrumentals, talks, stotrams and the like/);
    assert.match(text, /#655 Ananda Sagara Muralidhara\n {4}FOUND {6}"2490 - Ananda Sagara Muralidhara \| Sri Sathya Sai Bhajans" \(Sri Sathya Sai Bhajans, 4:10, 100% alike\) https:\/\/youtu\.be\/sssbAnanda1/);
    assert.match(text, /#1101 Radhey Govinda Krishna Murari\n {4}FOUND {6}"377 - Radhe Govinda Krishna Murari \| Radio Sai Bhajans"/, "Sri Sathya Sai Bhajans first");
    assert.match(text, /#994 Mathuradhipathey Nanda Mukunda\n {4}MAYBE {6}"Mathuradhipate Krishna Mukunda[^\n]*\n {15}not linked: a close title, not the same; check it by hand/);
    assert.match(text, /#1933 Govinda Bolo Gopala Bolo\n {4}NOT FOUND {2}no video with this title on the two channels/);
    assert.match(text, /#2240 Shiva Shambho Hara Hara Shambho\n {4}NOT FOUND/);
    assert.ok(!/#383 /.test(text), "a bhajan with a link is not looked for");
    assert.deepEqual(await links(), before);
    const csv = fs.readFileSync(totals.report, "utf8");
    assert.match(path.basename(totals.report), /^youtube-links-\d{8}-\d{4}-dry-run\.csv$/);
    assert.match(csv, /^﻿bhajan,title,result,video,channel,length,match %,link,note\r\n/);
    assert.match(csv, /\r\n655,Ananda Sagara Muralidhara,found,2490 - Ananda Sagara Muralidhara \| Sri Sathya Sai Bhajans,Sri Sathya Sai Bhajans,4:10,100,https:\/\/youtu\.be\/sssbAnanda1,dry run: not linked\r\n/);
    const read = yt.calls.length;
    assert.ok(read >= 5, "the channels, their pages and the videos' details");

    // The run: signs in, links the four found videos (only the link changes), says LINKED; the list read once.
    lines = [];
    totals = await run({ ...base, log: (l) => lines.push(l) });
    text = lines.join("\n");
    assert.equal(yt.calls.length, read, "the videos read a moment ago are used again");
    assert.deepEqual([totals.linked, totals.maybe, totals.none, totals.errors], [4, 1, 2, 0], text);
    assert.match(text, / {2}signed in as regular_admin; the site takes recording links/);
    assert.match(text, /#1201 Vanamali Vasudeva Jaganmohana Radha Ramana\n {4}FOUND {6}"Vanamali Vasudeva Jagan Mohana Radha Ramana[^\n]*\n {4}LINKED {5}https:\/\/youtu\.be\/pmlVanamal1/);
    const after = await links();
    assert.deepEqual(after, { ...before, 655: "https://youtu.be/sssbAnanda1", 1201: "https://youtu.be/pmlVanamal1", 993: "https://youtu.be/pmlMathura1", 1101: "https://youtu.be/sssbRadhe01" });
    const modified = await MasterBhajan.findAll({ where: { id: [655, 1201, 993, 1101] }, attributes: ["admin_modified"], raw: true });
    assert.ok(modified.every((b) => !b.admin_modified), "the bhajans are not marked as corrected");

    // Again: the linked ones keep their links and are not looked for; nothing changes.
    lines = [];
    totals = await run({ ...base, log: (l) => lines.push(l) });
    assert.deepEqual([totals.linked, totals.maybe, totals.none], [0, 1, 2]);
    assert.match(lines.join("\n"), / {2}1,024 active bhajans; 5 have a link \(kept\); 3 to look for/);
    assert.deepEqual(await links(), after);

    // What stops it, said plainly: a wrong key, a wrong password, no address.
    const stopped = (p) => p.then(() => "ran", (e) => e.message);
    assert.match(await stopped(run({ ...base, key: "wrong", refresh: true, dryRun: true, log: () => {} })), /^YouTube refused the key: check the YouTube Data API key \(YOUTUBE_API_KEY\)\.$/);
    assert.match(await stopped(run({ ...base, pass: "not-the-password", log: () => {} })), /^The site refused the username or password\.$/);
    assert.match(await stopped(run({ ...base, site: "", log: () => {} })), /^Give the site's address with --site/);
  } finally {
    await MasterBhajan.update({ recording_url: null }, { where: { id: [655, 1201, 993, 1101] } });
    await new Promise((resolve) => yt.server.close(resolve));
    await new Promise((resolve) => site.close(resolve));
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("the script's options: what it is told, or a plain word on what is wrong", () => {
  const { parseArgs } = require("../scripts/link-youtube-recordings");
  const opts = parseArgs(["--site", "https://example.org", "--dry-run", "--only", "37, 383", "--min-score", "0.95", "--limit", "20"]);
  assert.equal(opts.site, "https://example.org");
  assert.equal(opts.dryRun, true);
  assert.deepEqual([...opts.only], [37, 383]);
  assert.equal(opts.minScore, 0.95);
  assert.equal(opts.limit, 20);
  assert.throws(() => parseArgs(["--min-score", "0.5"]), /--min-score is a number from 0\.8 to 1\./);
  assert.throws(() => parseArgs(["--only", "abc"]), /--only takes bhajan numbers/);
  assert.throws(() => parseArgs(["--site"]), /--site needs a value/);
  assert.throws(() => parseArgs(["--what"]), /Unknown option --what/);
  // It runs with Node alone: nothing but Node's own modules and the matching beside it.
  const source = fs.readFileSync(path.join(__dirname, "../scripts/link-youtube-recordings.js"), "utf8");
  const required = [...source.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.deepEqual(required, ["node:fs", "node:os", "node:path", "node:readline", "./youtube-recordings/match"]);
  assert.ok(!/YOUTUBE_API_KEY[^\n]*console\.log|log\([^)]*ctx\.key/.test(source), "the key is never printed");
});
