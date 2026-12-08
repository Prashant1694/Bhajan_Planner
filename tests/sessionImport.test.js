// Import Sessions must never lose live data (audit P1.10): reading the text writes nothing,
// today's and future dates are refused, day/month vs month/day is never guessed, the admin
// confirms a preview, a backup is taken first, each session is one transaction, existing
// bhajans are only replaced when the admin says so, no session permissions are created, the
// page is for super admins only, and the request never re-runs the database start-up.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
let BhajanSubmission;
let SessionPermission;
let LiveStream;
let MasterBhajan;
let service;
let getLocalDateStr;
let backupDir;

const TODAY = "2026-11-30"; // fixed "today" for the parser checks
const pad = (n) => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const catalog = {
  byExactLowerTitle: new Map([["om sai ram", { id: 77, title: "Om Sai Ram", deity: "Sai", tempo: "Fast" }]]),
  byNormTitle: new Map([["omsairam", { id: 77, title: "Om Sai Ram", deity: "Sai", tempo: "Fast" }]])
};

// A plan as the app shares it on WhatsApp; heading: older shares said "BHAJAN PROGRAM" (2026-12-08).
function plan(dateText, bhajans, heading = "BHAJAN SESSION") {
  return [
    "*SRI SATHYA SAI SEVA ORGANISATION*",
    `*${heading} – ${dateText}*`,
    `Total Bhajans: ${bhajans.length}`,
    "--------------------------------------------------",
    "",
    ...bhajans.flatMap((b, i) => [
      `${i + 1}. [${b.deity}] ${b.title}`,
      `   Singer: ${b.singer}${b.partner ? ` (with ${b.partner})` : ""}`,
      `   Pitch: ${b.pitch || "5P"} | Tempo: Medium`,
      ""
    ]),
    "--------------------------------------------------",
    "Sai Ram to all Accompanists & Devotees"
  ].join("\n");
}

function parse(text, options = {}) {
  return service.parseSessionText(text, { today: TODAY, catalog, ...options });
}

const one = [{ deity: "Sai", title: "Om Sai Ram", singer: "Asha Rao" }];

function extractCsrf(html) {
  const meta = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = html.match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

function hidden(html, name) {
  const match = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  return match ? match[1] : null;
}

async function login(username, password) {
  const agent = request.agent(app);
  const page = await agent.get("/admin-login");
  const res = await agent
    .post("/admin-login")
    .type("form")
    .send({ username, password, _csrf: extractCsrf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: extractCsrf(dash.text) };
}

async function post(auth, fields) {
  return auth.agent
    .post("/admin/import-sessions")
    .type("form")
    .send({ _csrf: auth.csrf, ...fields });
}

function daysAgo(n) {
  return getLocalDateStr(new Date(Date.now() - n * 24 * 60 * 60 * 1000));
}

function textDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

function backupsNamed(prefix) {
  return fs.readdirSync(backupDir).filter((name) => name.startsWith(prefix));
}

test.before(async () => {
  await setupTestDb();
  backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-import-backups-"));
  process.env.BACKUP_DIR = backupDir;
  ({ app } = require("../app"));
  BhajanSubmission = require("../models/BhajanSubmission");
  SessionPermission = require("../models/SessionPermission");
  LiveStream = require("../models/LiveStream");
  MasterBhajan = require("../models/MasterBhajan");
  service = require("../services/sessionImportService");
  ({ getLocalDateStr } = require("../services/helpers"));
});

test.after(() => {
  delete process.env.BACKUP_DIR;
  fs.rmSync(backupDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- reading the text (no database)

test("today's and future sessions are refused; past ones are ready", () => {
  const sessions = parse(
    [plan("Nov 30, 2026", one), plan("Dec 3, 2026", one), plan("Nov 26, 2026", one)].join("\n\n")
  ).sessions;
  assert.equal(sessions[0].status, "error");
  assert.match(sessions[0].problems[0], /today's session/);
  assert.equal(sessions[1].status, "error");
  assert.match(sessions[1].problems[0], /in the future/);
  assert.equal(sessions[2].status, "ready");
  assert.equal(sessions[2].date, "2026-11-26");
});

test("dates that do not exist are rejected", () => {
  const sessions = parse([plan("31/02/2026", one), plan("2026-13-01", one)].join("\n\n")).sessions;
  assert.deepEqual(
    sessions.map((s) => s.status),
    ["error", "error"]
  );
  sessions.forEach((s) => assert.match(s.problems[0], /not a real date/));
});

test("day/month versus month/day is never guessed", () => {
  const alone = parse(plan("05/06/2026", one));
  assert.equal(alone.ambiguousDates, true);
  assert.equal(alone.sessions[0].status, "error");
  assert.match(alone.sessions[0].problems[0], /could be Friday, 5 June 2026 or Wednesday, 6 May 2026/);

  assert.equal(parse(plan("05/06/2026", one), { dateFormat: "dmy" }).sessions[0].date, "2026-06-05");
  assert.equal(parse(plan("05/06/2026", one), { dateFormat: "mdy" }).sessions[0].date, "2026-05-06");
  const wrongWay = parse(plan("13/05/2026", one), { dateFormat: "mdy" }).sessions[0];
  assert.equal(wrongWay.status, "error");
  assert.match(wrongWay.problems[0], /month\/day/);

  // Another date in the same text that can only be day/month settles it.
  const inferred = parse([plan("13/05/2026", one), plan("05/06/2026", one)].join("\n\n")).sessions;
  assert.deepEqual(
    inferred.map((s) => s.date),
    ["2026-05-13", "2026-06-05"]
  );

  // So does a weekday name on the date line.
  const thursday = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay() === 4;
  let sample = null;
  for (let a = 1; a <= 12 && !sample; a++) {
    for (let b = 1; b <= 12 && !sample; b++) {
      const dmy = `2026-${pad(b)}-${pad(a)}`;
      const mdy = `2026-${pad(a)}-${pad(b)}`;
      if (a !== b && dmy < TODAY && mdy < TODAY && thursday(dmy) !== thursday(mdy)) {
        sample = { text: `${pad(a)}/${pad(b)}/2026`, date: thursday(dmy) ? dmy : mdy };
      }
    }
  }
  assert.ok(sample);
  assert.equal(parse(plan(`Thursday, ${sample.text}`, one)).sessions[0].date, sample.date);
});

test("bhajans are read with singer, partner, pitch and the Master Bank link", () => {
  const [session] = parse(
    plan("Nov 26, 2026", [
      { deity: "Sai", title: "Om Sai Ram", singer: "Asha Rao", partner: "Meera Shah", pitch: "2P" },
      { deity: "Ganesha", title: "A Bhajan Not In The Bank", singer: "Ravi Iyer" }
    ])
  ).sessions;
  assert.equal(session.status, "ready");
  assert.equal(session.bhajans.length, 2);
  const [first, second] = session.bhajans;
  assert.equal(first.title, "Om Sai Ram");
  assert.equal(first.singer_name, "Asha Rao");
  assert.equal(first.partner_name, "Meera Shah");
  assert.equal(first.scale, "2P");
  assert.equal(first.master_id, 77);
  assert.equal(second.master_id, null);
  assert.equal(second.deity, "Ganesha");
});

test("a line holding only a date is not turned into an 'Untitled Bhajan'", () => {
  const [session] = parse(
    ["2026-10-22", "1) Nisarg – [Ganesha] Gajanana Hey Shubhanana – Scale: 2P", "2. Om Sai Ram — F#"].join("\n")
  ).sessions;
  assert.equal(session.date, "2026-10-22");
  assert.deepEqual(
    session.bhajans.map((b) => b.title),
    ["Gajanana Hey Shubhanana", "Om Sai Ram"]
  );
});

test("plans separated only by a date heading stay separate sessions", () => {
  const sessions = parse(
    ["Thursday, 22/10/2026", "1. Om Sai Ram", "2. Hari Om", "Thursday, 29/10/2026", "1. Govinda Gopala", "2. Jai Ganesha"].join("\n")
  ).sessions;
  assert.deepEqual(
    sessions.map((s) => [s.date, s.status, s.bhajans.map((b) => b.title)]),
    [
      ["2026-10-22", "ready", ["Om Sai Ram", "Hari Om"]],
      ["2026-10-29", "ready", ["Govinda Gopala", "Jai Ganesha"]]
    ],
    "the second week is not merged into the first (and its date not lost)"
  );
  // A remark that mentions a date, or the plan's link, does not start a session.
  const [only, ...rest] = parse(
    [
      "Thursday, 22/10/2026",
      "1. Om Sai Ram",
      "   Singer: Asha Rao (singing since 01/01/2020)",
      "2. Hari Om",
      "Live Plan: https://plan.example/plan?session_date=2026-10-29"
    ].join("\n")
  ).sessions;
  assert.equal(rest.length, 0);
  assert.deepEqual(only.bhajans.map((b) => b.title), ["Om Sai Ram", "Hari Om"]);
});

test("a share's heading starts a session, whether the new BHAJAN SESSION or the older BHAJAN PROGRAM", () => {
  const bare = (heading, dateText, title) => [`*${heading} – ${dateText}*`, `1. [Sai] ${title}`, "   Singer: Asha Rao", ""].join("\n");
  const sessions = parse([bare("BHAJAN PROGRAM", "Nov 19, 2026", "Om Sai Ram"), bare("BHAJAN SESSION", "Nov 26, 2026", "Hari Om")].join("\n")).sessions;
  assert.deepEqual(
    sessions.map((s) => [s.date, s.bhajans.map((b) => b.title)]),
    [
      ["2026-11-19", ["Om Sai Ram"]],
      ["2026-11-26", ["Hari Om"]]
    ]
  );
  assert.equal(parse(plan("Nov 26, 2026", one, "BHAJAN PROGRAM")).sessions[0].date, "2026-11-26", "an older share still reads");
});

test("a date line that starts with the date is not read as bhajan number 22", () => {
  for (const heading of ["22-10-2026 Thursday", "22.10.2026 (Thursday)", "2026-10-22 Thursday"]) {
    const [session] = parse([heading, "1. Om Sai Ram", "2. Hari Om"].join("\n")).sessions;
    assert.equal(session.date, "2026-10-22", heading);
    assert.deepEqual(session.bhajans.map((b) => [b.list_order, b.title]), [[1, "Om Sai Ram"], [2, "Hari Om"]], heading);
  }
});

test("the same date twice imports only the first copy", () => {
  const sessions = parse([plan("Nov 26, 2026", one), plan("26 Nov 2026", one)].join("\n\n")).sessions;
  assert.equal(sessions[0].status, "ready");
  assert.equal(sessions[1].status, "skipped");
});

// ---------------------------------------------------------------- the admin page

test("only super admins can open or post the import page", async () => {
  const regular = await login("regular_admin", "AdminPass#12345");
  assert.equal((await regular.agent.get("/admin/import-sessions")).status, 403);
  const res = await post(regular, { step: "preview", raw_text: plan(textDate(daysAgo(10)), one) });
  assert.equal(res.status, 403);

  const superAdmin = await login(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS);
  const page = await superAdmin.agent.get("/admin/import-sessions");
  assert.equal(page.status, 200);
  assert.match(page.text, /Preview the import/);
});

test("the preview writes nothing and does not re-run the database start-up", async () => {
  const live = await LiveStream.create({ status: "live", title: "Thursday live stream" });
  const before = await BhajanSubmission.count();
  const permissionsBefore = await SessionPermission.count();
  const auth = await login(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS);

  const res = await post(auth, { step: "preview", raw_text: plan(textDate(daysAgo(9)), one) });
  assert.equal(res.status, 200);
  assert.match(res.text, /Ready to import/);
  assert.ok(hidden(res.text, "fingerprint"));
  assert.equal(await BhajanSubmission.count(), before);
  assert.equal(await SessionPermission.count(), permissionsBefore);
  assert.equal(backupsNamed("before_import").length, 0);
  assert.equal((await LiveStream.findByPk(live.id)).status, "live", "start-up marks streams ended");
  await live.destroy();
});

test("confirming imports the previewed sessions after a backup, without opening submissions", async () => {
  const live = await LiveStream.create({ status: "live", title: "Thursday live stream" });
  const ganesha = await MasterBhajan.findOne({ where: { is_active: true, deity: "Ganesha" } });
  const date = daysAgo(16);
  const text = plan(textDate(date), [
    { deity: "Ganesha", title: ganesha.title, singer: "Import Singer One", partner: "Import Partner" },
    { deity: "Sai", title: "Bhajan Missing From The Bank", singer: "Import Singer Two" }
  ]);
  const permissionsBefore = await SessionPermission.count();
  const auth = await login(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS);

  const preview = await post(auth, { step: "preview", raw_text: text });
  const res = await post(auth, {
    step: "confirm",
    raw_text: text,
    date_format: "auto",
    fingerprint: hidden(preview.text, "fingerprint")
  });
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.match(res.text, /Import finished/);

  const rows = await BhajanSubmission.findAll({ where: { session_date: date }, order: [["list_order", "ASC"]], raw: true });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].title, ganesha.title);
  assert.equal(rows[0].master_id, ganesha.id);
  assert.equal(rows[0].partner_name, "Import Partner");
  assert.equal(rows[1].master_id, null);
  assert.equal(backupsNamed("before_import").length, 1, "a backup is taken first");
  assert.equal(await SessionPermission.count(), permissionsBefore, "no permission rows");
  assert.equal((await LiveStream.findByPk(live.id)).status, "live");
  await live.destroy();
});

test("a date that already has bhajans is kept unless the admin chooses to replace it", async () => {
  const date = daysAgo(23);
  await BhajanSubmission.create({
    session_date: date,
    singer_name: "Original Singer",
    title: "Original Bhajan",
    deity: "Sai"
  });
  const text = plan(textDate(date), one);
  const auth = await login(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS);

  const preview = await post(auth, { step: "preview", raw_text: text });
  assert.match(preview.text, /already has 1 bhajan saved/);
  assert.equal(hidden(preview.text, "replace_dates"), date);
  const fingerprint = hidden(preview.text, "fingerprint");

  const kept = await post(auth, { step: "confirm", raw_text: text, fingerprint });
  assert.equal(kept.status, 200);
  assert.match(kept.text, /Skipped: this date already has 1 bhajan/);
  let rows = await BhajanSubmission.findAll({ where: { session_date: date }, raw: true });
  assert.deepEqual(rows.map((r) => r.title), ["Original Bhajan"]);

  const replaced = await post(auth, {
    step: "confirm",
    raw_text: text,
    fingerprint,
    replace_existing: "1",
    replace_dates: date
  });
  assert.equal(replaced.status, 200);
  rows = await BhajanSubmission.findAll({ where: { session_date: date }, raw: true });
  assert.deepEqual(rows.map((r) => r.title), ["Om Sai Ram"]);
});

test("text that changed after the preview is not imported", async () => {
  const date = daysAgo(30);
  const auth = await login(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS);
  const preview = await post(auth, { step: "preview", raw_text: plan(textDate(date), one) });
  const changed = plan(textDate(date), [{ deity: "Sai", title: "Something Else", singer: "Asha Rao" }]);
  const res = await post(auth, {
    step: "confirm",
    raw_text: changed,
    fingerprint: hidden(preview.text, "fingerprint")
  });
  assert.equal(res.status, 409);
  assert.match(res.text, /changed since the preview/);
  assert.equal(await BhajanSubmission.count({ where: { session_date: date } }), 0);
});

test("today's session cannot be imported even with a confirm request", async () => {
  const today = getLocalDateStr();
  const text = plan(textDate(today), one);
  const auth = await login(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS);
  const preview = await post(auth, { step: "preview", raw_text: text });
  assert.match(preview.text, /still open for submissions/);
  assert.equal(hidden(preview.text, "fingerprint"), null, "no confirm button is offered");
  // A hand-made confirm request with the matching fingerprint is refused as well.
  const { fingerprint } = await service.previewSessionImport(text);
  const res = await post(auth, { step: "confirm", raw_text: text, fingerprint });
  assert.equal(res.status, 400);
  assert.match(res.text, /no session ready to import/);
  assert.equal(await BhajanSubmission.count({ where: { session_date: today } }), 0);
});

test("each session is one transaction: a failing one is rolled back, the others are kept, and the backup comes first", async () => {
  const okDate = daysAgo(37);
  const badDate = daysAgo(44);
  await BhajanSubmission.create({ session_date: badDate, singer_name: "Kept Singer", title: "Kept Bhajan", deity: "Sai" });
  const text = [plan(textDate(okDate), one), plan(textDate(badDate), one)].join("\n\n");
  const preview = await service.previewSessionImport(text, {});
  const realBulkCreate = BhajanSubmission.bulkCreate;
  BhajanSubmission.bulkCreate = async function (rows, options) {
    if (rows.some((r) => r.session_date === badDate)) throw new Error("simulated write failure");
    return realBulkCreate.call(this, rows, options);
  };
  let result;
  try {
    result = await service.commitSessionImport(text, { fingerprint: preview.fingerprint, replaceDates: [badDate] });
  } finally {
    BhajanSubmission.bulkCreate = realBulkCreate;
  }
  const status = Object.fromEntries(result.results.map((r) => [r.date, r.status]));
  assert.deepEqual([status[okDate], status[badDate]], ["imported", "failed"]);
  const kept = await BhajanSubmission.findAll({ where: { session_date: badDate }, raw: true });
  assert.deepEqual(kept.map((r) => r.title), ["Kept Bhajan"], "the failed session's replace was rolled back");
  assert.equal(await BhajanSubmission.count({ where: { session_date: okDate } }), 1);

  // The backup is the database as it was before the import began.
  const sqlite3 = require("sqlite3");
  const db = new sqlite3.Database(result.backupFile, sqlite3.OPEN_READONLY);
  const count = (d) => new Promise((resolve, reject) =>
    db.get("SELECT COUNT(*) AS n FROM bhajans_submitted_v2 WHERE session_date = ?", [d], (e, row) => (e ? reject(e) : resolve(row.n))));
  try {
    assert.equal(await count(okDate), 0, "nothing of the import is in the backup");
    assert.equal(await count(badDate), 1);
  } finally {
    await new Promise((resolve) => db.close(resolve));
  }
});
