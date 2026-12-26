// Phase 3 (reliability and the live stream) checks: each test names the audit task it proves.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const request = require("supertest");
const { generateVapidKeys } = require("./helpers/vapidKeys");
// web-push 4 is an ES module (its exports cannot be replaced): the tests swap the app's own push sender.
const pushSender = () => require("../services/notificationService").pushSender;
const { setupTestDb } = require("./setup");

// Push is configured for this file (P3.8): keys made for the run, before the app loads.
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
  const keys = generateVapidKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:test@example.com";
}

const ROOT = path.join(__dirname, "..");
let app;

function extractCsrf(html) {
  const meta = String(html).match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = String(html).match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

async function loginAs(username, password, ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username, password, _csrf: extractCsrf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: extractCsrf(dash.text) };
}

// Runs a short script in a separate Node process from the repository folder (it may require app.js:
// its process handlers then apply to that process only).
function runNode(script, env = {}) {
  const childEnv = { ...process.env, NODE_ENV: "test", ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  return spawnSync(process.execPath, ["-e", script], { cwd: ROOT, env: childEnv, encoding: "utf8", timeout: 60000 });
}

function jsonLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function freshDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
}

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

// ---------------------------------------------------------------------------------------------
// P3.1: crashes leave a reason and do not take the site down for good
// ---------------------------------------------------------------------------------------------

test("P3.1: an error logged under err, error, dbErr or reason keeps its message and stack", () => {
  const out = runNode(`
    const logger = require("./services/logger");
    for (const key of ["err", "error", "dbErr", "reason"]) logger.error({ [key]: new Error("boom-" + key) }, "failed");
    logger.error({ reason: "a plain reason" }, "rejected");
  `);
  assert.equal(out.status, 0, out.stderr);
  const lines = jsonLines(out.stdout);
  for (const key of ["err", "error", "dbErr", "reason"]) {
    const line = lines.find((l) => l[key] && l[key].message === `boom-${key}`);
    assert.ok(line, `no log line with ${key}.message (got ${out.stdout.slice(0, 400)})`);
    assert.match(line[key].stack, new RegExp(`Error: boom-${key}\\n\\s+at `));
  }
  assert.ok(lines.some((l) => l.reason === "a plain reason"), "a reason that is not an error is logged as it is");
});

test("P3.1: an unhandled promise rejection is logged with its stack and the app keeps running", () => {
  const dir = freshDir("p31-rejection");
  const out = runNode(
    `
    require("./app");
    Promise.reject(new Error("nobody-caught-this"));
    setTimeout(() => { console.log("STILL-RUNNING"); process.exit(0); }, 500);
  `,
    { DB_PATH: path.join(dir, "app.db") }
  );
  assert.equal(out.status, 0, `the process exited (${out.status}): ${out.stderr.slice(0, 400)}`);
  assert.match(out.stdout, /STILL-RUNNING/);
  const line = jsonLines(out.stdout).find((l) => l.err && l.err.message === "nobody-caught-this");
  assert.ok(line, "the rejection is logged");
  assert.equal(line.level, 50, "logged as an error, not as fatal");
  assert.match(line.err.stack, /nobody-caught-this\n\s+at /);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("P3.1: an uncaught exception exits with code 1 after logging it and leaving a crash note", () => {
  const dir = freshDir("p31-crash");
  const dbPath = path.join(dir, "app.db");
  const out = runNode(
    `
    require("./app");
    setTimeout(() => { throw new Error("crash-for-the-test"); }, 100);
  `,
    { DB_PATH: dbPath }
  );
  assert.equal(out.status, 1, `exit code ${out.status}: ${out.stderr.slice(0, 400)}`);
  const fatal = jsonLines(out.stdout).find((l) => l.level === 60);
  assert.ok(fatal, "a fatal log line");
  assert.equal(fatal.err.message, "crash-for-the-test");
  assert.match(fatal.err.stack, /crash-for-the-test\n\s+at /);
  const note = JSON.parse(fs.readFileSync(`${dbPath}.last-crash.json`, "utf8"));
  assert.equal(note.kind, "uncaught exception");
  assert.equal(note.message, "crash-for-the-test");
  assert.match(note.stack, /crash-for-the-test/);
  assert.ok(Date.now() - Date.parse(note.at) < 60000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("P3.1: the next start reports the crash note once (log and audit log) and removes it", async () => {
  const { writeCrashNote, reportPreviousCrash, notePath } = require("../services/crashReport");
  const AdminAuditLog = require("../models/AdminAuditLog");
  const file = writeCrashNote("uncaught exception", new Error("left-by-the-last-run"));
  assert.equal(file, notePath());
  assert.ok(fs.existsSync(file));
  const warnings = [];
  const note = await reportPreviousCrash({ warn: (obj, msg) => warnings.push({ obj, msg }) });
  assert.equal(note.message, "left-by-the-last-run");
  assert.equal(fs.existsSync(file), false, "the note is removed");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].msg, /ended in a crash/);
  const row = await AdminAuditLog.findOne({ where: { action: "SERVER_CRASH" }, order: [["id", "DESC"]] });
  assert.ok(row, "an audit row");
  assert.match(row.details, /left-by-the-last-run/);
  assert.equal(row.admin_name, "system (server)");
  assert.equal(await reportPreviousCrash(null), null, "nothing to report the second time");
});

test("P3.1/P3.10: Railway restarts the app whenever it exits, waits for a slow start and lets it shut down", () => {
  const railway = JSON.parse(fs.readFileSync(path.join(ROOT, "railway.json"), "utf8"));
  assert.equal(railway.deploy.restartPolicyType, "ALWAYS");
  assert.equal(railway.deploy.restartPolicyMaxRetries, undefined, "no limit on restarts");
  assert.ok(railway.deploy.healthcheckTimeout >= 120, "start-up (migrations, Master Bank sync) gets time");
  // One instance: SQLite on one volume, the in-memory rate limits and the live relay need it.
  assert.equal(railway.deploy.numReplicas, 1);
  // Railway's default is 0 s between SIGTERM and SIGKILL: the graceful shutdown never ran.
  assert.ok(railway.deploy.drainingSeconds >= 13, "the shutdown (12 s at most) fits");
  const appSource = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  const forceExit = appSource.match(/Graceful shutdown timed out[^\n]*\n[^\n]*\n\s*\},\s*(\d+)\)/);
  assert.ok(forceExit, "the shutdown has a force-exit timer");
  assert.ok(Number(forceExit[1]) < railway.deploy.drainingSeconds * 1000, "it gives up before Railway's SIGKILL");
});

// ---------------------------------------------------------------------------------------------
// P3.2: the Node runtime is pinned and the production install is clean
// ---------------------------------------------------------------------------------------------

test("P3.2: Node 22 everywhere, a clean production install, audits and dependency updates", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.engines.node, "22.x");
  assert.equal(fs.readFileSync(path.join(ROOT, ".nvmrc"), "utf8").trim(), "22");
  assert.match(process.versions.node, /^(22|24)\./, "tests run on Node 22 (and 24 in CI)");
  assert.match(pkg.dependencies.sqlite3, /^\^6\./, "sqlite3 6 (its build tools had the audit findings)");
  const railway = JSON.parse(fs.readFileSync(path.join(ROOT, "railway.json"), "utf8"));
  // Nixpacks' install step runs npm ci from the lockfile; the build step only removes the development tools.
  // (npm ci there failed: it deletes node_modules, where Nixpacks mounts its build cache.)
  assert.equal(railway.build.buildCommand, "npm prune --omit=dev");
  const ci = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /run: npm audit --omit=dev --audit-level=high/);
  const dependabot = fs.readFileSync(path.join(ROOT, ".github/dependabot.yml"), "utf8");
  const targets = [...dependabot.matchAll(/target-branch:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(targets.length >= 2 && targets.every((t) => t === "develop"), "updates go to develop, never main");
});

// ---------------------------------------------------------------------------------------------
// P3.10: deploy settings, logs and how long visitors' details are kept
// ---------------------------------------------------------------------------------------------

test("P3.10: logs are JSON unless pretty output is asked for; console lines become log entries in production", () => {
  const plain = runNode(`require("./services/logger").info("hello-json")`, { NODE_ENV: "development", LOG_PRETTY: undefined });
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(jsonLines(plain.stdout).some((l) => l.msg === "hello-json"), `JSON when not on a terminal: ${plain.stdout}`);

  const prod = runNode(
    `
    require("./services/logger");
    console.error("Failed to send the bulletin:", new Error("bridge-boom"));
    console.log("an info line");
    console.warn("a warning");
  `,
    { NODE_ENV: "production", LOG_CONSOLE: undefined, LOG_PRETTY: undefined }
  );
  assert.equal(prod.status, 0, prod.stderr);
  const lines = jsonLines(prod.stdout);
  const err = lines.find((l) => /Failed to send the bulletin/.test(l.msg || ""));
  assert.ok(err, `console.error became a log entry: ${prod.stdout.slice(0, 300)}`);
  assert.equal(err.level, 50);
  assert.match(err.msg, /bridge-boom\n\s+at /, "with the stack in the same entry");
  assert.equal(lines.find((l) => l.msg === "an info line").level, 30);
  assert.equal(lines.find((l) => l.msg === "a warning").level, 40);
  assert.equal(prod.stderr.trim(), "", "nothing left as plain lines");
});

test("P3.10: activity rows older than 30 days are deleted; newer ones keep their details; stale presence rows go", async () => {
  const sequelize = require("../config/database");
  const ActivityLog = require("../models/ActivityLog");
  const UserPresence = require("../models/UserPresence");
  const { applyRetention, ACTIVITY_DAYS } = require("../services/retentionService");
  assert.equal(ACTIVITY_DAYS, 30);
  const DAY = 24 * 60 * 60 * 1000;
  const base = { user_type: "user", username: "Guest User", action: "VIEW_PAGE", section: "General", page_url: "/", method: "GET" };
  const old = await ActivityLog.create({ ...base, session_id: "sess_retention_old", ip_address: "203.0.113.7", user_agent: "Old Browser" });
  const recent = await ActivityLog.create({ ...base, session_id: "sess_retention_new", ip_address: "203.0.113.8", user_agent: "New Browser" });
  await sequelize.query("UPDATE activity_logs SET created_at = :at WHERE id = :id", {
    replacements: { at: new Date(Date.now() - 31 * DAY), id: old.id }
  });
  await sequelize.query("UPDATE activity_logs SET created_at = :at WHERE id = :id", {
    replacements: { at: new Date(Date.now() - 29 * DAY), id: recent.id }
  });
  const gone = await UserPresence.create({ session_id: "sess_presence_gone", username: "Guest User", last_seen_at: new Date(Date.now() - 8 * DAY) });
  const here = await UserPresence.create({ session_id: "sess_presence_here", username: "Guest User", last_seen_at: new Date(Date.now() - 6 * DAY) });

  const result = await applyRetention();
  assert.ok(result.deleted >= 1);
  assert.equal(await ActivityLog.findByPk(old.id), null, "a row older than 30 days is deleted (decided 2026-11-30)");
  const recentAfter = await ActivityLog.findByPk(recent.id);
  assert.equal(recentAfter.ip_address, "203.0.113.8");
  assert.equal(recentAfter.user_agent, "New Browser");
  assert.equal(await UserPresence.findByPk(gone.id), null);
  assert.ok(await UserPresence.findByPk(here.id));
});

// ---------------------------------------------------------------------------------------------
// P3.7: error answers people and scripts can act on
// ---------------------------------------------------------------------------------------------

test("P3.7: an expired form token shows the app's page with a way back to the form; a script gets a code", async () => {
  const agent = request.agent(app).set("X-Forwarded-For", "10.37.0.1");
  await agent.get("/admin-login");
  const page = await agent
    .post("/admin-login")
    .set("Host", "bp.test")
    .set("Referer", "http://bp.test/admin-login")
    .type("form")
    .send({ username: "x", password: "y", _csrf: "expired-token" });
  assert.equal(page.status, 403);
  assert.match(page.headers["content-type"], /text\/html/);
  assert.match(page.text, /This page has expired/);
  assert.match(page.text, /Nothing was saved/);
  assert.match(page.text, /<a href="\/admin-login" data-no-shell="1" class="sd-btn sd-btn--primary" data-role="error-retry"[^>]*>Open the page again<\/a>/);
  assert.match(page.text, /<html/i, "a whole app page, not a line of text");
  const script = await agent.post("/api/singer/login").set("X-CSRF-Token", "expired").send({ singer_id: 1, pin: "1234" });
  assert.equal(script.status, 403);
  assert.equal(script.body.code, "csrf_expired");
  assert.match(script.body.error, /expired/);
});

test("P3.7: too large, not JSON, a bad upload, too many attempts: each answers in the caller's format", async () => {
  const big = await request(app)
    .post("/api/singer/login")
    .set("X-Forwarded-For", "10.37.0.2")
    .set("Content-Type", "application/json")
    .send(JSON.stringify({ pad: "x".repeat(300 * 1024) }));
  assert.equal(big.status, 413);
  assert.equal(big.body.code, "too_large");

  const { agent, csrf } = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.37.0.3");
  const upload = await agent
    .post("/admin/diwali/import/preview")
    .set("X-CSRF-Token", csrf)
    .set("Accept", "application/json")
    .attach("file", Buffer.alloc(11 * 1024 * 1024, 65), "huge.xlsx");
  assert.equal(upload.status, 413, upload.text.slice(0, 200));
  assert.equal(upload.body.code, "file_too_large");

  const { rateLimit } = require("../middleware/security");
  const limited = require("express")();
  limited.set("views", path.join(ROOT, "views"));
  limited.set("view engine", "ejs");
  limited.get("/page", rateLimit({ windowMs: 600000, max: 1, message: "Too many PDF downloads." }), (req, res) => res.send("ok"));
  assert.equal((await request(limited).get("/page")).status, 200);
  const blocked = await request(limited).get("/page").set("Accept", "text/html");
  assert.equal(blocked.status, 429);
  assert.match(blocked.text, /Too many attempts/);
  assert.match(blocked.text, /Too many PDF downloads\. You can try again in about 10 minutes\./);
  assert.doesNotMatch(blocked.text, /data-role="error-retry"/, "no Try again button that would only be refused again");
  assert.ok(Number(blocked.headers["retry-after"]) > 500);
  const blockedJson = await request(limited).get("/page").set("Accept", "application/json");
  assert.equal(blockedJson.body.error, "Too many PDF downloads.");
  assert.equal(blockedJson.body.code, "rate_limited");
  assert.ok(blockedJson.body.retryAfterSeconds > 500);
});

test("P3.7: a page that fails shows what failed and a reference, never the raw error", async (t) => {
  const Bulletin = require("../models/Bulletin");
  t.mock.method(Bulletin, "findAll", async () => {
    throw new Error("<img src=x onerror=alert(1)> SQLITE_IOERR /data/bhajans.db");
  });
  const res = await request(app).get("/bulletins").set("X-Forwarded-For", "10.37.0.4");
  assert.equal(res.status, 500);
  assert.match(res.text, /Could not load the bulletins/);
  assert.match(res.text, /reference [0-9a-f]{8}/);
  assert.doesNotMatch(res.text, /onerror|SQLITE_IOERR|bhajans\.db/, "the error itself stays in the log");
  assert.match(res.text, /<a href="\/bulletins" data-no-shell="1" class="sd-btn sd-btn--primary" data-role="error-retry"[^>]*>Try again<\/a>/);
  const json = await request(app).get("/bulletins").set("Accept", "application/json").set("X-Forwarded-For", "10.37.0.4");
  assert.equal(json.status, 500);
  assert.match(json.body.ref, /^[0-9a-f]{8}$/);
  assert.match(json.body.error, /Could not load the bulletins/);
  assert.doesNotMatch(JSON.stringify(json.body), /onerror|SQLITE_IOERR/);
});

test("P3.7: an admin script whose session ended gets 401 JSON; a page still goes to the sign-in page", async () => {
  const agent = request.agent(app).set("X-Forwarded-For", "10.37.0.6");
  const page = await agent.get("/admin-login");
  const csrf = extractCsrf(page.text);
  const signedOut = await agent.post("/admin/activity-logs/purge").set("X-CSRF-Token", csrf).set("Accept", "application/json");
  assert.equal(signedOut.status, 401);
  assert.equal(signedOut.body.code, "signed_out");
  const viaFetchBody = await agent
    .post("/admin/activity-logs/purge")
    .set("X-CSRF-Token", csrf)
    .set("Content-Type", "application/json")
    .send("{}");
  assert.equal(viaFetchBody.status, 401, "a JSON body marks a script too");
  assert.equal(viaFetchBody.body.code, "signed_out");
  const html = await agent.get("/admin");
  assert.equal(html.status, 302);
  assert.match(html.headers.location, /^\/admin-login(\?next=%2Fadmin[^&]*)?$/); // (the page asked for comes back after sign-in: P6.11)
});

test("P3.7: a missing page is the app's page; a missing API is JSON", async () => {
  const page = await request(app).get("/no-such-page-p37").set("Host", "bp.test").set("Referer", "http://bp.test/bulletins");
  assert.equal(page.status, 404);
  assert.match(page.text, /Page not found/);
  assert.match(page.text, /<a href="\/bulletins" data-no-shell="1" class="sd-btn" data-role="error-back"/);
  assert.match(page.text, /data-role="error-home"/);
  const errorPage = page.text.slice(page.text.indexOf("bp-error-page"));
  assert.doesNotMatch(errorPage.slice(0, 4000), /onclick=/, "no inline handlers on the error page");
  const api = await request(app).get("/api/no-such-api-p37");
  assert.equal(api.status, 404);
  assert.deepEqual(api.body, { success: false, error: "Not found.", code: "not_found" });
});

test("P3.7: the app shell shows an error page but never keeps it in its page cache", () => {
  const router = fs.readFileSync(path.join(ROOT, "public/js/app-shell-router.js"), "utf8");
  // Mounting a page: both writes depend on the answer's status.
  const mount = router.slice(router.indexOf("async function fetchAndMountFragment"), router.indexOf("function revalidateDetailRoute"));
  // (P4.2 narrowed it further: a fresh answer to a GET, not one a redirect led to; browser-checked. And since
  // 2026-12-26 not one asked for before a sign-in or a change: tests/iphoneReports.test.js.)
  assert.match(mount, /okAnswer = res\.ok && opts\.method === "GET";/);
  const mountWrites = [...mount.matchAll(/^(.*)fragmentCache\.set\(/gm)].map((m) => m[1].trim());
  assert.deepEqual(mountWrites, ["if (okAnswer && !redirectedAway && epoch === cacheEpoch)", "if (fresh && okAnswer && epoch === cacheEpoch)"]);
  // Revalidating and prefetching return before their write when the answer is not OK.
  const background = router.slice(router.indexOf("function revalidateDetailRoute"));
  for (const block of background.split(".then(async (res) => {").slice(1)) {
    const write = block.indexOf("fragmentCache.set(");
    if (write < 0) continue;
    assert.ok(block.indexOf("if (!res.ok) return;") >= 0 && block.indexOf("if (!res.ok) return;") < write);
  }
});

// ---------------------------------------------------------------------------------------------
// P3.9: a deleted notification is not sent again
// ---------------------------------------------------------------------------------------------

test("P3.9: a notification an admin deleted is never created or pushed again by the scheduler", async () => {
  const notificationService = require("../services/notificationService");
  const scheduler = require("../services/sessionScheduler");
  const Notification = require("../models/Notification");
  const NotificationTombstone = require("../models/NotificationTombstone");

  const first = await scheduler.triggerSchedulePublished("2026-12-10");
  assert.equal(first.created, true);
  const row = await Notification.findOne({ where: { event_key: "schedule_published:2026-12-10" } });
  assert.ok(row);

  // Through the admin page's delete (super admin), which also writes the audit row.
  const { agent, csrf } = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.39.0.1");
  const del = await agent
    .post(`/admin/notifications/${row.id}/delete`)
    .set("X-CSRF-Token", csrf)
    .set("Accept", "application/json");
  assert.equal(del.status, 200, del.text.slice(0, 200));
  assert.equal(await Notification.findByPk(row.id), null);
  const tomb = await NotificationTombstone.findByPk("schedule_published:2026-12-10");
  assert.ok(tomb, "the event key is kept");
  assert.match(tomb.title, /Schedule Published/);

  const again = await scheduler.triggerSchedulePublished("2026-12-10");
  assert.equal(again.created, false);
  assert.equal(await Notification.count({ where: { event_key: "schedule_published:2026-12-10" } }), 0, "not recreated");
  const direct = await notificationService.createAndBroadcast({
    type: "schedule_published",
    title: "x",
    body: "y",
    link: "/",
    eventKey: "schedule_published:2026-12-10"
  });
  assert.equal(direct.suppressed, true);
  assert.equal(direct.pushSummary, null, "nothing is pushed");

  // Another date is not affected.
  const other = await scheduler.triggerSchedulePublished("2026-12-17");
  assert.equal(other.created, true);
});

// ---------------------------------------------------------------------------------------------
// P3.8: pushes are sent after the answer, with a timeout, an expiry that fits, and counts
// ---------------------------------------------------------------------------------------------

async function pushSinger() {
  const Singer = require("../models/Singer");
  const [singer] = await Singer.findOrCreate({ where: { name: "P38 Push Singer" }, defaults: { gender: "Female" } });
  return singer.id;
}

function addDevice(singerId, name, endpoint) {
  const PushSubscription = require("../models/PushSubscription");
  const native = !endpoint.startsWith("in_app_");
  return PushSubscription.create({
    singer_id: singerId,
    device_id: `dev_p38_${name}`,
    endpoint,
    p256dh: native ? "B".padEnd(87, "x") : null,
    auth: native ? "authsecret-p38" : null,
    enabled: true
  });
}

test("P3.8: a notification answers at once; its pushes go out afterwards, with a timeout, and the history shows the counts", { timeout: 30000 }, async (t) => {
  t.after(() => require("../models/PushSubscription").destroy({ where: {} }));
  const notificationService = require("../services/notificationService");
  const PushSubscription = require("../models/PushSubscription");
  const Notification = require("../models/Notification");
  assert.equal(notificationService.isVapidConfigured(), true);
  await PushSubscription.destroy({ where: {} });
  const singerId = await pushSinger();
  const FCM = "https://fcm.googleapis.com/fcm/send/p38-";
  for (const name of ["ok", "gone", "refused", "stalled"]) await addDevice(singerId, name, `${FCM}${name}`);
  await addDevice(singerId, "inapp", "in_app_dev_p38_inapp");

  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const calls = [];
  t.mock.method(pushSender(), "sendNotification", async (sub, payload, options) => {
    calls.push({ endpoint: sub.endpoint, options });
    await gate;
    if (sub.endpoint.endsWith("ok")) return { statusCode: 201 };
    const err = new Error(sub.endpoint.endsWith("stalled") ? "socket hang up (timed out)" : "refused");
    if (sub.endpoint.endsWith("gone")) err.statusCode = 410;
    if (sub.endpoint.endsWith("refused")) err.statusCode = 403;
    throw err;
  });

  const result = await notificationService.createAndBroadcast({
    type: "custom",
    title: "P3.8 queued",
    body: "Sent after the answer",
    link: "/",
    eventKey: `p38:${Date.now()}`
  });
  // The call has returned although every send is still waiting at the gate.
  assert.equal(result.created, true);
  assert.equal(result.pushSummary.queued, true);
  assert.equal(result.pushSummary.total, 5);
  assert.equal(result.pushSummary.sent, 0);
  let row = await Notification.findByPk(result.notification.id);
  assert.equal(JSON.parse(row.metadata).delivery.total, 5);
  assert.equal(JSON.parse(row.metadata).delivery.finishedAt, undefined, "still sending");

  release();
  await notificationService.whenPushesSent();
  row = await Notification.findByPk(result.notification.id);
  const delivery = JSON.parse(row.metadata).delivery;
  assert.equal(delivery.sent, 1);
  assert.equal(delivery.gone, 2, "410 and 403: the address no longer works for us");
  assert.equal(delivery.failed, 1);
  assert.equal(delivery.inAppOnly, 1);
  assert.ok(delivery.finishedAt);
  assert.equal(calls.length, 4);
  for (const call of calls) assert.deepEqual(call.options, { TTL: 86400, urgency: "high", timeout: 10000 });

  // A dead or refused address leaves the device in the app only (its record and singer stay).
  for (const name of ["gone", "refused"]) {
    const device = await PushSubscription.findOne({ where: { device_id: `dev_p38_${name}` } });
    assert.ok(device, `${name}: kept`);
    assert.equal(device.endpoint, `in_app_dev_p38_${name}`);
    assert.equal(notificationService.isNativePushSubscription(device), false);
    assert.equal(device.singer_id, singerId);
  }
  const stalled = await PushSubscription.findOne({ where: { device_id: "dev_p38_stalled" } });
  assert.equal(stalled.endpoint, `${FCM}stalled`, "a failure that may pass is tried again next time");

  // The admin's history shows what happened.
  const { agent } = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.38.0.1");
  const page = await agent.get("/admin/notifications");
  assert.match(page.text, /Push: 1 of 5 sent · 1 failed · 2 expired \(in the app only now\) · 1 in the app only/);
});

test("P3.8: a submission reminder's push expires when the submission window closes", { timeout: 30000 }, async (t) => {
  t.after(() => require("../models/PushSubscription").destroy({ where: {} }));
  const notificationService = require("../services/notificationService");
  const scheduler = require("../services/sessionScheduler");
  const SessionPermission = require("../models/SessionPermission");
  const PushSubscription = require("../models/PushSubscription");
  const Notification = require("../models/Notification");
  await PushSubscription.destroy({ where: {} });
  await addDevice(await pushSinger(), "reminder", "https://fcm.googleapis.com/fcm/send/p38-reminder");
  // A special session on Saturday 9 January 2027; the window closes at midnight before it (IST).
  await SessionPermission.create({ date: "2027-01-09", type: "special", description: "P3.8 special" });
  const ttls = [];
  t.mock.method(pushSender(), "sendNotification", async (sub, payload, options) => {
    if (JSON.parse(payload).tag === "submission_deadline_reminder:2027-01-09") ttls.push(options.TTL);
    return { statusCode: 201 };
  });
  // Friday 8 January, 20:00 IST: four hours before the window closes.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-08T14:30:00Z") });
  try {
    await scheduler.runSchedulerCheck();
  } finally {
    t.mock.timers.reset();
  }
  await notificationService.whenPushesSent();
  assert.ok(await Notification.findOne({ where: { event_key: "submission_deadline_reminder:2027-01-09" } }));
  assert.deepEqual(ttls, [4 * 60 * 60], "kept by the push service only until the window closes");
});

test("P3.8: an expiry is never longer than a day, and a missing one is a day", { timeout: 30000 }, async (t) => {
  t.after(() => require("../models/PushSubscription").destroy({ where: {} }));
  const notificationService = require("../services/notificationService");
  const PushSubscription = require("../models/PushSubscription");
  await PushSubscription.destroy({ where: {} });
  await addDevice(await pushSinger(), "ttl", "https://fcm.googleapis.com/fcm/send/p38-ttl");
  const ttls = [];
  t.mock.method(pushSender(), "sendNotification", async (sub, payload, options) => {
    ttls.push(options.TTL);
    return { statusCode: 201 };
  });
  for (const ttlSeconds of [3 * 60 * 60, 7 * 24 * 60 * 60, undefined, -5]) {
    await notificationService.createAndBroadcast({ type: "custom", title: "t", body: "b", link: "/", eventKey: `p38ttl:${Math.random()}`, ttlSeconds });
  }
  await notificationService.whenPushesSent();
  assert.deepEqual(ttls, [10800, 86400, 86400, 86400]);
});

// ---------------------------------------------------------------------------------------------
// P3.6: publishing is consistent
// ---------------------------------------------------------------------------------------------

function withR2(t, { publicUrl = "https://pub-p36.r2.dev", send } = {}) {
  const audioStorage = require("../services/audioStorageService");
  const saved = {};
  const env = {
    CLOUDFLARE_R2_ACCOUNT_ID: "p36account",
    CLOUDFLARE_R2_ACCESS_KEY_ID: "p36key",
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: "p36secret",
    CLOUDFLARE_R2_BUCKET_NAME: "p36-bucket",
    CLOUDFLARE_R2_PUBLIC_URL: publicUrl
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (send) audioStorage.__setS3ClientForTest({ send });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    audioStorage.__setS3ClientForTest(null);
  });
}

test("P3.6: completing an upload twice is fine when the file is there; an upload R2 no longer has answers 409", async (t) => {
  const r2 = require("../services/r2UploadService");
  const heads = [];
  withR2(t, {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === "CompleteMultipartUploadCommand") {
        const err = new Error("The specified multipart upload does not exist.");
        err.name = "NoSuchUpload";
        throw err;
      }
      if (name === "HeadObjectCommand") {
        heads.push(cmd.input.Key);
        if (cmd.input.Key.endsWith("done.mp3")) return { ETag: '"etag-done"', ContentLength: 1234 };
        const err = new Error("Not Found");
        err.name = "NotFound";
        err.$metadata = { httpStatusCode: 404 };
        throw err;
      }
      throw new Error(`unexpected ${name}`);
    }
  });
  const parts = [{ PartNumber: 1, ETag: '"p1"' }];
  const done = await r2.completeUpload({ key: "recordings/2026-12-03/p36proj/done.mp3", uploadId: "up-1", parts }, {});
  assert.equal(done.alreadyCompleted, true);
  assert.equal(done.etag, '"etag-done"');
  assert.equal(done.publicUrl, "https://pub-p36.r2.dev/recordings/2026-12-03/p36proj/done.mp3");
  await assert.rejects(
    r2.completeUpload({ key: "recordings/2026-12-03/p36proj/lost.mp3", uploadId: "up-2", parts }, {}),
    (err) => err instanceof r2.UploadError && err.status === 409 && err.code === "no_such_upload" && /Start the upload again/.test(err.message)
  );
  assert.deepEqual(heads, ["recordings/2026-12-03/p36proj/done.mp3", "recordings/2026-12-03/p36proj/lost.mp3"]);
});

test("P3.6: a publish changes the recording and its timestamps together, or neither", async (t) => {
  const r2 = require("../services/r2UploadService");
  const SessionAudio = require("../models/SessionAudio");
  const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
  withR2(t);
  const first = await r2.publishSessionAudio(
    {
      session_date: "2026-12-31",
      title: "First master",
      storage_key: "recordings/2026-12-31/p36/final-master.mp3",
      duration_seconds: 600,
      timestamps: [
        { bhajan_title: "Ganesha Sharanam", singer_name: "A", start_seconds: 10 },
        { bhajan_title: "Sai Ram", singer_name: "B", start_seconds: 300 }
      ]
    },
    { canReplace: true }
  );
  const audioId = first.audio.id;
  const failing = t.mock.method(SessionAudioTimestamp, "bulkCreate", async () => {
    throw new Error("SQLITE_FULL: database or disk is full");
  });
  await assert.rejects(
    r2.publishSessionAudio(
      {
        session_date: "2026-12-31",
        title: "Second master",
        storage_key: "recordings/2026-12-31/p36/final-master-2.mp3",
        duration_seconds: 700,
        timestamps: [{ bhajan_title: "Govinda", singer_name: "C", start_seconds: 20 }]
      },
      { canReplace: true }
    ),
    /SQLITE_FULL/
  );
  assert.equal(failing.mock.callCount(), 1);
  const audio = await SessionAudio.findByPk(audioId);
  assert.equal(audio.title, "First master", "the row is as it was");
  assert.equal(audio.storage_key, "recordings/2026-12-31/p36/final-master.mp3");
  const rows = await SessionAudioTimestamp.findAll({ where: { session_audio_id: audioId }, order: [["start_seconds", "ASC"]] });
  assert.deepEqual(rows.map((r) => r.bhajan_title), ["Ganesha Sharanam", "Sai Ram"], "the old timestamps are still there");
});

test("P3.6: a retried publish notifies nobody again; without the public address publishing is refused", async (t) => {
  const r2 = require("../services/r2UploadService");
  const Notification = require("../models/Notification");
  await require("../models/PushSubscription").destroy({ where: {} });
  t.mock.method(pushSender(), "sendNotification", async () => ({ statusCode: 201 }));
  withR2(t);
  const input = {
    session_date: "2026-12-24",
    title: "Christmas Eve bhajans",
    storage_key: "recordings/2026-12-24/p36/final-master.mp3",
    duration_seconds: 900,
    file_size_bytes: 5000000,
    notify_devotees: true
  };
  const first = await r2.publishSessionAudio(input, {});
  assert.equal(first.idempotentRetry, false);
  const retry = await r2.publishSessionAudio(input, {});
  assert.equal(retry.idempotentRetry, true);
  const sent = await Notification.count({ where: { type: "session_audio_published" } });
  assert.equal(sent, 1, "one notification for one recording");

  // No public address: no "https://recordings/..." link that never worked.
  t.mock.method(process, "emitWarning", () => {});
  delete process.env.CLOUDFLARE_R2_PUBLIC_URL;
  const audioStorage = require("../services/audioStorageService");
  assert.equal(audioStorage.getPublicUrlForKey("recordings/2026-12-25/p36/final-master.mp3"), "");
  await assert.rejects(
    r2.publishSessionAudio({ ...input, session_date: "2026-12-25", storage_key: "recordings/2026-12-25/p36/final-master.mp3" }, {}),
    (err) => err.status === 503 && err.code === "no_public_url" && /CLOUDFLARE_R2_PUBLIC_URL/.test(err.message)
  );
  assert.equal(await require("../models/SessionAudio").count({ where: { session_date: "2026-12-25" } }), 0);
});

test("P3.6: the recordings list reads the whole bucket, newest first", async (t) => {
  const audioStorage = require("../services/audioStorageService");
  const pages = [];
  const keyAt = (i) => `recordings/2026-${String((i % 12) + 1).padStart(2, "0")}-01/p36/file-${String(i).padStart(4, "0")}.mp3`;
  withR2(t, {
    send: async (cmd) => {
      assert.equal(cmd.constructor.name, "ListObjectsV2Command");
      const start = cmd.input.ContinuationToken ? Number(cmd.input.ContinuationToken) : 0;
      pages.push(start);
      const end = Math.min(start + cmd.input.MaxKeys, 2500);
      const Contents = [];
      for (let i = start; i < end; i++) Contents.push({ Key: keyAt(i), Size: 1024, LastModified: new Date(Date.UTC(2026, 0, 1) + i * 60000) });
      return { Contents, IsTruncated: end < 2500, NextContinuationToken: end < 2500 ? String(end) : undefined };
    }
  });
  const listed = await audioStorage.listR2AudioFiles();
  assert.deepEqual(pages, [0, 1000, 2000], "every page");
  assert.equal(listed.files.length, 500, "the newest 500");
  assert.equal(listed.files[0].key, keyAt(2499), "the newest first (it was on the last page)");
});

test("P3.6: one recording per session date", async () => {
  const sequelize = require("../config/database");
  const SessionAudio = require("../models/SessionAudio");
  const { ensureSessionAudioUniqueDate } = require("../services/databaseInitializer");
  const indexes = async () => (await sequelize.query("PRAGMA index_list(session_audios)"))[0];
  assert.ok((await indexes()).some((i) => i.name === "idx_session_audios_date_unique" && i.unique === 1), "made at start-up");
  await SessionAudio.create({ session_date: "2026-11-05", title: "One", audio_url: "/audio/one.mp3" });
  await assert.rejects(SessionAudio.create({ session_date: "2026-11-05", title: "Two", audio_url: "/audio/two.mp3" }), /SequelizeUniqueConstraintError|UNIQUE/);

  // A database that already has two rows for a date keeps working; the index waits.
  await sequelize.query("DROP INDEX idx_session_audios_date_unique");
  await SessionAudio.create({ session_date: "2026-11-05", title: "Two", audio_url: "/audio/two.mp3" });
  assert.equal(await ensureSessionAudioUniqueDate(), false);
  assert.ok(!(await indexes()).some((i) => i.name === "idx_session_audios_date_unique"));
  await SessionAudio.destroy({ where: { session_date: "2026-11-05", title: "Two" } });
  assert.equal(await ensureSessionAudioUniqueDate(), true);
  assert.ok((await indexes()).some((i) => i.name === "idx_session_audios_date_unique" && i.unique === 1));
});

// ---------------------------------------------------------------------------------------------
// P3.3: a short outage or a redeploy does not end the broadcast (the relay's side)
// ---------------------------------------------------------------------------------------------

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A relay of its own (the live stream service is one per process): a plain HTTP server with the ingest
// socket attached, and the stream's timings shortened where a test says so.
async function relay(t, timing = {}) {
  const http = require("node:http");
  const live = require("../services/liveStreamService");
  const saved = live.__relayTimingForTest();
  live.__setRelayTimingForTest(timing);
  const server = http.createServer((req, res) => res.end("ok"));
  live.attachLiveStreamWebSocket(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    live.shutdownLiveStream();
    live.__setRelayTimingForTest(saved);
    await new Promise((resolve) => server.close(resolve));
  });
  const connect = (token) =>
    new Promise((resolve) => {
      const WebSocket = require("ws");
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live-stream/ingest?token=${encodeURIComponent(token)}`);
      ws.on("error", () => {});
      // A refused token opens first and is closed at once (4401): wait a moment before calling it open.
      let closedWith = null;
      ws.once("close", (code) => {
        closedWith = code;
        resolve({ ws, opened: false, code });
      });
      ws.once("open", () => setTimeout(() => closedWith === null && resolve({ ws, opened: true }), 150));
    });
  return { live, connect };
}

test("P3.3: the relay's timings: 120 s grace, a minute to connect, 15 min to resume", () => {
  const timing = require("../services/liveStreamService").__relayTimingForTest();
  assert.equal(timing.graceMs, 120000);
  assert.equal(timing.connectDeadlineMs, 60000);
  assert.equal(timing.resumeWindowMs, 15 * 60000);
});

test("P3.3: a dropped broadcaster has the grace period to come back; after it the stream ends as lost", { timeout: 20000 }, async (t) => {
  const LiveStream = require("../models/LiveStream");
  const { live, connect } = await relay(t, { graceMs: 400 });
  const { ingestToken, stream } = await live.startStream({ title: "P3.3 grace" });
  const first = await connect(ingestToken);
  assert.equal(first.opened, true);
  first.ws.terminate();
  await wait(150);
  assert.equal(live.getPublicState().isLive, true, "still live: waiting for the studio");
  assert.equal(live.getPublicState().sourceState, "waiting");
  const back = await connect(ingestToken);
  assert.equal(back.opened, true, "the same token reconnects within the grace period");
  await wait(600);
  assert.equal(live.getPublicState().isLive, true, "a reconnect cancels the grace timer");
  back.ws.terminate();
  await wait(700);
  assert.equal(live.getPublicState().isLive, false);
  const row = await LiveStream.findByPk(stream.streamId);
  assert.equal(row.status, "offline");
  assert.equal(row.end_reason, "broadcaster_lost");
});

test("P3.3: a token that is not the live stream's gets a 4401 close, not a bare refusal", { timeout: 20000 }, async (t) => {
  const { live, connect } = await relay(t);
  const none = await connect("0".repeat(64));
  assert.deepEqual([none.opened, none.code], [false, 4401], "no stream live");
  const { ingestToken } = await live.startStream({ title: "P3.3 4401" });
  const wrong = await connect("f".repeat(64));
  assert.deepEqual([wrong.opened, wrong.code], [false, 4401], "another stream's token");
  const right = await connect(ingestToken);
  assert.equal(right.opened, true);
  right.ws.terminate();
});

test("P3.3: after a restart of the app the studio resumes the same stream, with a new token and no second notification", { timeout: 30000 }, async (t) => {
  const LiveStream = require("../models/LiveStream");
  const Notification = require("../models/Notification");
  const { live, connect } = await relay(t);
  const { agent, csrf } = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.33.0.1");
  const started = await agent
    .post("/api/admin/live-stream/start")
    .set("X-CSRF-Token", csrf)
    .send({ title: "P3.3 resume", bitrate_kbps: 192, access_mode: "public", notify_devotees: true });
  assert.equal(started.status, 200);
  const oldToken = started.body.ingestToken;
  const streamId = started.body.stream.streamId;
  await live.updateNowSinging({ title: "Om Namah Shivaya", singerName: "P3.3 Singer" });
  const announced = await Notification.count({ where: { type: "live_stream" } });
  const rows = await LiveStream.count();

  // The app restarts: the relay forgets the stream; start-up marks the row as cut by the restart.
  live.shutdownLiveStream();
  await LiveStream.update({ status: "offline", ended_at: new Date(), end_reason: "restart", updated_at: new Date() }, { where: { status: "live" } });
  const { connect: connectAgain } = await relay(t);
  const refused = await connectAgain(oldToken);
  assert.deepEqual([refused.opened, refused.code], [false, 4401], "the studio is told to resume");

  const resumed = await agent
    .post("/api/admin/live-stream/start")
    .set("X-CSRF-Token", csrf)
    .send({ resume_token: oldToken, notify_devotees: true });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.body.resumed, true);
  assert.equal(resumed.body.stream.streamId, streamId, "the same stream");
  assert.equal(resumed.body.stream.title, "P3.3 resume");
  assert.equal(resumed.body.stream.bitrateKbps, 192);
  assert.equal(resumed.body.stream.nowSinging.title, "Om Namah Shivaya", "now singing is kept");
  assert.notEqual(resumed.body.ingestToken, oldToken, "a new token");
  assert.equal(await Notification.count({ where: { type: "live_stream" } }), announced, "no second notification");
  assert.equal(await LiveStream.count(), rows, "no new stream row");
  const row = await LiveStream.findByPk(streamId);
  assert.equal(row.status, "live");
  assert.equal(row.end_reason, null);

  const again = await connectAgain(resumed.body.ingestToken);
  assert.equal(again.opened, true);
  again.ws.terminate();
  const old = await connectAgain(oldToken);
  assert.equal(old.code, 4401, "the old token no longer works");
  void connect;
});

test("P3.3: no resume of a stream an admin stopped, one that ended long ago, or while another is live", { timeout: 20000 }, async (t) => {
  const LiveStream = require("../models/LiveStream");
  const { live } = await relay(t);
  const refusal = (token) =>
    live.startStream({ resumeToken: token }).then(
      () => null,
      (err) => [err.status, err.code]
    );

  const stopped = await live.startStream({ title: "P3.3 stopped" });
  await live.stopStream();
  assert.deepEqual(await refusal(stopped.ingestToken), [410, "stream_ended"]);

  const old = await live.startStream({ title: "P3.3 old" });
  live.shutdownLiveStream();
  await LiveStream.update(
    { status: "offline", ended_at: new Date(Date.now() - 16 * 60000), end_reason: "restart" },
    { where: { id: old.stream.streamId } }
  );
  assert.deepEqual(await refusal(old.ingestToken), [410, "stream_ended"], "past the 15 minutes");

  const cut = await live.startStream({ title: "P3.3 cut" });
  live.shutdownLiveStream();
  await LiveStream.update({ status: "offline", ended_at: new Date(), end_reason: "restart" }, { where: { id: cut.stream.streamId } });
  await live.startStream({ title: "P3.3 newer" });
  assert.deepEqual(await refusal(cut.ingestToken), [409, "another_stream_live"]);
  assert.equal(live.getPublicState().title, "P3.3 newer", "the live stream is untouched");
  assert.deepEqual(await refusal("a".repeat(64)), [409, "another_stream_live"]);
  await live.stopStream();
  assert.deepEqual(await refusal("a".repeat(64)), [410, "stream_ended"], "an unknown token");
});

test("P3.3: a stream whose studio never connects ends after the connect deadline", { timeout: 20000 }, async (t) => {
  const LiveStream = require("../models/LiveStream");
  const { live, connect } = await relay(t, { connectDeadlineMs: 300 });
  const never = await live.startStream({ title: "P3.3 never" });
  await wait(600);
  assert.equal(live.getPublicState().isLive, false, "no more 'live (waiting)' forever");
  assert.equal((await LiveStream.findByPk(never.stream.streamId)).end_reason, "no_broadcaster");

  const connected = await live.startStream({ title: "P3.3 connected" });
  const sock = await connect(connected.ingestToken);
  assert.equal(sock.opened, true);
  await wait(600);
  assert.equal(live.getPublicState().isLive, true, "a studio that connected in time keeps it");
  sock.ws.terminate();
});

test("P3.3: start and stop take turns; a timer of an earlier stream never ends a newer one", { timeout: 20000 }, async (t) => {
  const LiveStream = require("../models/LiveStream");
  const { live, connect } = await relay(t, { graceMs: 300 });
  const [one, two] = await Promise.all([live.startStream({ title: "P3.3 one" }), live.startStream({ title: "P3.3 two" })]);
  assert.equal(live.getPublicState().title, "P3.3 two");
  assert.equal((await LiveStream.findByPk(one.stream.streamId)).end_reason, "replaced");
  assert.equal((await LiveStream.findByPk(two.stream.streamId)).status, "live");

  // The first stream's broadcaster drops (its grace timer starts), then a new stream starts at once.
  const sock = await connect(two.ingestToken);
  sock.ws.terminate();
  await wait(50);
  const three = await live.startStream({ title: "P3.3 three" });
  const sock3 = await connect(three.ingestToken);
  await wait(600);
  assert.equal(live.getPublicState().isLive, true, "the old grace timer did not end it");
  assert.equal(live.getPublicState().title, "P3.3 three");

  // A stop sent while a start is under way ends after it, so nothing is left live.
  const starting = live.startStream({ title: "P3.3 four" });
  const stopping = live.stopStream();
  await Promise.all([starting, stopping]);
  assert.equal(live.getPublicState().isLive, false);
  sock3.ws.terminate();
});

// ---------------------------------------------------------------------------------------------
// P3.4: listener fan-out has limits
// ---------------------------------------------------------------------------------------------

// A listener's connection: what it was sent, whether it ended or was destroyed, how much waits in it.
function fakeListener() {
  const { EventEmitter } = require("node:events");
  const res = new EventEmitter();
  res.chunks = [];
  res.writableLength = 0;
  res.writableEnded = false;
  res.destroyed = false;
  res.write = (chunk) => {
    res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
  };
  res.destroy = () => {
    res.destroyed = true;
  };
  res.setHeader = () => {};
  res.text = () => Buffer.concat(res.chunks).toString("latin1");
  const req = new EventEmitter();
  return { req, res };
}

// MP3-looking audio: frames that start with a sync word, so the relay finds frame boundaries.
function frames(count, fill) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(60, fill + i));
  return Buffer.concat(out);
}

test("P3.4: listeners joining and leaving send one status event per second, not one each", { timeout: 20000 }, async (t) => {
  const { live } = await relay(t, { statusEventMinMs: 300 });
  await live.startStream({ title: "P3.4 status" });
  const watcher = fakeListener();
  live.addSseClient(watcher.req, watcher.res, { address: "198.51.100.40" });
  const before = (watcher.res.text().match(/event: status/g) || []).length;
  await wait(350);
  const joined = [];
  for (let i = 0; i < 20; i++) {
    const l = fakeListener();
    live.addAudioListener(l.req, l.res, { address: `198.51.100.${50 + i}` });
    joined.push(l);
  }
  for (const l of joined.slice(0, 10)) l.res.emit("close");
  const right = (watcher.res.text().match(/event: status/g) || []).length;
  assert.equal(right - before, 1, "the first change at once");
  await wait(400);
  const later = (watcher.res.text().match(/event: status/g) || []).length;
  assert.equal(later - before, 2, "the other 29 changes in one event");
  assert.match(watcher.res.text().split("event: status").pop(), /"listenerCount":10/);
});

test("P3.4: a connection that cannot keep up is dropped: event clients at 64 KB, listeners after 5 s", { timeout: 20000 }, async (t) => {
  const { live } = await relay(t, { slowListenerMs: 200 });
  await live.startStream({ title: "P3.4 slow" });
  const slowEvents = fakeListener();
  live.addSseClient(slowEvents.req, slowEvents.res, { address: "198.51.100.60" });
  slowEvents.res.writableLength = 70 * 1024;
  await live.updateNowSinging({ title: "Govinda" });
  assert.equal(slowEvents.res.destroyed, true, "the event client with 70 KB waiting");

  const slow = fakeListener();
  const fine = fakeListener();
  live.addAudioListener(slow.req, slow.res, { address: "198.51.100.61" });
  live.addAudioListener(fine.req, fine.res, { address: "198.51.100.62" });
  slow.res.writableLength = 200 * 1024;
  live.broadcastAudioChunk(frames(2, 1));
  assert.equal(slow.res.destroyed, false, "skipped at first");
  assert.equal(slow.res.chunks.length, 0, "nothing more is queued for it");
  await wait(250);
  live.broadcastAudioChunk(frames(2, 3));
  assert.equal(slow.res.destroyed, true, "dropped once it lasted");
  assert.equal(fine.res.chunks.length, 2, "the others get every chunk");
  assert.equal(live.getPublicState().listenerCount, 1);
});

test("P3.4: listeners are capped in all and per address; over the cap the answer is 503", { timeout: 20000 }, async (t) => {
  const { live } = await relay(t);
  await live.startStream({ title: "P3.4 caps" });
  const saved = { ...live.LISTENER_CAPS };
  t.after(() => Object.assign(live.LISTENER_CAPS, saved));
  assert.deepEqual(saved, { audio: 1000, audioPerAddress: 100, events: 3000, eventsPerAddress: 200 });
  Object.assign(live.LISTENER_CAPS, { audioPerAddress: 2, eventsPerAddress: 1, audio: 3 });
  const a1 = fakeListener();
  const a2 = fakeListener();
  live.addAudioListener(a1.req, a1.res, { address: "203.0.113.70" });
  live.addAudioListener(a2.req, a2.res, { address: "203.0.113.70" });
  assert.equal(live.canAccept("audio", "203.0.113.70"), false, "that address is full");
  assert.equal(live.canAccept("audio", "203.0.113.71"), true, "another address is not");
  const res = await request(app).get("/api/live-stream/audio").set("X-Forwarded-For", "203.0.113.70");
  assert.equal(res.status, 503);
  assert.equal(res.headers["retry-after"], "30");
  assert.equal(res.body.code, "too_many_listeners");
  a1.res.emit("close");
  assert.equal(live.canAccept("audio", "203.0.113.70"), true, "a place is free again");
  const b = fakeListener();
  live.addAudioListener(b.req, b.res, { address: "203.0.113.72" });
  live.addAudioListener(fakeListener().req, fakeListener().res, { address: "203.0.113.73" });
  assert.equal(live.canAccept("audio", "203.0.113.74"), false, "the total is full");

  const e1 = fakeListener();
  live.addSseClient(e1.req, e1.res, { address: "203.0.113.80" });
  const events = await request(app).get("/api/live-stream/events").set("X-Forwarded-For", "203.0.113.80");
  assert.equal(events.status, 503);
});

test("P3.4: an audio answer ends before Railway's 15 minutes, at a frame, and the player continues from that byte", { timeout: 20000 }, async (t) => {
  const { live } = await relay(t, { audioResponseMaxMs: 100 });
  await live.startStream({ title: "P3.4 cut" });
  const first = fakeListener();
  live.addAudioListener(first.req, first.res, { address: "198.51.100.90", lid: "player-p34-abc" });
  const sent = [];
  const push = (buf) => {
    sent.push(buf);
    live.broadcastAudioChunk(buf);
  };
  push(frames(3, 10));
  await wait(150);
  // The next chunk starts in the middle of a frame: the answer ends where the next frame starts.
  const tail = Buffer.alloc(25, 7);
  push(Buffer.concat([tail, frames(2, 20)]));
  assert.equal(first.res.writableEnded, true, "ended in time");
  assert.equal(Buffer.concat(first.res.chunks.slice(-1)).length, 25, "its last bytes end the frame it was in");

  const next = fakeListener();
  live.addAudioListener(next.req, next.res, { address: "198.51.100.90", lid: "player-p34-abc" });
  push(frames(1, 30));
  const heard = Buffer.concat([...first.res.chunks, ...next.res.chunks]);
  assert.ok(heard.equals(Buffer.concat(sent)), "every byte once: nothing lost, nothing repeated");

  // A listener without the id (or an unknown one) starts with the burst, at a frame.
  const other = fakeListener();
  live.addAudioListener(other.req, other.res, { address: "198.51.100.91", lid: "someone-else-1" });
  assert.equal(other.res.chunks[0][0], 0xff);
  assert.equal(other.res.chunks[0][1] & 0xe0, 0xe0);
});

test("P3.4: the event stream also ends before 15 minutes and tells the browser to reconnect in 2 s", { timeout: 20000 }, async (t) => {
  const { live } = await relay(t, { eventsResponseMaxMs: 60, ssePingMs: 40 });
  const client = fakeListener();
  live.addSseClient(client.req, client.res, { address: "198.51.100.95" });
  assert.match(client.res.text(), /^retry: 2000\n/);
  await wait(200);
  assert.equal(client.res.writableEnded, true);
});

test("P3.4: new listeners share one prepared burst until the next chunk", { timeout: 20000 }, async (t) => {
  const { live } = await relay(t);
  await live.startStream({ title: "P3.4 burst" });
  live.broadcastAudioChunk(frames(4, 40));
  const a = fakeListener();
  const b = fakeListener();
  live.addAudioListener(a.req, a.res, { address: "198.51.100.96" });
  live.addAudioListener(b.req, b.res, { address: "198.51.100.97" });
  assert.equal(a.res.chunks[0], b.res.chunks[0], "the same buffer, not a second copy");
  live.broadcastAudioChunk(frames(1, 50));
  const c = fakeListener();
  live.addAudioListener(c.req, c.res, { address: "198.51.100.98" });
  assert.notEqual(c.res.chunks[0], a.res.chunks[0], "rebuilt after a new chunk");
  assert.equal(c.res.chunks[0].length, a.res.chunks[0].length + 64);
});

test("P3.4: the live dot pulses with opacity and transform only (no repaint every frame)", () => {
  const css = fs.readFileSync(path.join(ROOT, "public/css/live-stream.css"), "utf8");
  const keyframes = css.match(/@keyframes bpLiveDotPulse \{([\s\S]*?)\n\}/);
  assert.ok(keyframes);
  const props = [...keyframes[1].matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
  assert.ok(props.length > 0);
  for (const prop of props) assert.ok(["opacity", "transform"].includes(prop), `animates ${prop}`);
});

test("P3.4: the player continues at the right byte after the burst buffer has moved on", { timeout: 20000 }, async (t) => {
  const { live } = await relay(t, { audioResponseMaxMs: 100 });
  await live.startStream({ title: "P3.4 rolled" });
  const first = fakeListener();
  live.addAudioListener(first.req, first.res, { address: "198.51.100.92", lid: "player-p34-rolled" });
  const sent = [];
  const push = (buf) => {
    sent.push(buf);
    live.broadcastAudioChunk(buf);
  };
  // More than the 160 KB burst in chunks of about 19 KB: the oldest chunks have left the buffer.
  for (let i = 0; i < 10; i++) push(frames(300, i));
  await wait(150);
  push(Buffer.concat([Buffer.alloc(40, 99), frames(300, 50)])); // the cut, inside this chunk
  assert.equal(first.res.writableEnded, true);
  push(frames(300, 60)); // and a moment of audio before the player is back
  const next = fakeListener();
  live.addAudioListener(next.req, next.res, { address: "198.51.100.92", lid: "player-p34-rolled" });
  const heard = Buffer.concat([...first.res.chunks, ...next.res.chunks]);
  assert.ok(heard.equals(Buffer.concat(sent)), "every byte once, after the buffer moved on");

  // A player that comes back after its byte has left the buffer starts with the newest burst, at a frame.
  const late = fakeListener();
  live.addAudioListener(late.req, late.res, { address: "198.51.100.93", lid: "player-p34-late1" });
  assert.equal(late.res.chunks[0][0], 0xff);
});
