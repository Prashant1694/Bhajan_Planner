// Phase 3 (reliability and the live stream) checks: each test names the audit task it proves.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const request = require("supertest");
const { setupTestDb } = require("./setup");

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

test("P3.10: visitors' IP address and browser are cleared after 30 days; stale presence rows go", async () => {
  const sequelize = require("../config/database");
  const ActivityLog = require("../models/ActivityLog");
  const UserPresence = require("../models/UserPresence");
  const { applyRetention, ACTIVITY_DETAILS_DAYS } = require("../services/retentionService");
  assert.equal(ACTIVITY_DETAILS_DAYS, 30);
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
  assert.ok(result.cleared >= 1);
  const oldAfter = await ActivityLog.findByPk(old.id);
  assert.ok(oldAfter, "the row itself stays (analytics still count it)");
  assert.equal(oldAfter.ip_address, null);
  assert.equal(oldAfter.user_agent, null);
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
  assert.match(page.text, /<a href="\/admin-login" data-no-shell="1" class="btn btn-primary" data-role="error-retry"[^>]*>Open the page again<\/a>/);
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
  assert.match(res.text, /<a href="\/bulletins" data-no-shell="1" class="btn btn-primary" data-role="error-retry"[^>]*>Try again<\/a>/);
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
  assert.equal(html.headers.location, "/admin-login");
});

test("P3.7: a missing page is the app's page; a missing API is JSON", async () => {
  const page = await request(app).get("/no-such-page-p37").set("Host", "bp.test").set("Referer", "http://bp.test/bulletins");
  assert.equal(page.status, 404);
  assert.match(page.text, /Page not found/);
  assert.match(page.text, /<a href="\/bulletins" data-no-shell="1" class="btn btn-secondary" data-role="error-back"/);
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
  assert.match(mount, /const res = await fetch\(reqUrl, opts\);\s*okAnswer = res\.ok;/);
  const mountWrites = [...mount.matchAll(/^(.*)fragmentCache\.set\(/gm)].map((m) => m[1].trim());
  assert.deepEqual(mountWrites, ["if (okAnswer)", "if (okAnswer)"]);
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

test("P3.9: a notification an admin deleted is never created or pushed again by the scheduler", async (t) => {
  const notificationService = require("../services/notificationService");
  const scheduler = require("../services/sessionScheduler");
  const Notification = require("../models/Notification");
  const NotificationTombstone = require("../models/NotificationTombstone");
  const pushes = t.mock.method(notificationService, "sendPushToAll", async () => ({ sent: 0 }));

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
  assert.equal(pushes.mock.callCount(), 0, "pushed once at most: here never, since the first push went to the mock only");

  // Another date is not affected.
  const other = await scheduler.triggerSchedulePublished("2026-12-17");
  assert.equal(other.created, true);
});
