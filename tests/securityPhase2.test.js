// Phase 2 (security) checks against the running app: each test names the audit task it proves.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;

function extractCsrf(html) {
  const meta = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = html.match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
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

test("P2.1: a name typed into a form never becomes an identity in the Activity Monitor", async () => {
  const { flushActivityBuffer } = require("../middleware/activityTracker");
  const ActivityLog = require("../models/ActivityLog");
  // /auth/google needs no CSRF token: anyone can POST to it with any form fields.
  const planted = "x'),fetch('/admin/purge'),('";
  await request(app).post("/auth/google").type("form").send({ singer_name: planted, credential: "not-a-token" });
  await request(app).post("/auth/google").type("form").send({ singer_name: "y".repeat(5000), credential: "x" });
  await flushActivityBuffer();

  const rows = await ActivityLog.findAll({ where: { page_url: "/auth/google" }, raw: true });
  assert.ok(rows.length >= 2, "both requests were logged");
  assert.ok(rows.every((r) => r.username === "Guest Devotee"), "the typed name is not who the visitor is");
  assert.ok(rows.some((r) => String(r.details).includes("name given: x')")), "it is kept, as text, in the details");
  assert.ok(rows.every((r) => String(r.details).length <= 500), "stored text is capped");

  const auth = await loginAsSuperAdmin();
  const page = await auth.agent.get("/admin/activity-logs");
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes("filterByUser("), "the user cards are links, not inline handlers");
  assert.ok(!page.text.includes("fetch('/admin/purge')"), "the planted text never appears unescaped");
});

test("P2.2: a notification link is a page on this site, from the form, the store and the push payload", async () => {
  const notificationService = require("../services/notificationService");
  const Notification = require("../models/Notification");
  const clean = notificationService.cleanNotificationLink;
  assert.equal(clean("/plan-view?session_date=2026-10-22"), "/plan-view?session_date=2026-10-22");
  assert.equal(clean("  /bulletins/4#top "), "/bulletins/4#top");
  const backslash = String.fromCharCode(92);
  for (const bad of ["javascript:alert(1)", "https://evil.example/", "//evil.example", `/${backslash}evil.example`, "/\t/evil.example", "/x y", "data:text/html,1", ""]) {
    assert.equal(clean(bad), null, JSON.stringify(bad));
  }

  const auth = await loginAsSuperAdmin();
  const send = (link) =>
    auth.agent
      .post("/admin/notifications/send-custom")
      .set("X-CSRF-Token", auth.csrf)
      .set("Accept", "application/json")
      .send({ title: "Test", body: "Body", link, target_type: "all" });
  const refused = await send("javascript:alert(document.cookie)");
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /page on this site/);
  const ok = await send("/bulletins");
  assert.equal(ok.status, 200, ok.text);

  // A row saved before the check is cleaned on the way out, also in the push payload.
  const old = await Notification.create({ type: "custom", title: "Old", body: "Old", link: "javascript:alert(1)", event_key: `old:${Date.now()}` });
  const listed = await request(app).get("/api/notifications?device_id=test-device-p22");
  const row = listed.body.notifications.find((n) => n.id === old.id);
  assert.ok(row, "the old row is listed");
  assert.equal(row.link, "/");
  assert.equal(JSON.parse(notificationService.buildPushPayload(old)).url, "/");

  // The bell builds its items with DOM calls, never from the link as markup.
  const bell = require("fs").readFileSync(require("path").join(__dirname, "../public/js/notifications.js"), "utf8");
  assert.ok(!bell.includes('href="${n.link'), "no link inside an HTML string");
  assert.ok(bell.includes('item.setAttribute("href", sameSitePath(n.link) || "#")'));
});

test("P2.2: session audio handlers take only a real calendar date", async () => {
  for (const date of ["2026-13-45", "2026-10-22%0A", "..%2F..%2Fetc", "1%27%20OR%201"]) {
    const res = await request(app).get(`/api/sessions/${date}/audio`);
    assert.equal(res.status, 400, date);
  }
  const good = await request(app).get("/api/sessions/2026-10-22/audio");
  assert.notEqual(good.status, 400);
});

test("P2.3: stored pitch, tempo and deity never reach a handler or a class name as code", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { invalidateMasterCache } = require("../services/catalogCache");
  const auth = await loginAsSuperAdmin();
  const master = await MasterBhajan.findOne({ where: { is_active: true } });
  const update = (fields) =>
    auth.agent
      .post(`/api/admin/update-master-bhajan/${master.id}`)
      .set("X-CSRF-Token", auth.csrf)
      .set("Accept", "application/json")
      .send(fields);
  for (const [fields, why] of [
    [{ shruti: "5P');alert(1);('" }, /Male pitch contains characters/],
    [{ tempo: 'fast"><img src=x onerror=alert(1)>' }, /Tempo contains characters/],
    [{ deity: "Sai<script>" }, /Deity contains characters/],
    [{ title: "" }, /Title is required/],
    [{ sheet_filename: "../../etc/passwd" }, /Sheet file contains characters/]
  ]) {
    const res = await update(fields);
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.match(res.body.error, why);
  }
  assert.equal((await update({ shruti: "2.5P", tempo: "8 Beat / Keherwa / Adi" })).status, 200);

  // A row saved before the check (or by an older version): the pages still render it as data.
  const old = await MasterBhajan.create({
    title: "0000 Planted Pitch Test",
    deity: "Sai",
    tempo: 'fast" onmouseover="alert(1)',
    shruti: "5P');alert(document.cookie);('",
    shruti_female: "6P",
    is_active: true,
    origin: "admin"
  });
  invalidateMasterCache();
  for (const url of ["/master-bank", `/bhajan/${old.id}`]) {
    const html = (await request(app).get(url)).text;
    // (It may appear as escaped text, and in the page's catalog JSON, which escapes "<".)
    assert.ok(!/on[a-z]+="[^"]*alert\(document\.cookie\)/.test(html), `${url}: no planted pitch inside a handler`);
    assert.ok(!/playTanpuraPitch\('/.test(html), `${url}: pitches go through data-pitch`);
    assert.ok(!html.includes('onmouseover="alert(1)'), `${url}: the tempo stays inside its class token`);
  }
  // The Songbook (redesign R2.5) has no inline handler at all, and shows the planted row as text; the bhajan page
  // plays a pitch from its data-pitch.
  const bank = (await request(app).get("/master-bank").set("X-App-Shell", "1")).text;
  assert.ok(!/\son[a-z]+="/.test(bank), "/master-bank: no inline handler");
  assert.ok(bank.includes("0000 Planted Pitch Test"), "/master-bank: the planted row is in the list, as text");
  const details = (await request(app).get(`/bhajan/${old.id}`).set("X-App-Shell", "1")).text;
  assert.ok(!/\son[a-z]+="/.test(details), "/bhajan: no inline handler");
  assert.ok(details.includes('data-voice="ladies" data-scale="6P" data-pitch="A"'), "the ladies' 6P plays A from its data-pitch (R8: the pitch control)");
});

test("P2.3: client-side lists build stored text as text (cards, markers, timestamps, DAW, Diwali, greeting)", () => {
  const fs = require("fs");
  const path = require("path");
  const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
  // The Songbook's rows (redesign R2.5): cloned from the page's template and filled as text; a class token only
  // from the known deity colours.
  const songbook = read("public/js/songbook.js");
  assert.ok(songbook.includes("const id = Number(b.id) || 0;"));
  assert.ok(songbook.includes('(TONES.indexOf(b.tone) !== -1 ? b.tone : "other")'));
  assert.ok(!songbook.includes("innerHTML"), "the Songbook builds no HTML from strings");
  assert.ok(!/\son[a-z]+="/.test(read("views/master-bank.ejs")), "the Songbook has no inline handler");
  const player = read("public/js/session-audio-player.js");
  assert.ok(!player.includes("onMarkerClick(' +"), "markers are not built as handler strings");
  assert.ok(player.includes('el("div", "marker-title", t.bhajan_title || "")'));
  // The session console's rows of starts are cloned from a template and filled as text (redesign R4.2).
  const sessionScript = read("public/js/admin-session.js");
  assert.ok(sessionScript.includes('new Option(`${b.title} (${b.singer_name || "no singer"})`, String(b.id))'));
  assert.ok(sessionScript.includes('row.querySelector(".ts-deity").value = t.deity || "";'));
  assert.ok(!sessionScript.includes("innerHTML"), "the session console builds no HTML from strings");
  assert.ok(!/<script>/.test(read("views/admin-session-view.ejs")), "and has no inline script");
  const daw = read("public/js/live-stream-daw-ui.js");
  assert.ok(daw.includes("${escapeText(track.name)}") && daw.includes("No FX inserted on ${escapeText(tr.name)}."));
  // The Diwali import (redesign R4.6) builds its rows from a template and puts the sheet's words in as text.
  const diwaliImport = read("views/diwali/import.ejs");
  const diwaliImportScript = read("public/js/diwali-import.js");
  assert.ok(!/<script>/.test(diwaliImport), "no inline script");
  assert.ok(!diwaliImportScript.includes("innerHTML"), "no HTML built from the sheet's words");
  assert.ok(diwaliImportScript.includes('el("strong", "", b.bhajan_title || "")'));
  assert.ok(!read("views/dashboard.ejs").includes("txt.innerHTML = 'Sai Ram, <strong>' + name"));
  const details = read("views/bhajan-details.ejs");
  assert.ok(!/playTanpuraPitch\('<%=/.test(details));
});

test("P2.4: pages may connect only to this site, the audio bridge's port, R2 uploads and Google sign-in", async () => {
  const res = await request(app).get("/").set("Host", "bhajans.example.org");
  const csp = res.headers["content-security-policy"] || "";
  const connect = (csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src")) || "").split(/\s+/).slice(1);
  assert.ok(connect.includes("'self'"));
  assert.ok(connect.includes("wss://bhajans.example.org"), "the studio's broadcast socket to this site");
  assert.ok(connect.includes("ws://127.0.0.1:17940"), "the local audio bridge, one port");
  for (const wide of ["ws:", "wss:", "http://127.0.0.1:*", "https:", "*"]) {
    assert.ok(!connect.includes(wide), `no "${wide}" (any host)`);
  }
  assert.deepEqual(
    connect.filter((s) => !["'self'", "wss://bhajans.example.org", "ws://bhajans.example.org", "ws://127.0.0.1:17940"].includes(s)).sort(),
    ["https://*.r2.cloudflarestorage.com", "https://accounts.google.com", "https://oauth2.googleapis.com"]
  );
  const security = require("../middleware/security");
  assert.equal(security.securityHeaders, undefined, "the unused second policy is gone");
});

test("P2.5: crafted pitches, titles and report text cannot freeze the site", async () => {
  const { getWesternScale } = require("../services/helpers");
  const { cleanAndStemBhajanTitle } = require("../services/fuzzyMatcher");
  const timed = (fn) => {
    const t0 = process.hrtime.bigint();
    fn();
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  // "a" then a new line: the old pattern's ".*$" fails there and backtracks over every digit.
  assert.ok(timed(() => getWesternScale("1".repeat(20000) + "a\nb")) < 100, "pitch parsing is linear");
  assert.deepEqual(["2.5P", "1M", "5p", "Not specified"].map(getWesternScale), ["D#", "F", "G", "-"]);
  assert.ok(timed(() => cleanAndStemBhajanTitle("a" + " ".repeat(50000) + ".")) < 200, "titles with long spaces");
  assert.ok(timed(() => cleanAndStemBhajanTitle("(" + "1".repeat(50000))) < 200, "titles with long digit runs");
  assert.equal(cleanAndStemBhajanTitle("Om Namah Shivaya (2) ... G#m Darbari"), "om namah shivaya");

  // An anonymous report full of "<" is answered at once.
  const agent = request.agent(app);
  const page = await agent.get("/my-reports");
  const csrf = extractCsrf(page.text);
  const t0 = Date.now();
  const res = await agent
    .post("/api/reports/submit")
    .set("X-CSRF-Token", csrf)
    .set("Accept", "application/json")
    .send({ report_type: "general", categories: ["app_bug"], subject: "<".repeat(90000), description: "x", page_context: "<".repeat(90000), reporter_name: "<".repeat(90000) });
  assert.ok(Date.now() - t0 < 1500, `answered in ${Date.now() - t0} ms`);
  assert.ok(res.status < 500, res.text.slice(0, 200));

  // The form refuses an over-long or odd pitch and a gender that is not one of the choices.
  const auth = await loginAsSuperAdmin();
  const MasterBhajan = require("../models/MasterBhajan");
  const master = await MasterBhajan.findOne({ where: { is_active: true, deity: "Sai" } });
  const submit = (fields) =>
    auth.agent.post("/submit-form").type("form").send(Object.assign({
      _csrf: auth.csrf,
      session_date: "2026-12-03",
      singer_name: "Form Singer",
      gender: "Male",
      deity: "Sai",
      title: master.title,
      master_bhajan_id: master.id,
      scale: "2P"
    }, fields));
  for (const fields of [{ scale: "1".repeat(31) }, { scale: "2P<script>" }, { gender: "x".repeat(50) }, { partner_name: "p".repeat(101) }]) {
    const r = await submit(fields);
    assert.equal(r.status, 400, JSON.stringify(Object.keys(fields)));
    assert.match(r.text, /Invalid Entry/);
  }
});

// ── P2.6: singer accounts ─────────────────────────────────────────────────────────────────────────
// Each client has its own address (X-Forwarded-For; the app trusts one proxy), so the per-address
// sign-in limits of one test do not spill into the next.
function singerClient(ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  return {
    agent,
    csrf: "",
    async open() {
      const page = await agent.get("/singer/login");
      this.csrf = extractCsrf(page.text);
      return page;
    },
    signIn(body) {
      return agent.post("/api/singer/login").set("X-CSRF-Token", this.csrf).set("Accept", "application/json").send(body);
    }
  };
}

async function loginAs(username, password, ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username, password, _csrf: extractCsrf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  const csrf = extractCsrf(dash.text);
  const postJson = (url, body) =>
    agent.post(url).set("Accept", "application/json").set("X-CSRF-Token", csrf).send(body || {});
  return { agent, csrf, postJson };
}

async function makeSinger(name, pin) {
  const bcrypt = require("bcrypt");
  const Singer = require("../models/Singer");
  const { invalidateSingerCache } = require("../services/catalogCache");
  const row = await Singer.create({
    name,
    gender: "Female",
    pin: pin ? await bcrypt.hash(pin, 10) : null,
    pin_set_at: pin ? new Date() : null
  });
  invalidateSingerCache();
  return row.id;
}

const songbook = (client) => client.agent.get("/api/singer/songbook").set("Accept", "application/json");

test("P2.6: no page says which names have a PIN, and a name without one is claimed only with a setup code", async () => {
  const Singer = require("../models/Singer");
  const PinRules = require("../services/singerPinService");
  const id = await makeSinger("Claim Probe", null);

  const visitor = singerClient("10.26.1.1");
  const page = await visitor.open();
  assert.ok(page.text.includes("Claim Probe"));
  assert.ok(!/has-?pin/i.test(page.text), "the sign-in page does not mark names");
  for (const url of [`/api/singer/${id}/pin-status`, `/api/notifications/singer-pin-status?singer_id=${id}`]) {
    const r = await visitor.agent.get(url);
    assert.equal(r.status, 200, url);
    assert.ok(!("hasPin" in r.body), url);
  }

  // Choosing a PIN no longer claims the name.
  const claim = await visitor.signIn({ singer_id: id, pin: "4826", confirm_pin: "4826" });
  assert.equal(claim.status, 403);
  assert.equal(claim.body.needsSetupCode, true);
  assert.equal((await Singer.scope("withSecrets").findByPk(id)).pin, null);

  // Only a super admin gives the singer a setup code (decided 2026-11-30: whoever holds it can claim the name). A
  // regular admin is refused and sees no button for it.
  const regular = await loginAs("regular_admin", "AdminPass#12345", "10.26.1.2");
  const refused = await regular.postJson(`/api/admin/singer-setup-code/${id}`);
  assert.equal(refused.status, 403, "a regular admin gives no setup code");
  assert.ok(!(await regular.agent.get("/admin/singers")).text.includes(`/api/admin/singer-setup-code/${id}`), "no Setup code button for regular admins");
  // The code is shown once on the Singers page, never in a URL, and only its hash is kept.
  const admin = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.26.1.3");
  const issued = await admin.agent.post(`/api/admin/singer-setup-code/${id}`).type("form").send({ _csrf: admin.csrf });
  assert.equal(issued.status, 302);
  assert.equal(issued.headers.location, "/admin/singers");
  const shown = await admin.agent.get("/admin/singers");
  const code = (shown.text.match(/data-role="setup-code">([A-Z0-9-]+)</) || [])[1] || "";
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.match(String(shown.headers["cache-control"]), /no-store/);
  assert.ok(!(await admin.agent.get("/admin/singers")).text.includes(code), "the code is shown only once");
  const stored = await Singer.scope("withSecrets").findByPk(id);
  assert.equal(stored.setup_code_hash, PinRules.hashSetupCode(code));
  assert.ok(!stored.setup_code_hash.includes(code.replace("-", "")));

  // A wrong code counts as a failed attempt; easy PINs and a mistyped confirmation are refused.
  const wrong = await visitor.signIn({ singer_id: id, setup_code: "AAAA-BBBB", pin: "4826", confirm_pin: "4826" });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.needsSetupCode, true);
  assert.equal((await Singer.findByPk(id)).failed_attempts, 1);
  for (const weak of ["1234", "1111", "1987"]) {
    const r = await visitor.signIn({ singer_id: id, setup_code: code, pin: weak, confirm_pin: weak });
    assert.equal(r.status, 400, weak);
    assert.match(r.body.error, /harder to guess/);
  }
  const mismatch = await visitor.signIn({ singer_id: id, setup_code: code, pin: "4826", confirm_pin: "4862" });
  assert.equal(mismatch.status, 400);

  // The code (typed in any case, with or without the dash) creates the PIN once.
  const created = await visitor.signIn({ singer_id: id, setup_code: code.toLowerCase().replace("-", " "), pin: "4826", confirm_pin: "4826" });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.body.createdPin, true);
  const after = await Singer.scope("withSecrets").findByPk(id);
  assert.ok(after.pin && after.setup_code_hash === null && after.setup_code_expires_at === null, "the code is used up");
  assert.equal(after.failed_attempts, 0);
  const again = await admin.postJson(`/api/admin/singer-setup-code/${id}`);
  assert.equal(again.status, 400, "a name with a PIN gets no new code (a PIN reset gives one)");

  // A code expires after 7 days.
  const late = await makeSinger("Expiry Probe", null);
  const old = PinRules.newSetupCode(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await Singer.update({ setup_code_hash: old.hash, setup_code_expires_at: old.expiresAt }, { where: { id: late } });
  const expired = await visitor.signIn({ singer_id: late, setup_code: old.code, pin: "4826", confirm_pin: "4826" });
  assert.equal(expired.status, 403);
  assert.match(expired.body.error, /expired/);
});

test("P2.6: wrong PINs pause a name for longer each time, are forgotten after a day, and never pause the singer's own device", async () => {
  const PinRules = require("../services/singerPinService");
  for (const p of ["1234", "0000", "1212", "4545", "3456", "8765", "1987", "2580"]) assert.ok(PinRules.isWeakPin(p), p);
  for (const p of ["4826", "7391", "5038"]) assert.ok(!PinRules.isWeakPin(p), p);

  const t = Date.UTC(2026, 10, 30, 12);
  let s = { failed_attempts: 0, pin_failed_at: null, locked_until: null };
  const fail = (at) => (s = { ...s, ...PinRules.failureUpdate(s, at) });
  for (let i = 0; i < 4; i++) fail(t + i * 1000);
  assert.equal(PinRules.lockedForMs(s, t + 4000), 0, "four mistakes: no pause");
  fail(t + 5000);
  assert.equal(PinRules.lockedForMs(s, t + 5000), 15 * 60 * 1000, "the fifth: 15 minutes");
  fail(t + 5000 + 16 * 60 * 1000);
  assert.equal(s.lockMinutes, 30, "the next one after the pause: 30 minutes");
  assert.equal(PinRules.lockMsFor(40), 4 * 60 * 60 * 1000, "never more than 4 hours");
  assert.equal(PinRules.recentFailures(s, t + 26 * 60 * 60 * 1000), 0, "forgotten a day after the last mistake");
  assert.equal(PinRules.failureUpdate(s, t + 26 * 60 * 60 * 1000).failed_attempts, 1, "counting starts again");

  // Many failures across the site: each name pauses after 2 mistakes instead of 5 (nobody is locked out).
  PinRules.resetGlobalBudget();
  for (let i = 0; i < PinRules.GLOBAL_FAILURE_BUDGET; i++) PinRules.noteGlobalFailure(t);
  assert.ok(PinRules.underAttack(t + 1000), "too many failures across the site");
  const second = PinRules.failureUpdate({ failed_attempts: 1, pin_failed_at: new Date(t) }, t + 2000, { underAttack: true });
  assert.equal(second.lockMinutes, 15, "under attack, the second mistake pauses the name");
  assert.ok(!PinRules.underAttack(t + 16 * 60 * 1000), "back to normal after 15 minutes");
  PinRules.resetGlobalBudget();

  const id = await makeSinger("Lock Probe", "4826");
  const own = singerClient("10.26.2.1");
  await own.open();
  assert.equal((await own.signIn({ singer_id: id, pin: "4826" })).status, 200, "the singer's phone");

  const guesser = singerClient("10.26.2.2");
  await guesser.open();
  const answers = [];
  for (const pin of ["1111", "2222", "3333", "4444", "5555"]) answers.push(await guesser.signIn({ singer_id: id, pin }));
  assert.deepEqual(answers.map((r) => r.status), [403, 403, 403, 403, 429]);
  assert.match(answers[3].body.error, /1 attempt left/);
  assert.match(answers[4].body.error, /paused for 15 minutes/);
  const waits = await guesser.signIn({ singer_id: id, pin: "4826" });
  assert.equal(waits.status, 429, "even the right PIN waits on another device");
  assert.equal((await own.signIn({ singer_id: id, pin: "4826" })).status, 200, "the singer's own device is not locked out");

  // Trust is the device's own cookie, not the visitor id an admin can read in the activity log.
  const copycat = singerClient("10.26.2.3");
  await copycat.open();
  const ownVisitor = own.agent.jar.getCookie("bp_vid", { domain: "127.0.0.1", path: "/", secure: false, script: false });
  assert.ok(ownVisitor, "the phone has a visitor id");
  copycat.agent.jar.setCookie(`bp_vid=${ownVisitor.value}; Path=/`, "127.0.0.1", "/");
  // (The phone's sign-in above lifted the pause: five more guesses, from a new address since the first one
  // has used up its limit for this name, pause it again.)
  const guesser2 = singerClient("10.26.2.7");
  await guesser2.open();
  for (const pin of ["6111", "6222", "6333", "6444", "6555"]) await guesser2.signIn({ singer_id: id, pin });
  assert.equal((await copycat.signIn({ singer_id: id, pin: "4826" })).status, 429, "the visitor id alone is not trusted");

  // A trusted device that gets the PIN wrong 3 times in a row is trusted no more.
  for (const pin of ["7111", "7222", "7333"]) await own.signIn({ singer_id: id, pin });
  assert.equal((await own.signIn({ singer_id: id, pin: "4826" })).status, 429, "now it waits like any device");

  // Any admin can lift the pause (the PIN stays), and it is in the audit log.
  const admin = await loginAs("regular_admin", "AdminPass#12345", "10.26.2.4");
  assert.equal((await admin.postJson(`/api/admin/singer-unlock/${id}`)).status, 200);
  assert.equal((await guesser.signIn({ singer_id: id, pin: "4826" })).status, 200, "unpaused");
  const AdminAuditLog = require("../models/AdminAuditLog");
  assert.ok(await AdminAuditLog.findOne({ where: { action: "SINGER_UNPAUSE" } }));

  // Under attack across the site, a name pauses after 2 mistakes; another name's correct PIN still works.
  const other = await makeSinger("Attack Probe", "5038");
  try {
    for (let i = 0; i < PinRules.GLOBAL_FAILURE_BUDGET; i++) PinRules.noteGlobalFailure();
    const fresh = singerClient("10.26.2.5");
    await fresh.open();
    assert.equal((await fresh.signIn({ singer_id: other, pin: "1111" })).status, 403);
    assert.equal((await fresh.signIn({ singer_id: other, pin: "2222" })).status, 429, "paused after the second");
    const elsewhere = singerClient("10.26.2.6");
    await elsewhere.open();
    assert.equal((await elsewhere.signIn({ singer_id: id, pin: "4826" })).status, 200, "nobody is locked out site-wide");
  } finally {
    PinRules.resetGlobalBudget();
  }
});

test("P2.6 review: admin-to-singer links guessed from names are removed once; a removed link ends that session", async () => {
  const bcrypt = require("bcrypt");
  const AdminUser = require("../models/AdminUser");
  const AdminAuditLog = require("../models/AdminAuditLog");
  const sequelize = require("../config/database");
  const { reviewAdminSingerLinks } = require("../services/databaseInitializer");
  const guessed = await makeSinger("Ramesh Patel", "4826");
  const exact = await makeSinger("Exact Match", "7391");
  const hash = await bcrypt.hash("Probe#Pass12345", 10);
  const ram = await AdminUser.create({ username: "ram_link", display_name: "Ram", password_hash: hash, role: "admin", is_active: true, singer_id: guessed });
  const same = await AdminUser.create({ username: "exact_link", display_name: "Exact Match", password_hash: hash, role: "admin", is_active: true, singer_id: exact });

  // Ram signed in while the old link stood: his session acts as "Ramesh Patel".
  const agent = request.agent(app).set("X-Forwarded-For", "10.26.6.1");
  const page = await agent.get("/admin-login");
  await agent.post("/admin-login").type("form").send({ username: "ram_link", password: "Probe#Pass12345", _csrf: extractCsrf(page.text) });
  assert.equal((await agent.get("/my-hub")).status, 200, "the old link opens the hub");

  await sequelize.query("DELETE FROM _app_meta WHERE key = 'admin_singer_links_reviewed_v1'");
  await reviewAdminSingerLinks();
  assert.equal((await AdminUser.findByPk(ram.id)).singer_id, null, "a link guessed from part of a name is gone");
  assert.equal((await AdminUser.findByPk(same.id)).singer_id, exact, "an exact match stays");
  assert.ok(await AdminAuditLog.findOne({ where: { action: "ADMIN_SINGER_UNLINK" } }));
  require("../middleware/auth").invalidateAdminCache(ram.id);
  const after = await agent.get("/my-hub");
  assert.equal(after.status, 302, "his session no longer acts as that singer");
  assert.match(after.headers.location, /^\/singer\/login/);
});

test("P2.6 review: a burst of parallel wrong PINs is counted one by one", async () => {
  const Singer = require("../models/Singer");
  const id = await makeSinger("Burst Probe", "4826");
  const burster = singerClient("10.26.5.1");
  await burster.open();
  const statuses = (await Promise.all(Array.from({ length: 30 }, () => burster.signIn({ singer_id: id, pin: "0000" })))).map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 403).length, 4, JSON.stringify(statuses));
  assert.equal(statuses.filter((s) => s === 429).length, 26, "the rest are paused or held by the limit");
  const row = await Singer.findByPk(id);
  assert.equal(row.failed_attempts, 5, "no failure was lost to a parallel write");
  assert.ok(row.locked_until && new Date(row.locked_until).getTime() > Date.now());
  // Odd spellings of one id ("999999x1", "999999x2" ...) share one limit (an unknown id: no name to pause).
  const spelled = singerClient("10.26.5.2");
  await spelled.open();
  const variants = (await Promise.all(Array.from({ length: 12 }, (_, i) => spelled.signIn({ singer_id: `999999x${i}`, pin: "0000" })))).map((r) => r.status);
  assert.equal(variants.filter((s) => s === 429).length, 2, JSON.stringify(variants));
});

test("P2.6: a changed, reset or admin-set PIN signs out the singer's other devices; only super admins reset or set one", async () => {
  const id = await makeSinger("Version Probe", "4826");
  const phone = singerClient("10.26.3.1");
  const laptop = singerClient("10.26.3.2");
  await phone.open();
  await laptop.open();
  assert.equal((await phone.signIn({ singer_id: id, pin: "4826" })).status, 200);
  assert.equal((await laptop.signIn({ singer_id: id, pin: "4826" })).status, 200);
  assert.equal((await songbook(laptop)).status, 200);

  const changePin = (body) => phone.agent.post("/api/singer/change-pin").set("X-CSRF-Token", phone.csrf).send(body);
  const weak = await changePin({ current_pin: "4826", new_pin: "1234" });
  assert.equal(weak.status, 400);
  assert.match(weak.body.error, /harder to guess/);
  const changed = await changePin({ current_pin: "4826", new_pin: "7391" });
  assert.equal(changed.status, 200, changed.text);
  assert.equal((await songbook(phone)).status, 200, "the device that changed it stays signed in");
  assert.equal((await songbook(laptop)).status, 401, "the other device is signed out");

  // A regular admin can neither reset nor set a PIN, and sees no buttons for it.
  const regular = await loginAs("regular_admin", "AdminPass#12345", "10.26.3.3");
  assert.equal((await regular.postJson(`/api/admin/reset-singer-pin/${id}`)).status, 403);
  assert.equal((await regular.postJson(`/api/admin/set-singer-pin/${id}`, { pin: "6047" })).status, 403);
  const listed = await regular.agent.get("/admin/singers");
  assert.equal(listed.status, 200);
  assert.ok(!listed.text.includes(`/api/admin/reset-singer-pin/${id}`), "no Reset for regular admins");

  // A super admin's reset ends every session and the old PIN; the singer starts again with the code.
  const superAdmin = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.26.3.4");
  assert.ok((await superAdmin.agent.get("/admin/singers")).text.includes(`/api/admin/reset-singer-pin/${id}`));
  const reset = await superAdmin.postJson(`/api/admin/reset-singer-pin/${id}`);
  assert.equal(reset.status, 200, reset.text);
  assert.match(reset.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal((await songbook(phone)).status, 401, "a reset signs out every device");
  const oldPin = await phone.signIn({ singer_id: id, pin: "7391" });
  assert.equal(oldPin.status, 403);
  assert.equal(oldPin.body.needsSetupCode, true);
  const fresh = await phone.signIn({ singer_id: id, setup_code: reset.body.code, pin: "5038", confirm_pin: "5038" });
  assert.equal(fresh.status, 200, fresh.text);
  assert.equal((await songbook(phone)).status, 200);

  // A PIN a super admin sets must not be an easy one, and it also ends the old sessions.
  assert.equal((await superAdmin.postJson(`/api/admin/set-singer-pin/${id}`, { pin: "0000" })).status, 400);
  assert.equal((await superAdmin.postJson(`/api/admin/set-singer-pin/${id}`, { pin: "6047" })).status, 200);
  assert.equal((await songbook(phone)).status, 401);
});

test("P2.6: signing in as an admin neither creates a singer nor acts as one whose name contains the admin's", async () => {
  const Singer = require("../models/Singer");
  const AdminUser = require("../models/AdminUser");
  const sequelize = require("../config/database");
  await makeSinger("Regular Admin Kumar", "4826"); // the old name match (LIKE '%Regular Admin%') took this one
  const before = await Singer.count();

  const regular = await loginAs("regular_admin", "AdminPass#12345", "10.26.4.1");
  const hub = await regular.agent.get("/my-hub");
  assert.equal(hub.status, 302);
  assert.match(hub.headers.location, /^\/singer\/login/, "no singer profile is chosen for the admin");
  assert.equal(await Singer.count(), before, "none is created");
  assert.equal(await Singer.count({ where: { name: "Regular Admin" } }), 0);

  const me = await AdminUser.findOne({ where: { username: "regular_admin" } });
  assert.equal(me.singer_id, null, "and none is linked");
  const [rows] = await sequelize.query("SELECT data FROM Sessions");
  const sessions = rows.map((r) => JSON.parse(r.data)).filter((d) => d.adminUserId === me.id);
  assert.ok(sessions.length >= 1);
  assert.ok(sessions.every((d) => !d.singer), "no admin session acts as a singer");

  // The sign-in page script sends the setup code, and nothing asks whether a name has a PIN.
  const fs = require("fs");
  const path = require("path");
  const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
  assert.ok(read("public/js/singer-login.js").includes("body.setup_code = setupCode"));
  for (const file of ["views/singer-login.ejs", "public/js/singer-login.js", "public/js/notifications.js", "views/notification-settings.ejs", "public/js/reminders.js"]) {
    assert.ok(!read(file).includes("hasPin"), file);
  }
});

test("P2.8: only super admins delete singers, notify every device, replace or remove a recording or delete a project; each is audit-logged", async () => {
  const Singer = require("../models/Singer");
  const SessionAudio = require("../models/SessionAudio");
  const StudioProject = require("../models/StudioProject");
  const AdminAuditLog = require("../models/AdminAuditLog");
  const regular = await loginAs("regular_admin", "AdminPass#12345", "10.28.1.1");
  const superAdmin = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.28.1.2");

  // Deleting a singer.
  const doomed = await makeSinger("Delete Probe", null);
  assert.equal((await regular.postJson(`/api/admin/delete-singer/${doomed}`)).status, 403);
  assert.ok(await Singer.findByPk(doomed), "still there");
  assert.ok(!(await regular.agent.get("/admin/singers")).text.includes("/api/admin/delete-singer/"), "no Delete for regular admins");
  const deleted = await superAdmin.agent.post(`/api/admin/delete-singer/${doomed}`).type("form").send({ _csrf: superAdmin.csrf });
  assert.equal(deleted.status, 302);
  assert.equal(await Singer.findByPk(doomed), null);

  // A notification to every device (custom or test); one singer stays open to every admin.
  const everyone = { title: "P2.8 <b>all</b>", body: "To everyone", link: "/bulletins", target_type: "all" };
  const refused = await regular.postJson("/admin/notifications/send-custom", everyone);
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /super admin/);
  const one = await regular.postJson("/admin/notifications/send-custom", { ...everyone, target_type: "singer", singer_id: 1 });
  assert.equal(one.status, 200, one.text);
  // (A test to every device is gone for everyone: the Quick Test goes to the admin's own device, P3.8.)
  assert.equal((await superAdmin.postJson("/admin/notifications/test")).status, 404);
  assert.equal((await superAdmin.postJson("/admin/notifications/send-custom", everyone)).status, 200);
  const notifPage = await regular.agent.get("/admin/notifications");
  assert.ok(!notifPage.text.includes('value="all"'), "not offered");
  assert.ok(notifPage.text.includes("Send a test to this device"), "a test to the admin's own device is");

  // A session's published recording: editing it is open, replacing or removing it is not. (The bucket
  // settings are a test's: signing an upload URL needs no request to R2.)
  const env = ["CLOUDFLARE_R2_ACCOUNT_ID", "CLOUDFLARE_R2_ACCESS_KEY_ID", "CLOUDFLARE_R2_SECRET_ACCESS_KEY", "CLOUDFLARE_R2_BUCKET_NAME", "CLOUDFLARE_R2_PUBLIC_URL"];
  const savedEnv = env.map((k) => process.env[k]);
  Object.assign(process.env, {
    CLOUDFLARE_R2_ACCOUNT_ID: "acc123",
    CLOUDFLARE_R2_ACCESS_KEY_ID: "key123",
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: "sec123",
    CLOUDFLARE_R2_BUCKET_NAME: "session-recordings",
    CLOUDFLARE_R2_PUBLIC_URL: "https://pub-test.r2.dev"
  });
  const date = "2026-11-19";
  try {
    const keyA = `recordings/${date}/proj-a/final-master.mp3`;
    const urlA = `https://pub-test.r2.dev/${keyA}`;
    await SessionAudio.create({ session_date: date, title: "Published", audio_url: urlA, storage_key: keyA, duration_seconds: 60, is_published: true });
    const link = (who, url) => who.postJson(`/admin/api/sessions/${date}/audio`, { audio_url: url, storage_key: keyA, title: "Edited" });
    assert.equal((await link(regular, "https://pub-test.r2.dev/other.mp3")).status, 403, "replacing the link");
    assert.equal((await link(regular, urlA)).status, 200, "editing the same recording");
    const publish = (who, url) =>
      who.postJson("/api/admin/live-stream/r2/publish", { session_date: date, title: "Re-render", audio_url: url, artifact_role: "final_master" });
    const republish = await publish(regular, `https://pub-test.r2.dev/recordings/${date}/proj-b/final-master.mp3`);
    assert.equal(republish.status, 403);
    assert.match(republish.body.error, /super admin/);

    // The studio uploads a re-render to the same key, so the upload is refused too.
    const presign = (who, key) =>
      who.postJson("/api/admin/live-stream/r2/presign", { key, session_date: date, content_type: "audio/mpeg", content_length: 4096, artifact_role: "final_master" });
    const over = await presign(regular, keyA);
    assert.equal(over.status, 403, "uploading over the published file");
    assert.match(over.body.error, /published recording of 2026-11-19/);
    assert.equal((await presign(regular, `recordings/${date}/proj-new/final-master.mp3`)).status, 200, "a new file is fine");
    assert.equal((await presign(superAdmin, keyA)).status, 200);
    const r2 = require("../services/r2UploadService");
    await assert.rejects(
      r2.completeUpload({ key: keyA, uploadId: "u1", parts: [{ PartNumber: 1, ETag: "e1" }] }, { canReplace: false }),
      (err) => err.status === 403
    );

    const replaced = await publish(superAdmin, `https://pub-test.r2.dev/recordings/${date}/proj-b/final-master.mp3`);
    assert.equal(replaced.status, 200, replaced.text);
    assert.equal(replaced.body.replaced, true);
    const removeRecording = (who) => who.agent.delete(`/admin/api/sessions/${date}/audio`).set("Accept", "application/json").set("X-CSRF-Token", who.csrf);
    assert.equal((await removeRecording(regular)).status, 403);
    assert.equal((await removeRecording(superAdmin)).status, 200);
    assert.equal(await SessionAudio.count({ where: { session_date: date } }), 0);
  } finally {
    env.forEach((k, i) => (savedEnv[i] === undefined ? delete process.env[k] : (process.env[k] = savedEnv[i])));
  }

  // Deleting a studio project.
  await StudioProject.create({ project_uid: "proj-p28", session_date: date, title: "P2.8 project", project_state_json: "{}" });
  const removeProject = (who) => who.agent.delete("/api/admin/live-stream/projects/proj-p28").set("Accept", "application/json").set("X-CSRF-Token", who.csrf);
  assert.equal((await removeProject(regular)).status, 403);
  assert.equal(await StudioProject.count({ where: { project_uid: "proj-p28" } }), 1);
  assert.equal((await removeProject(superAdmin)).status, 200);

  // Every one of them is in the audit log, with who did it; only super admins read it.
  const rows = await AdminAuditLog.findAll({ raw: true });
  const actions = new Set(rows.map((r) => r.action));
  for (const a of ["SINGER_DELETE", "NOTIFY_ONE_SINGER", "NOTIFY_ALL_DEVICES", "RECORDING_REPLACE", "RECORDING_REMOVE", "STUDIO_PROJECT_DELETE", "SINGER_SETUP_CODE", "SINGER_PIN_RESET", "SINGER_PIN_SET"]) {
    assert.ok(actions.has(a), a);
  }
  const removal = rows.find((r) => r.action === "SINGER_DELETE");
  assert.equal(removal.admin_name, "Test Super Admin");
  assert.equal(removal.admin_role, "super_admin");
  assert.match(removal.target, /Delete Probe/);
  assert.equal(rows.find((r) => r.action === "NOTIFY_ONE_SINGER").admin_role, "admin");
  const view = await superAdmin.agent.get("/admin/audit-log");
  assert.equal(view.status, 200);
  assert.ok(view.text.includes("STUDIO_PROJECT_DELETE"));
  assert.ok(view.text.includes("P2.8 &lt;b&gt;all&lt;/b&gt;") && !view.text.includes("P2.8 <b>all</b>"), "shown as text");
  assert.equal((await regular.agent.get("/admin/audit-log")).status, 403);
});

test("P2.10: a Google account opens an admin only while it is that admin's verified Google email", async () => {
  const bcrypt = require("bcrypt");
  const { OAuth2Client } = require("google-auth-library");
  const AdminUser = require("../models/AdminUser");
  const realVerify = OAuth2Client.prototype.verifyIdToken;
  const realClientId = process.env.GOOGLE_CLIENT_ID;
  // The token is the payload itself here: Google's signature check is not what is being tested.
  OAuth2Client.prototype.verifyIdToken = async function ({ idToken }) {
    const payload = JSON.parse(idToken);
    return { getPayload: () => payload };
  };
  process.env.GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
  try {
    const probe = await AdminUser.create({
      username: "google_probe",
      display_name: "Google Probe",
      password_hash: await bcrypt.hash("Probe#Pass12345", 10),
      role: "admin",
      is_active: true,
      google_email: "probe@example.com"
    });
    let n = 0;
    const google = (payload) =>
      request(app).post("/auth/google").set("X-Forwarded-For", `10.210.0.${++n}`).type("form").send({ credential: JSON.stringify(payload) });
    const sub = async () => (await AdminUser.scope("withSecrets").findByPk(probe.id)).google_sub;

    assert.equal((await google({ sub: "sub-1", email: "probe@example.com", email_verified: true })).status, 200, "first sign-in links it");
    assert.equal(await sub(), "sub-1");
    assert.equal((await google({ sub: "sub-1", email: "probe@example.com", email_verified: false })).status, 403, "unverified");
    assert.equal((await google({ sub: "sub-1", email: "someone@example.com", email_verified: true })).status, 403, "another address");

    // A super admin gives the admin a new Google email: the old Google account no longer opens it.
    const superAdmin = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.210.1.1");
    const listed = await superAdmin.agent.get("/admin/admin-users");
    assert.match(listed.text, /data-google="google"/, "the list shows the link");
    const changed = await superAdmin.agent.post(`/admin/admin-users/${probe.id}`).type("form").send({
      _csrf: superAdmin.csrf,
      display_name: "Google Probe",
      username: "google_probe",
      google_email: "new@example.com",
      role: "admin"
    });
    assert.equal(changed.status, 302, changed.text.slice(0, 300));
    assert.equal(await sub(), null, "unlinked");
    assert.equal((await google({ sub: "sub-1", email: "probe@example.com", email_verified: true })).status, 403);

    // A row linked before this fix (old account id kept, email since changed) is refused as well.
    await AdminUser.update({ google_sub: "sub-1" }, { where: { id: probe.id } });
    assert.equal((await google({ sub: "sub-1", email: "probe@example.com", email_verified: true })).status, 403);
    await AdminUser.update({ google_sub: null }, { where: { id: probe.id } });
    assert.equal((await google({ sub: "sub-2", email: "new@example.com", email_verified: true })).status, 200, "the new address works");
    assert.equal(await sub(), "sub-2");
  } finally {
    OAuth2Client.prototype.verifyIdToken = realVerify;
    if (realClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = realClientId;
  }
});

test("P2.12: a device id alone cannot re-point, remove or test someone's notifications; only push services are called", async () => {
  const PushSubscription = require("../models/PushSubscription");
  const notificationService = require("../services/notificationService");
  const allowed = notificationService.isAllowedPushEndpoint;
  for (const good of [
    "https://fcm.googleapis.com/fcm/send/abc:APA91b",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://web.push.apple.com/QGuQ",
    "https://wns2-par02p.notify.windows.com/w/?token=x"
  ]) assert.ok(allowed(good), good);
  for (const bad of [
    "http://fcm.googleapis.com/fcm/send/x",
    "https://evil.example/hook",
    "https://127.0.0.1/admin",
    "https://fcm.googleapis.com.evil.example/x",
    "https://user:pw@fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "in_app_x",
    ""
  ]) assert.ok(!allowed(bad), bad);

  const keys = { p256dh: "B" + "A".repeat(86), auth: "A".repeat(22) };
  const sub = (endpoint) => ({ endpoint, keys });
  const owner = await makeSinger("Push Owner", "4826");
  const other = await makeSinger("Push Other", "7391");
  const device = "dev_owner_phone_0001";
  const EA = "https://fcm.googleapis.com/fcm/send/owner-first";
  const EA2 = "https://fcm.googleapis.com/fcm/send/owner-second";
  const EX = "https://fcm.googleapis.com/fcm/send/attacker";
  const subscribe = (client, body) =>
    client.agent.post("/api/notifications/subscribe").set("X-CSRF-Token", client.csrf).set("Accept", "application/json").send(body);
  const row = () => PushSubscription.findOne({ where: { device_id: device }, raw: true });

  const phone = singerClient("10.212.0.1");
  await phone.open();
  assert.equal((await phone.signIn({ singer_id: owner, pin: "4826" })).status, 200);
  assert.equal((await subscribe(phone, { device_id: device, subscription: sub("https://evil.example/hook") })).status, 400, "not a push service");
  assert.equal((await subscribe(phone, { device_id: device, subscription: sub(EA) })).status, 200);
  assert.equal((await row()).endpoint, EA);

  // Someone who only knows the device id, signed in or not, cannot point it elsewhere.
  const stranger = singerClient("10.212.0.2");
  await stranger.open();
  assert.equal((await subscribe(stranger, { device_id: device, subscription: sub(EX) })).status, 401);
  const signedIn = singerClient("10.212.0.3");
  await signedIn.open();
  assert.equal((await signedIn.signIn({ singer_id: other, pin: "7391" })).status, 200);
  assert.equal((await subscribe(signedIn, { device_id: device, subscription: sub(EX) })).status, 403);
  assert.equal((await row()).endpoint, EA);
  assert.equal((await row()).singer_id, owner);

  // The phone itself, even after its sign-in is gone (a new session), refreshes and moves its own address.
  const samePhone = singerClient("10.212.0.4");
  await samePhone.open();
  assert.equal((await subscribe(samePhone, { device_id: device, subscription: sub(EA) })).status, 200, "same address");
  assert.equal((await subscribe(samePhone, { device_id: device, subscription: sub(EA2) })).status, 401, "a new address alone");
  assert.equal((await subscribe(samePhone, { device_id: device, subscription: sub(EA2), previous_endpoint: EA })).status, 200, "with the old one");
  assert.equal((await row()).endpoint, EA2);

  // Tests and removal: only for the device itself; the push service's answer is never passed on.
  const test = (client, body) =>
    client.agent.post("/api/notifications/test-device").set("X-CSRF-Token", client.csrf).set("Accept", "application/json").send(body);
  assert.equal((await test(stranger, { device_id: device })).status, 403);
  assert.equal((await test(signedIn, { device_id: device })).status, 403, "another singer");
  const realSend = notificationService.sendPushToDevice;
  notificationService.sendPushToDevice = async () => ({ status: "failed", vapidConfigured: true, error: "ANSWER-FROM-SOME-HOST" });
  try {
    const answered = await test(samePhone, { device_id: device, endpoint: EA2 });
    assert.equal(answered.status, 400);
    assert.ok(!JSON.stringify(answered.body).includes("ANSWER-FROM-SOME-HOST"), "not echoed");
  } finally {
    notificationService.sendPushToDevice = realSend;
  }
  const unsubscribe = (client, body) =>
    client.agent.post("/api/notifications/unsubscribe").set("X-CSRF-Token", client.csrf).set("Accept", "application/json").send(body);
  assert.equal((await unsubscribe(stranger, { device_id: device })).status, 403);
  assert.ok(await row(), "still there");
  assert.equal((await unsubscribe(samePhone, { device_id: device, endpoint: EA2 })).status, 200);
  assert.equal(await row(), null);

  // The activity log keeps the page, not the ids in its query string.
  const { flushActivityBuffer, loggedUrl } = require("../middleware/activityTracker");
  assert.equal(loggedUrl("/plan-view?session_date=2026-11-26&visitor_id=dev_x&tickets=AB12"), "/plan-view?session_date=2026-11-26");
  assert.equal(loggedUrl("/my-reports?visitor_id=dev_secret_99"), "/my-reports");
  await request(app).get("/plan-view?session_date=2026-11-26&visitor_id=dev_secret_99&device_id=dev_secret_99");
  await flushActivityBuffer();
  const ActivityLog = require("../models/ActivityLog");
  const logged = await ActivityLog.findAll({ raw: true });
  assert.ok(logged.length > 0);
  assert.ok(logged.every((r) => !String(r.page_url).includes("dev_secret_99") && !String(r.current_page || "").includes("dev_secret_99")));
});

test("P2.13: limits fit a samiti on one Wi-Fi: failures only for sign-in, per singer and device, IPv6 by /64", async () => {
  const { EventEmitter } = require("events");
  const security = require("../middleware/security");
  const { ipKey, rateLimit } = security;
  assert.equal(ipKey({ ip: "2001:db8:abcd:12::1" }), ipKey({ ip: "2001:db8:abcd:12:ffff::9" }), "one /64");
  assert.notEqual(ipKey({ ip: "2001:db8:abcd:12::1" }), ipKey({ ip: "2001:db8:abcd:13::1" }));
  assert.equal(ipKey({ ip: "::ffff:203.0.113.5" }), "203.0.113.5");
  assert.equal(ipKey({ ip: "2001:db8::1" }), "2001:db8:0:0::/64");

  // A limiter that counts failures only (fake requests: status decided by the "handler").
  const call = (mw, req, status) =>
    new Promise((resolve) => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.setHeader = () => {};
      res.status = (c) => ((res.statusCode = c), res);
      res.json = () => (resolve(res.statusCode), res);
      res.send = res.json;
      mw(req, res, () => {
        res.statusCode = status;
        res.emit("finish");
        resolve(status);
      });
    });
  const onlyFailures = rateLimit({ windowMs: 60000, max: 3, refundIf: (q, r) => r.statusCode < 400 });
  const req = { ip: "198.51.100.7", headers: {}, path: "/api/x" };
  for (let i = 0; i < 10; i++) assert.equal(await call(onlyFailures, req, 200), 200, "successes are free");
  for (let i = 0; i < 3; i++) assert.equal(await call(onlyFailures, req, 403), 403);
  assert.equal(await call(onlyFailures, req, 200), 429, "the 4th attempt after 3 failures waits");
  // A burst still being answered takes its slots at once: the 4th parallel request waits.
  const burst = rateLimit({ windowMs: 60000, max: 3, refundIf: (q, r) => r.statusCode < 400 });
  const pending = [];
  const held = (mw) =>
    new Promise((resolve) => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.setHeader = () => {};
      res.status = (c) => ((res.statusCode = c), res);
      res.json = () => (resolve(res.statusCode), res);
      mw({ ip: "198.51.100.9", headers: {}, path: "/api/x" }, res, () => {
        pending.push(res);
        resolve("passed");
      });
    });
  const outcomes = [];
  for (let i = 0; i < 5; i++) outcomes.push(await held(burst));
  assert.deepEqual(outcomes, ["passed", "passed", "passed", 429, 429]);
  pending.forEach((res) => res.emit("finish"));

  // Submissions are per singer: two singers behind one address each have their own budget.
  const submitFor = (id) => ({ ip: "198.51.100.8", headers: {}, path: "/submit-form", session: { singer: { id } } });
  for (let i = 0; i < 30; i++) assert.equal(await call(security.bhajanSubmitLimit, submitFor(901), 200), 200);
  assert.equal(await call(security.bhajanSubmitLimit, submitFor(901), 200), 429);
  assert.equal(await call(security.bhajanSubmitLimit, submitFor(902), 200), 200, "the next singer is not held up");

  // Real sign-ins: 16 successful ones from one address all go through (the 16th was refused before).
  const id = await makeSinger("Wifi Probe", "4826");
  const hall = singerClient("10.213.0.1");
  await hall.open();
  for (let i = 0; i < 16; i++) assert.equal((await hall.signIn({ singer_id: id, pin: "4826" })).status, 200, `sign-in ${i + 1}`);

  // The plan PDF is built once per plan and its route is limited per address.
  const planner = require("../controllers/plannerController");
  const before = planner.__planPdfBuilds();
  const pdf = () => request(app).get("/plan-view/pdf?session_date=2026-12-03").set("X-Forwarded-For", "10.213.0.2");
  assert.equal((await pdf()).status, 200);
  assert.equal((await pdf()).status, 200);
  assert.equal(planner.__planPdfBuilds(), before + 1, "the same plan reuses its PDF");
  let last = 200;
  for (let i = 0; i < 60 && last !== 429; i++) last = (await pdf()).status;
  assert.equal(last, 429, "a PDF flood from one address is cut off");

  // A studio project (2 MB of JSON) is read only after the admin check.
  const visitor = singerClient("10.213.0.3");
  await visitor.open();
  const anon = await visitor.agent
    .post("/api/admin/live-stream/projects")
    .set("X-CSRF-Token", visitor.csrf)
    .set("Content-Type", "application/json")
    .send("{not json");
  assert.equal(anon.status, 401, "refused before its body is parsed (a parse error would be 400)");
  const superAdmin = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.213.0.4");
  const big = await superAdmin.postJson("/api/admin/live-stream/projects", { manifest: { title: "Big", notes: "a".repeat(300000) } });
  assert.notEqual(big.status, 413, "an admin's large project is still accepted for parsing");
  const bad = await superAdmin.agent
    .post("/api/admin/live-stream/projects")
    .set("X-CSRF-Token", superAdmin.csrf)
    .set("Content-Type", "application/json")
    .send("{not json");
  assert.equal(bad.status, 400);
});

test("P2.14: Secure cookies over HTTPS, no tokens from the address, POST-only sign-out, admin sessions that end", async () => {
  const bcrypt = require("bcrypt");
  const AdminUser = require("../models/AdminUser");
  const sequelize = require("../config/database");
  const probe = await AdminUser.create({
    username: "p214_super",
    display_name: "Session Probe",
    password_hash: await bcrypt.hash("Probe#Pass12345", 10),
    role: "super_admin",
    is_active: true
  });
  const login = async (ip, proto) => {
    const agent = request.agent(app).set("X-Forwarded-For", ip);
    if (proto) agent.set("X-Forwarded-Proto", proto);
    const page = await agent.get("/admin-login");
    const res = await agent.post("/admin-login").type("form").send({ username: "p214_super", password: "Probe#Pass12345", _csrf: extractCsrf(page.text) });
    assert.equal(res.status, 200);
    return { agent, res };
  };
  const sessionCookie = (res) => (res.headers["set-cookie"] || []).find((c) => c.startsWith("connect.sid=")) || "";

  // The session cookie is Secure when the request came over HTTPS (as Railway's proxy reports it).
  assert.match(sessionCookie((await login("10.214.0.1", "https")).res), /;\s*Secure/i);
  const plain = await login("10.214.0.2", null);
  assert.ok(sessionCookie(plain.res) && !/;\s*Secure/i.test(sessionCookie(plain.res)), "plain http (local dev) still works");

  // A CSRF token in the address is not accepted (it ends up in logs and history).
  const visitor = singerClient("10.214.0.3");
  await visitor.open();
  const viaQuery = await visitor.agent
    .post(`/api/singer/login?_csrf=${encodeURIComponent(visitor.csrf)}`)
    .set("Accept", "application/json")
    .send({ singer_id: 1, pin: "1234" });
  assert.equal(viaQuery.status, 403);

  // Signing out is a POST: a link or an image elsewhere cannot sign a singer out.
  const id = await makeSinger("Logout Probe", "4826");
  const phone = singerClient("10.214.0.4");
  await phone.open();
  assert.equal((await phone.signIn({ singer_id: id, pin: "4826" })).status, 200);
  assert.equal((await phone.agent.get("/singer/logout")).status, 302);
  assert.equal((await songbook(phone)).status, 200, "a GET does not sign out");
  assert.equal((await phone.agent.post("/singer/logout").type("form").send({ _csrf: phone.csrf })).status, 302);
  assert.equal((await songbook(phone)).status, 401);

  // Admin accounts change only after a sign-in in the last 12 hours; after 30 days the session ends.
  const dummy = await AdminUser.create({ username: "p214_dummy", display_name: "Dummy", password_hash: "x", role: "admin", is_active: true });
  const csrf = extractCsrf((await plain.agent.get("/admin")).text);
  const toggle = () => plain.agent.post(`/admin/admin-users/${dummy.id}/toggle-active`).type("form").send({ _csrf: csrf });
  const signedInAgo = async (ms) => {
    const [rows] = await sequelize.query("SELECT sid, data FROM Sessions");
    for (const row of rows) {
      const data = JSON.parse(row.data);
      if (data.adminUserId !== probe.id) continue;
      data.adminSignedInAt = Date.now() - ms;
      await sequelize.query("UPDATE Sessions SET data = :data WHERE sid = :sid", { replacements: { data: JSON.stringify(data), sid: row.sid } });
    }
  };
  assert.equal((await toggle()).status, 302, "fresh sign-in");
  await signedInAgo(13 * 60 * 60 * 1000);
  const stale = await toggle();
  assert.equal(stale.status, 403);
  assert.match(stale.text, /sign in again/i);
  assert.equal((await plain.agent.get("/admin")).status, 200, "the rest of the admin still works");
  await signedInAgo(31 * 24 * 60 * 60 * 1000);
  const expired = await plain.agent.get("/admin");
  assert.equal(expired.status, 302);
  assert.match(expired.headers.location, /admin-login/);

  // The well-known test admin (testadmin / testadmin123) needs an explicit flag, even under NODE_ENV=test.
  const { initializeSuperAdmin } = require("../services/databaseInitializer");
  const saved = [process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS];
  const supers = (await AdminUser.findAll({ where: { role: "super_admin", is_active: true }, raw: true })).map((a) => a.id);
  const admins = await AdminUser.count();
  try {
    delete process.env.SUPER_ADMIN_USER;
    delete process.env.SUPER_ADMIN_PASS;
    await AdminUser.update({ is_active: false }, { where: { id: supers } });
    await assert.rejects(initializeSuperAdmin(), /must be configured/);
    assert.equal(await AdminUser.count(), admins, "no account was made");
  } finally {
    [process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS] = saved;
    await AdminUser.update({ is_active: true }, { where: { id: supers } });
  }
});

test("P2.15: sign-in and recovery do not tell which accounts exist; tickets show only their own fields and owners", async () => {
  const bcrypt = require("bcrypt");
  const { OAuth2Client } = require("google-auth-library");
  const BhajanReport = require("../models/BhajanReport");

  // An unknown username costs the same bcrypt work as a wrong password.
  const realCompare = bcrypt.compare;
  let compares = 0;
  bcrypt.compare = function (...args) {
    compares++;
    return realCompare.apply(this, args);
  };
  try {
    const agent = request.agent(app).set("X-Forwarded-For", "10.215.0.1");
    const page = await agent.get("/admin-login");
    const res = await agent.post("/admin-login").type("form").send({ username: "nobody_like_this", password: "x", _csrf: extractCsrf(page.text) });
    assert.equal(res.status, 401);
    assert.equal(compares, 1);
  } finally {
    bcrypt.compare = realCompare;
  }
  // ... at the cost real admin passwords use (12), not the PINs' 10.
  const { DUMMY_ADMIN_BCRYPT_HASH } = require("../services/securityHelpers");
  assert.equal(bcrypt.getRounds(DUMMY_ADMIN_BCRYPT_HASH), 12);
  assert.ok(require("fs").readFileSync(require("path").join(__dirname, "../controllers/authController.js"), "utf8").includes("bcrypt.compare(password, DUMMY_ADMIN_BCRYPT_HASH)"));

  // Forgot password: the same next page for an unknown name and a name without Google, naming nobody.
  const realVerify = OAuth2Client.prototype.verifyIdToken;
  const realClientId = process.env.GOOGLE_CLIENT_ID;
  OAuth2Client.prototype.verifyIdToken = async ({ idToken }) => ({ getPayload: () => JSON.parse(idToken) });
  process.env.GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
  try {
    const answers = [];
    for (const [i, username] of [["1", "nobody_like_this"], ["2", "regular_admin"]]) {
      const agent = request.agent(app).set("X-Forwarded-For", `10.215.1.${i}`);
      const form = await agent.get("/forgot-password");
      const step = await agent.post("/forgot-password").type("form").send({ username, _csrf: extractCsrf(form.text) });
      assert.equal(step.status, 302, username);
      assert.equal(step.headers.location, "/forgot-password/google");
      const next = await agent.get("/forgot-password/google");
      assert.equal(next.status, 200);
      assert.ok(next.text.includes(`Recovering ${username}`));
      assert.ok(!next.text.includes("Test Super Admin") && !next.text.includes("Regular Admin"), "no display names");
      const tried = await agent
        .post("/auth/google/recovery")
        .set("X-CSRF-Token", extractCsrf(next.text))
        .send({ credential: JSON.stringify({ sub: "someone", email: "someone@example.com", email_verified: true }) });
      answers.push([tried.status, tried.body.error]);
    }
    assert.deepEqual(answers[0], answers[1], "one answer for both");
    assert.equal(answers[0][0], 403);
  } finally {
    OAuth2Client.prototype.verifyIdToken = realVerify;
    if (realClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = realClientId;
  }

  // Tickets: found by ticket, device or signed-in singer, never by name; only the reporter's fields.
  const ramesh = await makeSinger("Ramesh", "4826");
  const mk = (code, extra) =>
    BhajanReport.create({
      ticket_code: code,
      report_type: "general",
      bhajan_title: "General feedback",
      categories: JSON.stringify(["app_bug"]),
      description: "Something",
      reporter_name: "Ramesh",
      reporter_contact: "98765 43210",
      admin_notes: "internal: call him",
      visitor_id: "dev_other_ramesh_01",
      status: "open",
      ...extra
    });
  await mk("REP-OTHER01");
  await mk("REP-MINE001", { singer_id: ramesh, visitor_id: "dev_this_ramesh_01" });
  const client = singerClient("10.215.2.1");
  await client.open();
  assert.equal((await client.signIn({ singer_id: ramesh, pin: "4826" })).status, 200);
  const mine = await client.agent.get("/api/reports/my-reports").set("Accept", "application/json");
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.reports.map((r) => r.ticket_code), ["REP-MINE001"], "not the other Ramesh's ticket");
  const one = await request(app).get("/api/reports/ticket/REP-OTHER01").set("X-Forwarded-For", "10.215.2.2");
  assert.equal(one.status, 200);
  for (const hidden of ["admin_notes", "reporter_contact", "visitor_id", "singer_id", "reporter_name"]) {
    assert.ok(!(hidden in one.body), hidden);
    assert.ok(!(hidden in mine.body.reports[0]), hidden);
  }

  // A request id is echoed only when short and plain; the public live status names no admin.
  const long = await request(app).get("/api/live-stream/status").set("X-Request-Id", "x".repeat(5000));
  assert.match(String(long.headers["x-request-id"]), /^[0-9a-f-]{36}$/);
  const short = await request(app).get("/api/live-stream/status").set("X-Request-Id", "trace-42");
  assert.equal(short.headers["x-request-id"], "trace-42");
  const live = await request(app).get("/api/live-stream/status");
  assert.equal(live.status, 200);
  assert.ok(!("startedByName" in live.body));
  // ... nor the listeners' event feed.
  const liveService = require("../services/liveStreamService");
  await liveService.startStream({ title: "Feed probe", adminName: "Feed Probe Admin" });
  const written = [];
  const fakeReq = { on() {} };
  const fakeRes = { write: (chunk) => written.push(String(chunk)), on() {}, writableEnded: false, destroyed: false };
  try {
    liveService.addSseClient(fakeReq, fakeRes);
    assert.ok(written.length > 0 && written.every((c) => !c.includes("Feed Probe Admin")), "no admin name in the feed");
  } finally {
    liveService.shutdownLiveStream();
  }
});

test("P2.16: a redirect after sign-in stays on this site", async () => {
  const { safeRedirect } = require("../services/securityHelpers");
  const backslash = String.fromCharCode(92);
  for (const bad of ["/\t/evil.example", "/\n/evil.example", "/ /evil.example", "//evil.example", `/${backslash}evil.example`, "https://evil.example/", "javascript:alert(1)", ""]) {
    assert.equal(safeRedirect(bad, "/home"), "/home", JSON.stringify(bad));
  }
  for (const good of ["/my-hub", "/plan-view?session_date=2026-11-26", "/bhajan/12#lyrics"]) assert.equal(safeRedirect(good), good);

  const id = await makeSinger("Redirect Probe", "4826");
  const client = singerClient("10.216.0.1");
  await client.open();
  const res = await client.signIn({ singer_id: id, pin: "4826", redirect: "/\t/evil.example" });
  assert.equal(res.status, 200);
  assert.equal(res.body.redirect, "/submit-form");
});

test("P2.17: exports cannot carry formulas or calendar lines, genders are choices, a zip bomb is refused", async () => {
  const singerController = require("../controllers/singerController");
  const planner = require("../controllers/plannerController");
  const csv = singerController.__sanitizeCsvCell;
  assert.equal(csv("\t=HYPERLINK(\"x\")"), `"'\t=HYPERLINK(""x"")"`, "a leading tab");
  assert.equal(csv("@SUM(1)"), `"'@SUM(1)"`);
  assert.equal(csv("a\rb\nc"), `"a b c"`, "every line break is a space");
  assert.equal(csv("Asha Rao"), `"Asha Rao"`);
  const ics = planner.__escapeIcsText("Om\rSUMMARY:fake\r\nDESCRIPTION:x\n;,");
  assert.ok(!/[\r\n]/.test(ics), JSON.stringify(ics));

  // Genders are one of the choices (or none).
  const Singer = require("../models/Singer");
  const admin = await loginAs("regular_admin", "AdminPass#12345", "10.217.0.1");
  const add = (name, gender) => admin.agent.post("/api/admin/add-singer").type("form").send({ _csrf: admin.csrf, name, gender });
  await add("Gender Probe One", "<b>Robot</b>");
  await add("Gender Probe Two", "f");
  assert.equal((await Singer.findOne({ where: { name: "Gender Probe One" } })).gender, null);
  const two = await Singer.findOne({ where: { name: "Gender Probe Two" } });
  assert.equal(two.gender, "Female");
  await admin.agent.post(`/api/admin/edit-singer/${two.id}`).type("form").send({ _csrf: admin.csrf, name: "Gender Probe Two", gender: "Robot" });
  assert.equal((await Singer.findByPk(two.id)).gender, null, "editing too");
  const exported = await admin.agent.get("/admin/singers/export.csv");
  assert.equal(exported.status, 200);
  assert.ok(!exported.text.includes("Robot"));

  // A workbook whose directory says it unpacks to 200 MB is refused before it is opened.
  const { validateUploadBuffer } = require("../services/diwaliImportService");
  const name = Buffer.from("xl/workbook.xml");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(200 * 1024 * 1024, 24); // "unpacked size"
  central.writeUInt16LE(name.length, 28);
  const dirOffset = local.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + name.length, 12);
  eocd.writeUInt32LE(dirOffset, 16);
  const bomb = Buffer.concat([local, name, central, name, eocd]);
  assert.throws(() => validateUploadBuffer(bomb), /60 MB/);
  // One that declares 10 bytes but really unpacks to 70 MB is refused as well.
  const zlib = require("zlib");
  const packed = zlib.deflateRawSync(Buffer.alloc(70 * 1024 * 1024));
  const liarLocal = Buffer.alloc(30);
  liarLocal.writeUInt32LE(0x04034b50, 0);
  liarLocal.writeUInt16LE(20, 4);
  liarLocal.writeUInt16LE(8, 8); // deflate
  liarLocal.writeUInt32LE(packed.length, 18);
  liarLocal.writeUInt32LE(10, 22);
  liarLocal.writeUInt16LE(name.length, 26);
  const liarCentral = Buffer.alloc(46);
  liarCentral.writeUInt32LE(0x02014b50, 0);
  liarCentral.writeUInt16LE(20, 4);
  liarCentral.writeUInt16LE(20, 6);
  liarCentral.writeUInt16LE(8, 10);
  liarCentral.writeUInt32LE(packed.length, 20);
  liarCentral.writeUInt32LE(10, 24); // the lie
  liarCentral.writeUInt16LE(name.length, 28);
  liarCentral.writeUInt32LE(0, 42);
  const liarDirOffset = liarLocal.length + name.length + packed.length;
  const liarEnd = Buffer.alloc(22);
  liarEnd.writeUInt32LE(0x06054b50, 0);
  liarEnd.writeUInt16LE(1, 8);
  liarEnd.writeUInt16LE(1, 10);
  liarEnd.writeUInt32LE(liarCentral.length + name.length, 12);
  liarEnd.writeUInt32LE(liarDirOffset, 16);
  const liar = Buffer.concat([liarLocal, name, packed, liarCentral, name, liarEnd]);
  assert.throws(() => validateUploadBuffer(liar), /60 MB/);
  const ExcelJS = require("exceljs");
  const book = new ExcelJS.Workbook();
  book.addWorksheet("Bhajans").addRow(["Title", "Singer"]);
  const real = Buffer.from(await book.xlsx.writeBuffer());
  assert.doesNotThrow(() => validateUploadBuffer(real), "a real sheet passes");
});

test("P2.18: uploads keep to their session's folder and size, recordings to the bucket, the broadcast to an admin", async () => {
  const http = require("http");
  const WebSocket = require("ws");
  const live = require("../services/liveStreamService");
  const { verifyIngestUpgrade } = require("../app");
  const r2 = require("../services/r2UploadService");

  // Recording addresses: the bucket's public address or a path here, nothing else.
  const saved = process.env.CLOUDFLARE_R2_PUBLIC_URL;
  process.env.CLOUDFLARE_R2_PUBLIC_URL = "https://pub-test.r2.dev";
  try {
    assert.ok(r2.isAllowedAudioUrl("https://pub-test.r2.dev/recordings/2026-11-26/s1/final-master.mp3"));
    assert.ok(r2.isAllowedAudioUrl("/audio/2026-11-26.mp3"));
    for (const bad of [
      "https://evil.example/x.mp3",
      "https://pub-test.r2.dev.evil.example/x.mp3",
      "//evil.example/x.mp3",
      "https://pub-test.r2.dev/../x.mp3",
      "/\t/evil.example/x.mp3",
      "/\n/evil.example/x.mp3",
      "https://pub-test.r2.dev/a\tb.mp3"
    ]) {
      assert.ok(!r2.isAllowedAudioUrl(bad), JSON.stringify(bad));
    }
    const admin = await loginAs(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.218.0.1");
    const linked = await admin.postJson("/admin/api/sessions/2026-11-12/audio", { audio_url: "https://evil.example/x.mp3" });
    assert.equal(linked.status, 400);
    const published = await admin.postJson("/api/admin/live-stream/r2/publish", { session_date: "2026-11-12", audio_url: "https://evil.example/x.mp3", artifact_role: "final_master" });
    assert.equal(published.status, 400);
    assert.throws(() => r2.uploadKey("recordings/2026-11-12/s1/../final-master.mp3"), /recordings\//);
    assert.throws(() => r2.uploadKey("recordings/2026-11-13/s1/final-master.mp3", "2026-11-12"), /date/);
  } finally {
    if (saved === undefined) delete process.env.CLOUDFLARE_R2_PUBLIC_URL;
    else process.env.CLOUDFLARE_R2_PUBLIC_URL = saved;
  }

  // The broadcast: the token alone no longer opens it; it takes this site's admin session as well.
  const agent = request.agent(app).set("X-Forwarded-For", "10.218.0.2");
  const loginPage = await agent.get("/admin-login");
  const login = await agent.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: extractCsrf(loginPage.text)
  });
  const sessionCookie = (login.headers["set-cookie"] || []).map((c) => c.split(";")[0]).find((c) => c.startsWith("connect.sid="));
  assert.ok(sessionCookie);

  const server = http.createServer(app);
  live.attachLiveStreamWebSocket(server, { verifyUpgrade: verifyIngestUpgrade });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  let token = "";
  const open = (headers) =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live-stream/ingest?token=${encodeURIComponent(token)}`, { headers });
      ws.on("open", () => {
        ws.close();
        resolve("open");
      });
      ws.on("unexpected-response", (req, res) => resolve(res.statusCode));
      ws.on("error", () => resolve("error"));
    });
  try {
    ({ ingestToken: token } = await live.startStream({ title: "P2.18 probe" }));
    assert.equal(await open({}), 403, "the token alone");
    assert.equal(await open({ Origin: "https://evil.example", Cookie: sessionCookie }), 403, "another site");
    assert.equal(await open({ Origin: origin }), 403, "no admin session");
    assert.equal(await open({ Origin: origin, Cookie: sessionCookie }), "open", "the admin's studio");
  } finally {
    live.shutdownLiveStream();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("P2.7: a bad live-stream frame or an odd upgrade request cannot take the server down", async () => {
  const http = require("http");
  const net = require("net");
  const { EventEmitter } = require("events");
  const WebSocket = require("ws");
  const live = require("../services/liveStreamService");
  const server = http.createServer((req, res) => res.end("ok"));
  live.attachLiveStreamWebSocket(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    // A socket that fails before the handshake has a listener (an error without one is thrown).
    const handler = server.listeners("upgrade")[0];
    const fake = new EventEmitter();
    fake.write = () => {};
    fake.end = () => {}; // (an unknown token now goes through the handshake: P3.3's 4401)
    fake.destroy = () => {
      fake.destroyed = true;
    };
    handler({ url: "/ws/live-stream/ingest?token=x", headers: { host: "localhost" } }, fake, Buffer.alloc(0));
    assert.doesNotThrow(() => fake.emit("error", new Error("read ECONNRESET")));

    // An upgrade to another path is answered and closed, not held open.
    const reply = await new Promise((resolve, reject) => {
      let text = "";
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write(
          "GET /ws/other HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
      });
      const timer = setTimeout(() => {
        sock.destroy();
        resolve(`still open after 2 s: ${text}`);
      }, 2000);
      sock.on("data", (d) => (text += d));
      sock.on("close", () => {
        clearTimeout(timer);
        resolve(text);
      });
      sock.on("error", reject);
    });
    assert.match(reply, /^HTTP\/1\.1 404/);

    // A frame over the size limit closes that connection; the server stays up.
    const { ingestToken } = await live.startStream({ title: "P2.7 probe" });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live-stream/ingest?token=${encodeURIComponent(ingestToken)}`);
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("error", () => {});
    const closed = new Promise((resolve) => ws.once("close", (code) => resolve(code)));
    ws.send(Buffer.alloc(600 * 1024, 1));
    assert.equal(await closed, 1009, "message too big");
    const status = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/", agent: false }, (r) => {
        r.resume();
        resolve(r.statusCode);
      }).on("error", reject);
    });
    assert.equal(status, 200, "the server still answers");
  } finally {
    live.shutdownLiveStream();
    await new Promise((resolve) => server.close(resolve));
  }
});
