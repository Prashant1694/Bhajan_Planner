// Redesign R3: the other singer and public pages on Sandhya (bulletins, Archives, reports, my activity, the error
// pages, the offline page, the forgotten-password pages). Rendered as the app shows them and checked for their parts
// and their words, with no inline handler or style.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

process.env.BP_TEST_SHELL = "1";

let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

// A detail page as the app's sheet gets it (the fragment), without its scripts.
async function fragment(url, agent) {
  const res = await (agent || request(app)).get(url).set("X-App-Shell", "1");
  assert.equal(res.status, 200, url);
  return res.text;
}

function markupOf(page) {
  return page.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<template[\s\S]*?<\/template>/g, "");
}

function noInline(page, what) {
  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, `${what}: no inline handlers`);
  assert.doesNotMatch(markup, /\sstyle="/, `${what}: no inline styles`);
}

test("R3.1: the bulletins: each with its category's icon and colour, date, pinned and new marks, the start of its words", async () => {
  const Bulletin = require("../models/Bulletin");
  const now = new Date();
  const [pinned, plain] = await Bulletin.bulkCreate([
    { title: "R31 Pinned <Event>", content: "Line one\nLine two", category: "event", status: "published", is_pinned: true, published_at: now },
    { title: "R31 Older update", content: "x".repeat(300), category: "update", status: "published", is_pinned: false, published_at: new Date(now - 20 * 86400000) }
  ]);
  const page = await fragment("/bulletins");
  assert.match(page, /data-page-title="Bulletins"/);
  assert.match(page, /<h1 class="sd-title-2">Bulletins<\/h1>/);
  const at = page.indexOf(`href="/bulletins/${pinned.id}"`);
  assert.ok(at > 0);
  const row = page.slice(page.lastIndexOf("<li", at), page.indexOf("</li>", at));
  assert.match(row, /<span class="sd-tile-icon sd-tone-devi" aria-hidden="true"><svg[^>]+><use href="[^"]+#calendar"><\/use><\/svg><\/span>/);
  assert.match(row, /Pinned<\/span>/);
  assert.match(row, /<span class="sd-status sd-status--open">New<\/span>/);
  assert.match(row, /R31 Pinned &lt;Event&gt;/);
  const older = page.slice(page.indexOf(`href="/bulletins/${plain.id}"`));
  assert.match(older.slice(0, 900), /<span class="sd-news__text">x{157}…<\/span>/, "the start of the words");
  noInline(page, "/bulletins");

  const one = await fragment(`/bulletins/${pinned.id}`);
  assert.match(one, /<h1 class="sd-title-2 sd-news__headline">R31 Pinned &lt;Event&gt;<\/h1>/);
  assert.match(one, /<div class="sd-card sd-card--pad sd-news__body">Line one<br>Line two<\/div>/);
  assert.match(one, /<a class="sd-btn sd-btn--ghost sd-btn--sm sd-news__all" href="\/bulletins">/);
  noInline(one, "/bulletins/:id");
  await Bulletin.destroy({ where: { id: [pinned.id, plain.id] } });
});

test("R3.2: the Archives: sessions as cards with their bhajans, search and date, older sessions from the page's data", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const rows = [];
  for (let i = 0; i < 14; i++) {
    const d = new Date(Date.UTC(2025, 0, 2 + i * 7)).toISOString().slice(0, 10);
    rows.push({ session_date: d, singer_name: `R32 Singer ${i}`, gender: "Male", title: `R32 Bhajan ${i}`, deity: "Sai", scale: "5", speed: "Fast" });
  }
  await BhajanSubmission.bulkCreate(rows);
  const page = await fragment("/database?search=R32");
  assert.match(page, /<div class="sd-chrome sd-page sd-archive" data-archive-root data-shown="12" data-testid="archives-page">/);
  assert.match(page, /<h1 class="sd-title-2">Archives<\/h1>/);
  assert.match(page, /<input type="search" id="archiveSearchInput" data-testid="archive-search" placeholder="Bhajan or singer" value="R32"/);
  const cards = page.match(/<section class="sd-card sd-archive__session history-session" data-date="\d{4}-\d{2}-\d{2}">/g) || [];
  assert.equal(cards.length, 12, "twelve with the page");
  assert.match(page, /<span class="sd-key sd-key--soft" data-slot="key">5 · G<\/span>/);
  const data = JSON.parse(page.match(/<script id="remainingSessionsData" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  assert.ok(data.length >= 2, "the older ones come as data");
  assert.match(page, /<template id="archiveSessionTemplate">/);
  assert.match(page, /<script src="\/js\/archives\.js\?v=\d+"><\/script>/);
  noInline(page, "/database");
  await BhajanSubmission.destroy({ where: { title: rows.map((r) => r.title) } });
});

test("R3.3: reports and feedback: a new report in plain categories, a ticket by its code, this phone's tickets", async () => {
  const page = await fragment("/my-reports?new=1&cat=missing_bhajan&from=/master-bank");
  assert.match(page, /<div class="sd-chrome sd-page sd-reports" data-reports-root data-testid="reports-page">/);
  assert.match(page, /<h1 class="sd-title-2">Reports and feedback<\/h1>/);
  assert.match(page, /<section class="sd-card sd-card--pad sd-reports__composer" id="generalReportComposer" aria-labelledby="genReportTitle">/, "open when asked for");
  assert.match(page, /<input type="checkbox" name="genCat" value="missing_bhajan" checked>/);
  for (const v of ["app_bug", "suggestion", "session_audio", "account_notif", "general_other"]) assert.ok(page.includes(`value="${v}"`), v);
  assert.match(page, /<input type="hidden" id="genPageContext" value="\/master-bank">/);
  assert.match(page, /<label for="ticketCodeInput" class="sd-visually-hidden">Find a ticket by its code<\/label>/);
  assert.match(page, /<template id="ticketTemplate">/);
  assert.match(page, /<script src="\/js\/my-reports\.js\?v=\d+"><\/script>/);
  noInline(page, "/my-reports");
  const closed = await fragment("/my-reports");
  assert.match(closed, /id="generalReportComposer" aria-labelledby="genReportTitle" hidden>/, "closed otherwise");
});

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}

async function signedInSinger() {
  const agent = request.agent(app);
  const login = await agent.get("/singer/login");
  const ok = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(ok.status, 200);
  return agent;
}

test("R3.4: My activity in plain words: each step named, by day, repeats folded, the app's own calls left out", () => {
  const { activityDays } = require("../services/activityWords");
  const now = new Date("2026-11-26T14:00:00Z"); // a Thursday, 7:30 pm in India
  const row = (action, page_url, details, iso) => ({ action, page_url, details, created_at: new Date(iso) });
  const days = activityDays(
    [
      row("VIEW_MASTER_BHAJAN_BANK", "/master-bank", "Test Singer visited Master Bhajan Bank", "2026-11-26T13:50:00Z"),
      row("VIEW_MASTER_BHAJAN_BANK", "/master-bank?deity=Sai", "Test Singer visited Master Bhajan Bank", "2026-11-26T13:45:00Z"),
      row("VIEW_API_SYSTEM", "/api/master-bhajans/catalog.json", "Test Singer visited API System", "2026-11-26T13:44:00Z"),
      row("VIEW_GENERAL", "/my-activity", "Test Singer visited General", "2026-11-26T13:43:00Z"),
      row("VIEW_MASTER_BHAJAN_BANK", "/master-bank", "Test Singer visited Master Bhajan Bank", "2026-11-26T13:40:00Z"),
      row("SUBMIT_BHAJAN", "/submit-form", 'Test Singer submitted "Om "Sai" Ram" for Sai', "2026-11-26T13:30:00Z"),
      row("SUBMIT_BHAJAN", "/api/reports/submit", 'Test Singer submitted "Bhajan"', "2026-11-25T10:01:00Z"),
      row("REPORT_SUBMITTED", "/api/reports/submit", '[General] Report REP-1234 filed for "x"', "2026-11-25T10:00:00Z"),
      row("POST__API_SINGER_AVAILABILITY", "/api/singer/availability", "Test Singer performed action on API System", "2026-11-19T11:00:00Z"),
      row("UPDATE_SCALE", "/api/singer/profile/scale", "Test Singer set preferred pitch scale to 5 Kattai", "2026-11-19T10:00:00Z"),
      row("USER_LOGIN", "/api/singer/login", "Test Singer logged in successfully", "2026-11-19T09:00:00Z"),
      row("POST__ADMIN_X", "/admin/x", "Test Singer performed action on Admin Dashboard", "2026-11-19T08:00:00Z")
    ],
    now
  );
  assert.deepEqual(days.map((d) => d.label), ["Today", "Yesterday", "Thursday 19 November"]);
  assert.deepEqual(
    days[0].steps.map((s) => [s.text, s.times, s.icon, s.tone]),
    [
      ["Opened the Songbook", 3, "book", "other"],
      ["Marked “Om \"Sai\" Ram” (Sai)", 1, "mic", "sai"]
    ],
    "a page opened again and again is one row; the app's data call and My activity itself are not steps"
  );
  assert.equal(days[0].steps[0].time, "7:20 PM", "the newest time, in India's time (no break before PM; written as the app writes a time)");
  assert.deepEqual(days[1].steps.map((s) => s.text), ["Sent report REP-1234"], "a report is named once");
  assert.deepEqual(days[2].steps.map((s) => s.text), [
    "Changed the Thursdays you are away",
    "Set your usual pitch to 5 Kattai",
    "Signed in",
    "Made a change in the admin pages"
  ]);
});

test("R3.4: My activity: the person, then each day's steps; a visitor is asked to sign in", async () => {
  const ActivityLog = require("../models/ActivityLog");
  const agent = await signedInSinger();
  const base = { session_id: "r34-test", user_type: "singer", username: "Test Singer", section: "General" };
  await ActivityLog.bulkCreate([
    { ...base, action: "VIEW_API_SYSTEM", page_url: "/api/r34-data.json", method: "GET", details: "x" },
    { ...base, action: "SUBMIT_BHAJAN", page_url: "/submit-form", method: "POST", details: 'Test Singer submitted "R34 <Bhajan>" for Sai' }
  ]);
  const page = await fragment("/my-activity", agent);
  assert.match(page, /data-page-title="My activity"/);
  assert.match(page, /<div class="sd-chrome sd-page sd-activity" data-testid="activity-page">/);
  assert.match(page, /<h1 class="sd-title-2">My activity<\/h1>/);
  assert.match(page, /<span class="sd-avatar sd-avatar--lg sd-tone-krishna" aria-hidden="true">T<\/span>/);
  assert.match(page, /<p class="sd-subheading">Test Singer<\/p>/);
  assert.match(page, /<h2 class="sd-label sd-activity__day-name" id="activityDay0">Today<\/h2>/);
  assert.match(page, /<p class="sd-row__title sd-activity__text">Marked “R34 &lt;Bhajan&gt;” \(Sai\)<\/p>/);
  assert.doesNotMatch(page, /r34-data/, "the app's own data calls are not steps");
  noInline(page, "/my-activity");
  const visitor = await request(app).get("/my-activity");
  assert.equal(visitor.status, 302);
  assert.match(visitor.headers.location, /^\/singer\/login\?redirect=%2Fmy-activity/);
  await ActivityLog.destroy({ where: { session_id: "r34-test" } });
});

test("R3.4: a bhajan or a bulletin that is not there: the page's title, why, and the way on", async () => {
  const bhajan = await request(app).get("/bhajan/987654").set("X-App-Shell", "1");
  assert.equal(bhajan.status, 404);
  assert.match(bhajan.text, /<div class="sd-chrome sd-page sd-state" data-testid="not-found-page">/);
  assert.match(bhajan.text, /<h1 class="sd-title-3">Bhajan not found<\/h1>/);
  assert.match(bhajan.text, /<p class="sd-state__message">The requested bhajan could not be found or has been archived\.<\/p>/);
  assert.match(bhajan.text, /<a class="sd-btn sd-btn--primary" href="\/master-bank">Open the Songbook<\/a>/);
  assert.match(bhajan.text, /<a class="sd-btn" href="\/">Home<\/a>/);
  noInline(bhajan.text, "a missing bhajan");
  const bulletin = await request(app).get("/bulletins/987654").set("X-App-Shell", "1");
  assert.equal(bulletin.status, 404);
  assert.match(bulletin.text, /<h1 class="sd-title-3">Bulletin not found<\/h1>/);
  assert.match(bulletin.text, /<a class="sd-btn sd-btn--primary" href="\/bulletins">All bulletins<\/a>/);
});

test("R3.4: the error page on Sandhya: what happened, the ways on as full-page links; no inline handler or style", async () => {
  const page = await request(app).get("/no-such-page-r34").set("Host", "bp.test").set("Referer", "http://bp.test/bulletins");
  assert.equal(page.status, 404);
  const start = page.text.indexOf('<div class="sd-chrome sd-page sd-state bp-error-page">');
  assert.ok(start > 0, "the error page's frame");
  const part = page.text.slice(start, page.text.indexOf('data-role="error-home"', start) + 120);
  assert.match(part, /<span class="sd-empty__icon sd-state__icon--warn" aria-hidden="true"><svg class="sd-icon"/);
  assert.match(part, /<h1 class="sd-title-3" data-role="error-title">Page not found<\/h1>/);
  assert.match(part, /<p class="sd-state__message" data-role="error-message">/);
  assert.match(part, /<a href="\/bulletins" data-no-shell="1" class="sd-btn" data-role="error-back">Go back<\/a>/);
  assert.match(part, /<a href="\/" data-no-shell="1" class="sd-btn sd-btn--ghost" data-role="error-home">Home<\/a>/);
  noInline(part, "the error page");
});

test("R3.4: the offline page: the app's own sheets (kept by the service worker), a link that tries again, nothing inline", () => {
  const fs = require("fs");
  const path = require("path");
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "offline.html"), "utf8");
  assert.doesNotMatch(html, /<style/, "no style block");
  assert.doesNotMatch(html, /\sstyle="/, "no inline styles");
  assert.doesNotMatch(html, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(html, /<script>/, "no inline script");
  assert.match(html, /<body class="sd-root">/);
  // Its words in English, Hindi and Gujarati: the one the device chose shows (multilingual module L1).
  assert.match(html, /<h1 class="sd-title-3"><span data-l="en">You are offline<\/span><span data-l="hi" lang="hi">[^<]+<\/span><span data-l="gu" lang="gu">[^<]+<\/span><\/h1>/);
  assert.match(html, /<a class="sd-btn sd-btn--primary" href=""><span data-l="en">Try again<\/span>/);
  const sw = fs.readFileSync(path.join(__dirname, "..", "public", "sw.js"), "utf8");
  const kept = new Set([...sw.matchAll(/"(\/[^"?]+)(?:\?v=[^"]*)?"/g)].map((m) => m[1]));
  const used = [...html.matchAll(/(?:href|src)="(\/(?:css|js)\/[^"]+)"/g)].map((m) => m[1]);
  // (Release plan S5: and the script that lists what is kept on the phone.)
  assert.equal(used.length, 7, "the theme script, the list of kept pages and five sheets");
  for (const u of used) assert.ok(kept.has(u), `${u} is kept for use offline`);
  assert.ok(kept.has("/offline.html"));
  assert.doesNotMatch(sw, /onclick=/, "the worker's own last-resort page has no handler either");
});

// The page's own markup (the layout around it has scripts of its own until R6).
function viewPart(page, start, end) {
  const from = page.indexOf(start);
  assert.ok(from > 0, start);
  const to = page.indexOf(end, from);
  assert.ok(to > from, end);
  return page.slice(from, to + end.length);
}

test("R3.5: a forgotten admin password: three steps on Sandhya, the Google step without inline script", async () => {
  const agent = request.agent(app).set("X-Forwarded-For", "10.35.0.1");
  const first = await agent.get("/forgot-password");
  assert.equal(first.status, 200);
  assert.match(first.text, /<title>Forgotten password/);
  const one = viewPart(first.text, '<div class="sd-chrome sd-page sd-auth" data-testid="recovery-page">', "Back to sign in</a>");
  assert.match(one, /<p class="sd-label">Step 1 of 3<\/p>/);
  assert.match(one, /<h1 class="sd-title-2">Forgotten password<\/h1>/);
  assert.match(one, /<label class="sd-field__label" for="forgotUsername">Username<\/label>/);
  assert.match(one, /<input class="sd-input" type="text" id="forgotUsername" name="username" autocomplete="username"/);
  assert.match(one, /<form class="sd-auth__form" method="POST" action="\/forgot-password">/);
  assert.match(one, /href="\/admin-login"/);
  noInline(one, "/forgot-password");

  const step = await agent.post("/forgot-password").type("form").send({ username: "nobody_r35", _csrf: csrfOf(first.text) });
  assert.equal(step.status, 302);
  const google = await agent.get("/forgot-password/google");
  assert.equal(google.status, 200);
  const two = viewPart(google.text, '<div class="sd-chrome sd-page sd-auth" data-testid="recovery-google-page">', '<script src="https://accounts.google.com/gsi/client" async defer></script>');
  assert.match(two, /<h1 class="sd-title-2">Continue with Google<\/h1>/);
  assert.match(two, /<p class="sd-meta">Recovering nobody_r35<\/p>/);
  assert.match(two, /<div class="sd-auth__google" id="recoveryGoogleButton" data-client-id="[^"]*"><\/div>/);
  assert.match(two, /<p class="sd-auth__error" id="recoveryGoogleError" role="alert" hidden><\/p>/);
  assert.match(two, /<script src="\/js\/password-recovery\.js\?v=\d+"><\/script>/);
  assert.doesNotMatch(two, /<script(?![^>]*\bsrc=)[^>]*>/, "no inline script");
  noInline(two, "/forgot-password/google");

  const html = await new Promise((resolve, reject) =>
    app.render("forgot-password-reset", { pageTitle: "A new password", error: "The two passwords are not the same." }, (err, out) => (err ? reject(err) : resolve(out)))
  );
  assert.match(html, /<p class="sd-label">Step 3 of 3<\/p>/);
  assert.match(html, /<p class="sd-auth__error" role="alert">The two passwords are not the same\.<\/p>/);
  assert.match(html, /<label class="sd-field__label" for="resetPassword">New password<\/label>/);
  assert.match(html, /<input class="sd-input" type="password" id="resetPassword" name="password" autocomplete="new-password" minlength="10" required aria-describedby="resetPasswordHint">/);
  assert.match(html, /<label class="sd-field__label" for="resetConfirm">The same again<\/label>/);
  assert.match(html, /name="confirmPassword" autocomplete="new-password"/);
  noInline(html, "/forgot-password/reset");

  // The Google step's script: the security token on its request, and only this app's own next step.
  const script = require("fs").readFileSync(require("path").join(__dirname, "..", "public", "js", "password-recovery.js"), "utf8");
  assert.match(script, /"X-CSRF-Token": csrfToken\(\)/);
  assert.match(script, /next\.startsWith\("\/"\) && !next\.startsWith\("\/\/"\)/);
});
