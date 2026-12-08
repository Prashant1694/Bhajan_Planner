// Redesign R2: the singer core screens on Sandhya. Rendered with the app shell on (BP_TEST_SHELL), as the app shows
// them, and checked for their parts, their words, and that they keep to the rules: no inline handler or style, the
// hooks the browser checks use (tests/e2e/testids.js).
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

// The page in its pane: from the fragment's root to the end of the panes (the frame around it is not the page's).
function pageOf(html) {
  const start = html.indexOf('<div class="shell-fragment-root"');
  const end = html.lastIndexOf("</main>");
  assert.ok(start > 0 && end > start, "the page is in a pane");
  return html.slice(start, end);
}

function markupOf(page) {
  // Its markup without its script (a script may build markup, but it is not the page's own).
  return page.replace(/<script[\s\S]*?<\/script>/g, "");
}

test("R2.1: the welcome screen: Swami on the evening sky, the name, then the PIN pad", async () => {
  const res = await request(app).get("/singer/login");
  assert.equal(res.status, 200);
  const page = pageOf(res.text);
  assert.match(page, /<div class="sd-chrome sd-page sd-signin" data-singer-login-root id="sl_[a-z0-9]+_root">/);
  assert.match(page, /<section class="sd-sky sd-signin__hero" aria-labelledby="sl_[a-z0-9]+_title">/);
  assert.match(page, /<h1 class="sd-title-1" id="sl_[a-z0-9]+_title">Bhajan Planner<\/h1>/);

  // Swami's photo with the alt text from its credits, in the first view; the mandir and the lotus are drawn.
  const { photo } = require("../services/photoCredits");
  assert.ok(page.includes(`alt="${photo("brindavan").alt}"`));
  assert.match(page, /<source type="image\/avif" srcset="\/images\/swami\/brindavan-320\.avif 320w, /);
  assert.match(page, /class="sd-hero-art__photo"[^>]+fetchpriority="high"/);
  assert.equal((page.match(/<svg class="sd-hero-art__(mandir|lotus)" viewBox="[^"]+" aria-hidden="true" focusable="false">/g) || []).length, 2);

  // The name, then the pad: ten digits, a delete key with a name, four dots, a status for screen readers.
  assert.match(page, /<select class="sd-select" id="sl_[a-z0-9]+_singerSelect" data-role="singer-select" data-testid="signin-name" required>/);
  assert.match(page, /<option value="">Choose your name<\/option>/);
  assert.equal((page.match(/<button type="button" class="sd-pad__key" data-digit="\d">/g) || []).length, 10);
  assert.match(page, /data-pin-back><svg[^>]+aria-label="Delete the last number"/);
  assert.equal((page.match(/<span class="sd-pin__dot"><\/span>/g) || []).length, 4);
  assert.match(page, /data-pin data-length="4" data-role="pin-box" data-testid="signin-pad" tabindex="-1"/);
  assert.match(page, /<p class="sd-visually-hidden" aria-live="polite" data-pin-status><\/p>/);
  assert.match(page, /data-role="pin-section" hidden>/, "the pad waits for a name");
  assert.match(page, /data-role="setup-group" hidden>/);
  assert.match(page, /data-role="setup-toggle">First time here\? I have a setup code</);
  assert.match(page, /data-role="login-submit-btn" disabled>Choose your name to continue</);
  assert.match(page, /Ask a bhajan coordinator: they can give you a new setup code\./);

  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
  assert.doesNotMatch(markup, /Singer Verification|Search or Select|&mdash;/, "plain words");
});

test("R2.1: the script signs in on four numbers, sends a first PIN twice with the setup code, never asks whether a name has a PIN", async () => {
  // The page's script is a file since redesign R6.1 (no inline script).
  const page = pageOf((await request(app).get("/singer/login")).text);
  assert.match(page, /<script src="\/js\/singer-login\.js\?v=\d+"><\/script>/);
  const script = require("fs").readFileSync(require("path").join(__dirname, "../public/js/singer-login.js"), "utf8");
  assert.match(script, /pinBox\.addEventListener\('bp:pin'/);
  assert.match(script, /body\.setup_code = setupCode;\s*body\.confirm_pin = confirmPinVal;/);
  assert.match(script, /localStorage\.getItem\('bp_singer_id'\)/, "welcome back: the name used on this device last");
  assert.doesNotMatch(script, /hasPin|\/pin-status/, "no request that tells whether a name has a PIN");
});

test("R2.1: after 90 days it says why the PIN is asked again; the tab's title is plain", async () => {
  const res = await request(app).get("/singer/login?expired=true");
  assert.match(pageOf(res.text), /<p class="sd-signin__note" role="status">.*It has been 90 days since you last typed your PIN on this device\./s);
  assert.match(res.text, /<title>Sign in<\/title>/);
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

test("R2.2: Home for a visitor: the evening sky, the session card with where marking stands, tiles, bulletins, contact", async () => {
  const res = await request(app).get("/");
  assert.equal(res.status, 200);
  const page = pageOf(res.text);
  assert.match(page, /<div class="sd-chrome sd-page sd-home" data-home-root>/);
  assert.match(page, /<h1 class="sd-title-1" id="homeGreeting">Sai Ram<\/h1>/);
  assert.match(page, /class="sd-hero-art sd-home__art"/);
  // Home's banner has the mandir and the lotus but no photo of Swami (the user's wish, 2026-12-08).
  const homeArt = page.slice(page.indexOf('class="sd-hero-art sd-home__art"'), page.indexOf("</section>", page.indexOf('class="sd-hero-art sd-home__art"')));
  assert.equal((homeArt.match(/<svg class="sd-hero-art__(mandir|lotus)"/g) || []).length, 2);
  assert.doesNotMatch(homeArt, /<picture>|<img|\/images\/swami\//, "no photo in Home's banner");

  // The coming session: its date box, a state the server worked out, and (unless it is on now) a countdown.
  const state = (page.match(/data-testid="home-session" data-state="([a-z]+)"/) || [])[1];
  assert.ok(["open", "opens", "locked", "closed", "today", "live"].includes(state), `session state ${state}`);
  assert.match(page, /<div class="sd-datebox" aria-hidden="true"><span class="sd-datebox__month">[A-Z]{3}<\/span><span class="sd-datebox__date">\d{1,2}<\/span><span class="sd-datebox__day">[A-Z]{3}<\/span><\/div>/);
  if (state !== "live") assert.match(page, /role="timer" aria-live="off" aria-label="Starts [^"]+" data-countdown="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z"/);
  if (state === "open") {
    assert.match(page, /Marking closes [A-Z][a-z]+day at 11:59 PM\./);
    assert.match(page, /href="\/submit-form\?session_date=\d{4}-\d{2}-\d{2}" data-testid="home-mark">/);
  }
  assert.doesNotMatch(page, /data-testid="home-offering"/, "a visitor has no bhajan of their own");

  // Four tiles; the tanpura one opens the player on the tanpura.
  assert.equal((page.match(/class="sd-tile"/g) || []).length, 4);
  assert.match(page, /<button type="button" class="sd-tile" data-action="player-open" data-source="tanpura" data-testid="home-tanpura">/);
  assert.match(page, /<h2 class="sd-heading" id="homeNewsTitle">Bulletins<\/h2>/);
  assert.match(page, /href="\/admin-login" data-no-shell="1"><span class="sd-row__title">Coordinator sign-in/);
  assert.match(page, /data-action="install-app"/);
  assert.match(page, /<a href="tel:\+919265056242">/);
  assert.match(page, /<a href="mailto:ssso\.gandhinagar@gmail\.com">/);
  assert.match(page, /<details class="sd-card sd-home__how">/);

  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
  assert.doesNotMatch(res.text, /dashboard-glass\.css/, "the old Home styles are gone");
});

test("R2.2: Home for a singer with a bhajan marked: the greeting by name, the days to go, the bhajan and its place", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const { getThursdaySubmissionStatus } = require("../services/helpers");
  const thu = getThursdaySubmissionStatus();
  const date = thu.isThursdayLiveActive ? thu.todayStr : thu.openThursday || thu.nextThursdayDate;
  await BhajanSubmission.bulkCreate([
    { session_date: date, singer_name: "Another Singer", gender: "Female", title: "R22 First Bhajan", deity: "Ganesha", scale: "4", speed: "Medium" },
    { session_date: date, singer_name: "Test Singer", gender: "Male", partner_name: "Partner Person", title: "R22 Hey Shiva Shankara", deity: "Shiva", scale: "5", speed: "Slow" }
  ]);
  const agent = await signedInSinger();
  const page = pageOf((await agent.get("/")).text);
  assert.match(page, /<h1 class="sd-title-1" id="homeGreeting">Sai Ram,<br>Test<\/h1>/);
  assert.match(page, /data-testid="home-pill">.*<span>(Your bhajan is (in \d+ days|tomorrow)|You sing today)<\/span>/s);
  const offer = page.slice(page.indexOf('data-testid="home-offering"'));
  assert.ok(offer.length > 30, "the singer's bhajan shows");
  // Ganesha comes before Shiva in the plan's order: the singer's bhajan is 2nd of 2.
  assert.match(offer, /<span class="sd-offer__num" aria-hidden="true">2<\/span>/);
  assert.match(offer, /<p class="sd-label">Your bhajan · 2nd of 2<\/p>/);
  assert.match(offer, /<p class="sd-offer__title">R22 Hey Shiva Shankara<\/p>/);
  assert.match(offer, /<span class="sd-key">5 · G<\/span>\s*<span class="sd-tempo">Slow<\/span>\s*<span class="sd-caption">With Partner Person<\/span>/);
  assert.doesNotMatch(page, /data-testid="home-mark"/, "no Mark button once the bhajan is marked");
  await BhajanSubmission.destroy({ where: { session_date: date, title: ["R22 First Bhajan", "R22 Hey Shiva Shankara"] } });
});

test("R2.2: the session times: a Thursday at 7:30 PM, marking from 8 PM the Thursday before to 11:59 PM the night before", () => {
  const { sessionTimes, startFromDescription } = require("../services/sessionTimes");
  const t = sessionTimes("2026-12-03");
  assert.equal(t.startsAt.toISOString(), "2026-12-03T14:00:00.000Z"); // 7:30 PM in India
  assert.equal(t.endsAt.toISOString(), "2026-12-03T15:00:00.000Z");
  assert.equal(t.opensAt.toISOString(), "2026-11-26T14:30:00.000Z"); // 8 PM the Thursday before
  assert.equal(t.closesAt.toISOString(), "2026-12-02T18:30:00.000Z"); // midnight that begins the session's day
  assert.equal(t.closesOn, "Wednesday");
  const special = sessionTimes("2026-12-05", { special: true, description: "Akhanda bhajan, 6:30 pm to 9 pm" });
  assert.equal(special.startsAt.toISOString(), "2026-12-05T13:00:00.000Z");
  assert.equal(special.opensAt, null, "a special session is open from when it is added");
  assert.equal(sessionTimes("2026-12-05", { special: true, description: "Festival" }).startsAt, null, "no time given: no countdown");
  assert.deepEqual(startFromDescription("12 am"), { hour: 0, minute: 0 });
  assert.equal(startFromDescription("13 pm"), null);
});

test("R2.2: one lineup order everywhere: the coordinators' order first, then deity, speed and name", () => {
  const { sortLineup } = require("../services/lineup");
  const rows = [
    { singer_name: "b", deity: "Shiva", speed: "Fast", list_order: 0 },
    { singer_name: "a", deity: "Shiva", speed: "Fast", list_order: 0 },
    { singer_name: "c", deity: "Ganesha", speed: "Fast", list_order: 0 }
  ];
  assert.deepEqual(sortLineup(rows).map((r) => r.singer_name), ["c", "a", "b"]);
  const ordered = [{ singer_name: "x", list_order: 2 }, { singer_name: "y", list_order: 0 }, { singer_name: "z", list_order: 1 }];
  assert.deepEqual(sortLineup(ordered).map((r) => r.singer_name), ["z", "x", "y"]);
  // The plan controller has no copy of its own any more.
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "controllers", "plannerController.js"), "utf8");
  assert.ok((src.match(/\.sort\(compareLineup\)/g) || []).length >= 3, "the plan page, its calendar file and its PDF use the shared order");
  assert.doesNotMatch(src, /a\.list_order === 0\) return 1/);
});

test("R2.3 + R7.7: Mark in steps: already marked first, the deity cards, the bhajan, the dial and tempo, the check", async () => {
  const agent = await signedInSinger();
  const res = await agent.get("/submit-form");
  assert.equal(res.status, 200);
  const page = pageOf(res.text);
  assert.match(page, /<div class="sd-chrome sd-page sd-mark" data-mark-root data-step="1" data-next-number="\d+">/);
  assert.match(page, /<h1 class="sd-title-2">For [A-Z][a-z]+day \d{1,2} [A-Z][a-z]+<\/h1>/);
  assert.match(page, /Marking closes [A-Z][a-z]+day at 11:59 PM\./);
  assert.match(page, /<p class="sd-caption sd-mark__step-of" data-role="step-of" aria-live="polite">Step 1 of 4<\/p>/);

  // The bhajans already marked come first (the user, 2026-12-01), with the places as beads.
  const already = page.indexOf('<aside class="sd-mark__side" aria-labelledby="submittedBhajansHeading">');
  assert.ok(already > 0 && already < page.indexOf('<form method="post" action="/submit-form"'), "already marked, before the steps");
  assert.match(page, /<h2 class="sd-heading" id="submittedBhajansHeading">Already marked<\/h2>/);
  assert.match(page, /<ol class="sd-mark__garland" aria-hidden="true">/);
  assert.match(page, /<ol class="sd-list sd-mark__lineup-list" role="list">|Nobody has marked yet/);

  // The singer signed in: their name (read only) and voice (locked; the server reads locked_gender), out of sight.
  assert.match(page, /<div class="sd-mark__who is-verified" hidden>/);
  assert.match(page, /id="singerName" required [^>]*value="Test Singer"[^>]*readonly/);
  assert.match(page, /<select class="sd-select" name="gender" id="gender" required disabled>/);
  assert.match(page, /<input type="hidden" name="locked_gender" id="lockedGender" value="Male" \/>/);

  // Four steps, one on screen; eleven deity places, each a real button with its emblem and the hooks.
  for (const n of [1, 2, 3, 4]) assert.match(page, new RegExp('<section class="sd-mark__step" data-mark-step="' + n + '"'), "step " + n);
  assert.match(page, /data-mark-step="2" aria-labelledby="markStep2" hidden>/);
  assert.match(page, /data-role="step-scale" hidden>/, "steps 2 to 4 wait");
  const tiles = page.match(/<button type="button" class="sd-mark__deity[^"]*" data-testid="deity-card" data-state="(available|taken|blocked)" data-deity="[A-Za-z]+" data-tone="[a-z]+"/g) || [];
  assert.equal(tiles.length, 11);
  assert.match(page, /data-deity="Guru" data-tone="sai"/, "the app's one deity colour (Guru as in the Songbook)");
  assert.match(page, /<span class="sd-mark__pips" aria-hidden="true">/);
  assert.match(page, /data-mark-next="2" data-testid="mark-next-1">Next: <span data-role="next-deity">the bhajan<\/span><\/button>/);
  assert.match(page, /<input type="text" role="combobox" name="title" id="bhajanTitleInput" data-testid="bhajan-title" required/);
  assert.match(page, /<div class="sd-dial sd-mark__dial" data-dial data-role="scale-dial">/);
  assert.match(page, /<span class="sd-mark__sa-note" data-role="sa-note">/);
  assert.match(page, /name="scale" id="scaleInput" data-testid="scale"/);
  assert.equal((page.match(/<input type="radio" id="markTempo\d" name="tempo_choice" value="[a-z ]+">/g) || []).length, 5);
  assert.match(page, /<input type="hidden" name="speed" id="speedInput" \/>/);
  assert.match(page, /id="preSubmitBtn" data-testid="mark-review" class="sd-btn sd-btn--primary sd-btn--lg" data-mark-next="4">Next: check and mark<\/button>/);

  // The check (it took the review sheet's place): the Live Plan row, each choice with Change, Singing with, Mark it.
  assert.match(page, /data-role="step-partner" data-testid="mark-check" hidden>/);
  assert.match(page, /<div class="sd-card sd-mark__preview" data-role="preview">/);
  assert.match(page, /<dd><span id="modTitle">---<\/span><button type="button" class="sd-btn sd-btn--ghost sd-btn--sm" data-mark-change="2">Change<\/button><\/dd>/);
  assert.match(page, /name="partner_name" id="partnerName"/);
  assert.match(page, /id="confirmBtn" data-testid="mark-confirm" class="sd-btn sd-btn--gold sd-btn--lg">.*Mark it<\/button>/);
  assert.doesNotMatch(page, /id="confirmSubmitModal"|id="songbookPickerModal"/, "no review sheet, no songbook sheet");
  for (const id of ["selectBhajanModal", "detailsModal"]) assert.match(page, new RegExp('<dialog class="[^"]+" id="' + id + '"'), id);
  assert.match(page, /<script src="\/js\/mark\.js\?v=\d+"><\/script>/);

  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
});

test("R7.7: a singer's saved bhajans are one-tap picks on Mark, each with the pitch they keep for it", async () => {
  const SingerBookmark = require("../models/SingerBookmark");
  const MasterBhajan = require("../models/MasterBhajan");
  const b = await MasterBhajan.create({ title: "R77 Pick Bhajan", deity: "Sai", shruti: "1P", is_active: true });
  await SingerBookmark.destroy({ where: { singer_id: 1 } });
  await SingerBookmark.create({ singer_id: 1, master_id: b.id, custom_scale: "4.5" });
  const agent = await signedInSinger();
  const page = pageOf((await agent.get("/submit-form")).text);
  assert.match(page, /<h3 class="sd-heading" id="markPicksTitle">From your songbook<\/h3>/);
  assert.match(page, new RegExp('data-action="mark-pick" data-testid="mark-pick" data-master-id="' + b.id + '" data-title="R77 Pick Bhajan" data-deity="Sai" data-scale="4.5"'));
  assert.match(page, /<span class="sd-caption" data-role="pick-meta">Sai · your pitch 4\.5<\/span>/);
  assert.match(page, /<legend class="sd-heading">Or choose the deity<\/legend>/);
  await SingerBookmark.destroy({ where: { singer_id: 1 } });
  await MasterBhajan.destroy({ where: { id: b.id } });
});

test("R7.7: once marked, the page is the evening sky with where to go next", async () => {
  const agent = await signedInSinger();
  const page = pageOf((await agent.get("/submit-form?success=true")).text);
  assert.match(page, /<div class="sd-chrome sd-page sd-mark is-done" data-mark-root/);
  assert.match(page, /<section class="sd-mark__done" role="status" aria-labelledby="markDoneTitle" data-testid="mark-done">/);
  assert.match(page, /<h1 class="sd-mark__done-title" id="markDoneTitle">Your bhajan is marked<\/h1>/);
  assert.match(page, /href="\/plan-view\?session_date=\d{4}-\d{2}-\d{2}">See the Live Plan<\/a>/);
});

test("R2.3: the cooldown check looks at the session being marked first", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const { addDays } = require("../services/sessionTimes");
  const { getLocalDateStr } = require("../services/helpers");
  const day = addDays(getLocalDateStr(), 40);
  const other = addDays(getLocalDateStr(), 47);
  await BhajanSubmission.create({ session_date: day, singer_name: "Asha Patel", gender: "Female", title: "R23 Cooldown Bhajan", deity: "Sai", scale: "2", speed: "Fast" });
  const same = (await request(app).get(`/api/check-cooldown?title=${encodeURIComponent("R23 Cooldown Bhajan")}&session_date=${day}`)).body;
  assert.equal(same.sameSession, true);
  assert.equal(same.singer_name, "Asha Patel");
  const elsewhere = (await request(app).get(`/api/check-cooldown?title=${encodeURIComponent("R23 Cooldown Bhajan")}&session_date=${other}`)).body;
  assert.equal(elsewhere.sameSession, undefined);
  assert.equal(elsewhere.upcoming, true, "still says it is booked for a coming session");
  const nobody = (await request(app).get(`/api/check-cooldown?title=${encodeURIComponent("R23 Nobody Has This")}&session_date=${day}`)).body;
  assert.equal(nobody, null);
  await BhajanSubmission.destroy({ where: { title: "R23 Cooldown Bhajan" } });
});

test("R2.3: mark.js reads scales the way singers write them; script.js no longer carries the Mark form", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const src = fs.readFileSync(path.join(__dirname, "..", "public", "js", "mark.js"), "utf8");
  const sandbox = { window: {}, document: {} };
  vm.runInNewContext(src, sandbox);
  const { parseScale } = sandbox.window.BPMark;
  assert.deepEqual({ ...parseScale("5P") }, { index: 7, suffix: "P" });
  assert.deepEqual({ ...parseScale("1.5m") }, { index: 1, suffix: "M" });
  assert.deepEqual({ ...parseScale("4.5") }, { index: 6, suffix: "" });
  assert.deepEqual({ ...parseScale("C#") }, { index: 1, suffix: "" });
  assert.deepEqual({ ...parseScale("Bb") }, { index: 10, suffix: "" });
  assert.equal(parseScale("8P"), null);
  assert.equal(parseScale(""), null);
  const script = fs.readFileSync(path.join(__dirname, "..", "public", "js", "script.js"), "utf8");
  assert.doesNotMatch(script, /function initSubmitFormPage|function initSongbookPicker|function showDetails/);
  assert.match(script, /window\.BPMark\.init\(root, url\)/);
  assert.ok(script.length < 50000, `script.js is ${script.length} bytes`);
});

test("R2.4: the Live Plan: the lineup with its keys large, the singer's own marked, the live card waiting, paper apart", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const { addDays } = require("../services/sessionTimes");
  const { getThursdaySubmissionStatus } = require("../services/helpers");
  const thu = getThursdaySubmissionStatus();
  const date = addDays(thu.openThursday || thu.nextThursdayDate, 14);
  const rows = await BhajanSubmission.bulkCreate([
    { session_date: date, singer_name: "Other Singer", gender: "Female", partner_name: "Thulasi", title: "R24 Ganesha First", deity: "Ganesha", scale: "5P", speed: "Medium" },
    { session_date: date, singer_name: "Test Singer", gender: "Male", title: "R24 Shiva Mine", deity: "Shiva", scale: "4.5", speed: "Fast" }
  ]);
  const agent = await signedInSinger();
  const page = pageOf((await agent.get(`/plan-view?session_date=${date}`)).text);
  assert.match(page, /<div class="sd-chrome sd-page sd-plan" data-plan-root data-session="\d{4}-\d{2}-\d{2}" data-today="">/);
  assert.match(page, /<h1 class="sd-title-2">Thursday Session<\/h1>/);
  assert.match(page, /<p class="sd-meta">2 bhajans · from 7:30 PM<\/p>/);
  const list = page.slice(page.indexOf('data-role="plan-list"'), page.indexOf("<!-- On paper -->"));
  const ids = [...list.matchAll(/<li class="sd-row sd-plan__row(?: is-you)?" id="bhajan-step-(\d)" data-id="(\d+)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(ids, [["1", String(rows[0].id)], ["2", String(rows[1].id)]], "the plan's order, with the rows' ids for the live card");
  assert.match(list, /<span class="sd-key sd-key--lg sd-plan__key">5P · G<\/span>/);
  assert.match(list, /class="sd-row sd-plan__row is-you"[^>]*data-title="R24 Shiva Mine"[^>]*data-you="1"/);
  assert.match(list, /<span class="sd-status sd-status--published">You<\/span>/);
  assert.equal((list.match(/is-you/g) || []).length, 1, "only the singer's own row");
  assert.match(page, /<section class="sd-card sd-plan__live no-print" data-role="plan-live" data-testid="plan-live" aria-labelledby="planLiveTitle" hidden>/);
  assert.match(page, /href="\/plan-view\/session\.ics\?session_date=\d{4}-\d{2}-\d{2}"/);
  assert.match(page, /id="planDownloadPdfBtn"/);
  assert.match(page, /<div class="sd-plan__print plan-table-container" id="planTable">/);
  assert.match(page, /<small class="plan-partner-sub">with Thulasi<\/small>/);
  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
  await BhajanSubmission.destroy({ where: { session_date: date } });
});

test("R2.5: the Songbook for a visitor: the title, search, deity chips, filters, the A-Z list and its index", async () => {
  const { getMasterCatalog, invalidateMasterCache } = require("../services/catalogCache");
  invalidateMasterCache();
  const catalog = await getMasterCatalog();
  const res = await request(app).get("/master-bank");
  assert.equal(res.status, 200);
  const page = pageOf(res.text);
  assert.match(page, /<div class="sd-chrome sd-page sd-bank" data-bank-root data-admin="0" data-superadmin="0" data-singer="0" data-voice="m" data-saved="" data-initial="24">/);
  assert.match(page, /<h1 class="sd-large-title">Songbook<\/h1>/);
  assert.match(page, /<label for="filterBankTitle" class="sd-visually-hidden">Search the Songbook<\/label>/);
  assert.match(page, /<button type="button" class="sd-chip" data-action="bank-deity" data-deity="" aria-pressed="true">All<\/button>/);
  assert.match(page, /<button type="button" class="sd-chip" data-action="bank-deity" data-deity="ganesha" aria-pressed="false"><span class="sd-chip__dot sd-dot-ganesha" aria-hidden="true"><\/span>Ganesha<span class="sd-bank__chip-count">\d+<\/span><\/button>/);
  assert.match(page, /<input type="radio" name="bankVoice" id="bankVoiceM" value="m" checked><label for="bankVoiceM">Gents<\/label>/);

  // The first rows come with the page, A to Z, each a link to the bhajan's page, with Mark filled in and Save.
  const list = page.slice(page.indexOf('id="masterBankCatalog"'), page.indexOf("</ol>"));
  const rows = [...list.matchAll(/<li class="sd-row sd-bank__row" id="card-(\d+)" data-id="\1" data-letter="([A-Z#])">/g)];
  assert.equal(rows.length, Math.min(24, catalog.lightRows.length));
  assert.deepEqual(rows.map((m) => Number(m[1])), catalog.lightRows.slice(0, rows.length).map((b) => b.id), "the catalog's A-Z order");
  const letters = catalog.lightRows.map((b) => require("../services/catalogCache").titleLetter(b.title));
  assert.ok(letters.every((l, i) => i === 0 || letters[i - 1] <= l), "the letters never go back, so the index can jump");
  const first = catalog.lightRows[0];
  assert.ok(list.includes(`href="/bhajan/${first.id}" data-title="`), "the row opens the bhajan's page");
  assert.ok(list.includes(`&amp;master_id=${first.id}"`), "Mark knows the bhajan");
  assert.match(list, /data-testid="bank-save" data-action="bank-save" data-id="\d+" aria-pressed="false">/);
  assert.doesNotMatch(list, /bank-edit|bank-delete/, "no admin actions for a visitor");
  assert.match(page, /<nav class="sd-az sd-bank__az" id="bankAz" data-testid="bank-az" aria-label="Jump to a letter">/);
  assert.match(page, /<button type="button" data-action="bank-letter" data-letter="[A-Z]" aria-label="Bhajans from [A-Z]">[A-Z]<\/button>/);
  assert.doesNotMatch(page, /id="adminEditBhajanModal"|id="btnAddMasterBhajan"|id="bankPractise"/);
  assert.ok(page.includes(`<template id="bankRowTemplate">`), "the empty row songbook.js fills in");
  assert.match(page, /<script src="\/js\/songbook\.js\?v=\d+"><\/script>/);
  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");

  // The catalog the search uses gives each bhajan its deity's colour.
  const json = await request(app).get("/api/master-bhajans/catalog.json");
  assert.ok(json.body.bhajans.length > 0 && json.body.bhajans.every((b) => ["sai", "krishna", "shiva", "devi", "rama", "ganesha", "other"].includes(b.tone)));
});

test("R2.5: a singer's saved bhajans: marked in the list and first under Keep practising, with the pitch they keep", async () => {
  const SingerBookmark = require("../models/SingerBookmark");
  const { getMasterCatalog } = require("../services/catalogCache");
  const first = (await getMasterCatalog()).lightRows[0];
  await SingerBookmark.destroy({ where: { singer_id: 1 } });
  await SingerBookmark.create({ singer_id: 1, master_id: first.id, custom_scale: "3P" });
  const agent = await signedInSinger();
  const page = pageOf((await agent.get("/master-bank")).text);
  assert.match(page, new RegExp(`data-singer="1" data-voice="m" data-saved="${first.id}"`));
  assert.match(page, /<section class="sd-bank__practise" id="bankPractise" aria-labelledby="bankPractiseTitle">/);
  assert.match(page, /<h2 class="sd-heading" id="bankPractiseTitle">Keep practising<\/h2>/);
  const cards = page.slice(page.indexOf('id="bankPractiseList"'), page.indexOf("</ul>", page.indexOf('id="bankPractiseList"')));
  assert.ok(cards.includes(`<li class="sd-bank__card" data-id="${first.id}" data-custom="3P">`));
  assert.match(cards, /<span class="sd-key sd-key--soft" data-slot="key">3P<\/span>/);
  assert.ok(page.includes(`<li class="sd-row sd-bank__row is-saved" id="card-${first.id}"`), "the saved row is marked");
  assert.match(page, /<template id="bankCardTemplate">/);
  await SingerBookmark.destroy({ where: { singer_id: 1 } });
});

test("R2.5: one colour per deity, and the catalog A to Z whatever the capitals", async () => {
  const { deityTone, deityKey, deityInitial, DEITY_KEYS, DEITY_ART } = require("../services/deityTone");
  const tones = { Sai: "sai", Guru: "sai", "Shirdi Sai": "sai", Ganesha: "ganesha", Shiva: "shiva", Subrahmanya: "shiva", Krishna: "krishna", "Krishna, Rama": "krishna", Vitthala: "krishna", Narayana: "krishna", Rama: "rama", Hanuman: "rama", Devi: "devi", Mata: "devi", "Sarva Dharma": "other", "": "other" };
  for (const [deity, tone] of Object.entries(tones)) assert.equal(deityTone(deity), tone, deity);
  assert.equal(deityInitial("Sai, Krishna"), "S");
  assert.equal(deityInitial(""), "ॐ");
  // R7.2: each deity's emblem (the first deity named), and every emblem is drawn in the sprite.
  const keys = { Krishna: "krishna", Sai: "sai", "Shirdi Sai": "sai", Guru: "guru", "Guru, Sai": "guru", Shiva: "shiva", Rama: "rama", Mata: "devi", Ganesha: "ganesha", "Ganesha, Mata": "ganesha", Narayana: "narayana", SarvaDharma: "sarvadharma", "Sarva Dharma": "sarvadharma", Vitthala: "vitthala", Hanuman: "hanuman", "Hanuman, Rama": "hanuman", Subrahmanya: "subrahmanya", Ayyappa: "shiva", "": "other", Unknown: "other" };
  for (const [deity, key] of Object.entries(keys)) assert.equal(deityKey(deity), key, deity);
  const sprite = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "images", "icons.svg"), "utf8");
  // A deity with a picture the user gave shows that file, as given; the others, the sprite's line emblem.
  for (const k of DEITY_KEYS) {
    if (DEITY_ART[k]) {
      assert.ok(require("node:fs").existsSync(require("node:path").join(__dirname, "..", "public", DEITY_ART[k].split("?")[0])), k + " picture");
      assert.ok(!sprite.includes('<symbol id="deity-' + k + '"'), k + ": no line emblem left behind");
    } else assert.match(sprite, new RegExp('<symbol id="deity-' + k + '" viewBox="0 0 24 24">'), k);
  }

  const MasterBhajan = require("../models/MasterBhajan");
  const { getMasterCatalog, invalidateMasterCache } = require("../services/catalogCache");
  const made = await MasterBhajan.bulkCreate([
    { title: "Zz R25 Capital", deity: "Sai", tempo: "Slow", is_active: true },
    { title: "aa R25 small", deity: "Sai", tempo: "Slow", is_active: true }
  ]);
  invalidateMasterCache();
  const titles = (await getMasterCatalog()).lightRows.map((b) => b.title);
  assert.ok(titles.indexOf("aa R25 small") < titles.indexOf("Zz R25 Capital"));
  await MasterBhajan.destroy({ where: { id: made.map((b) => b.id) } });
  invalidateMasterCache();
});

test("R2.5: songbook.js shows the key for the voice and finds a title's letter", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "public", "js", "songbook.js"), "utf8"), sandbox);
  const { keyOf, letterOf } = sandbox.window.BPSongbook;
  assert.equal(keyOf({ shruti: "5P", wm: "G", shruti_female: "1P", wf: "C" }, "m"), "5P · G");
  assert.equal(keyOf({ shruti: "5P", wm: "G", shruti_female: "1P", wf: "C" }, "f"), "1P · C");
  assert.equal(keyOf({ shruti_female: "1.5M" }, "f"), "1.5M · F#", "the note worked out when the catalog has none");
  assert.equal(keyOf({ shruti: "-" }, "m"), "");
  assert.equal(letterOf("  aarti"), "A");
  assert.equal(letterOf("108 Names"), "#", "a number files under #, which comes first");
  assert.equal(letterOf("ॐ"), "#");
  const { titleLetter } = require("../services/catalogCache");
  for (const t of ["  aarti", "108 Names", "ॐ Sai", "'Om' Shiva", "Zz"]) assert.equal(letterOf(t), titleLetter(t), t);
});

// A bhajan's page as the app's detail sheet gets it (the fragment).
async function bhajanPage(agent, id) {
  const res = await agent.get(`/bhajan/${id}`).set("X-App-Shell", "1");
  assert.equal(res.status, 200);
  return res.text;
}

// The page was rebuilt in R8 (2026-12-02, approved by the user): these two follow it (tests/bhajanPageR8.test.js has the
// rest).
test("R2.5, R8: a bhajan's page for a visitor: the shrine, one pitch control, the words, the keyboard, the buttons; no handlers", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { invalidateMasterCache } = require("../services/catalogCache");
  const b = await MasterBhajan.create({
    title: "R25 Page Bhajan",
    deity: "Shiva, Sai",
    raga: "Yaman",
    tempo: "slow",
    shruti: "5P",
    shruti_female: "1P",
    language: "Sanskrit",
    sheet_filename: "R25-Page.pdf",
    lyrics: "Line one\nLine two\n\nLine three",
    is_active: true
  });
  invalidateMasterCache();
  const page = await bhajanPage(request(app), b.id);
  assert.match(page, /data-page-title="R25 Page Bhajan"/, "the sheet's title is the bhajan's");
  assert.match(page, new RegExp(`<article class="sd-chrome sd-page sd-bhajan sd-deity--shiva is-roomy" data-bhajan-root data-id="${b.id}" data-singer="0" data-saved="0" data-sa="G" data-guess="1">`));
  // The shrine: the deity's picture in a temple arch, glowing behind the title.
  assert.match(page, /<header class="sd-bhajan__shrine has-art">/);
  assert.match(page, /<span class="sd-bhajan__glow" aria-hidden="true"><img src="\/images\/deities\/shiva\.webp\?v=\d+" alt="" width="256" height="256" decoding="async"><\/span>/);
  assert.match(page, /<span class="sd-bhajan__arch" aria-hidden="true"><img src="\/images\/deities\/shiva\.webp\?v=\d+" alt="" width="256" height="256" decoding="async"><\/span>/);
  assert.match(page, /<p class="sd-bhajan__kicker">Shiva, Sai · Raag Yaman<\/p>/);
  assert.match(page, /<h1 class="sd-bhajan__title" id="bhajanTitleDisplay">R25 Page Bhajan<\/h1>/);
  assert.match(page, /<p class="sd-bhajan__facts">Slow · Sanskrit<\/p>/);
  // One pitch control: Gents (picked first) and Ladies; the tanpura in the picked key.
  assert.match(page, /<div class="sd-bhajan__keyrow has-2">/);
  assert.match(page, /role="radio" aria-checked="true" tabindex="0" data-action="bhajan-key" data-voice="gents" data-scale="5P" data-pitch="G" data-why="The bhajan&#39;s pitch for gents\. Sign in to keep your own\.">/);
  assert.match(page, /role="radio" aria-checked="false" tabindex="-1" data-action="bhajan-key" data-voice="ladies" data-scale="1P" data-pitch="C"/);
  assert.match(page, /data-action="bhajan-tanpura" data-pitch="G" aria-pressed="false" aria-label="Tanpura in G">/);
  assert.doesNotMatch(page, /data-testid="bhajan-your-pitch"|data-testid="bhajan-history"/, "nothing personal for a visitor");
  assert.ok(page.includes(`href="/submit-form?prefill_title=R25%20Page%20Bhajan&amp;prefill_deity=Shiva%2C%20Sai&amp;prefill_scale=5P&amp;prefill_speed=slow&amp;master_id=${b.id}"`));
  assert.match(page, /<a href="\/sheets\/R25-Page\.pdf" target="_blank" rel="noopener noreferrer">The sheet \(PDF\)<\/a>/);
  // The words: a mala, the first line the refrain; two stanzas.
  assert.ok(page.includes('<div class="sd-mala" id="lyricsContainer"><div class="sd-mala__stanza"><p class="sd-mala__line is-refrain" data-i="0">Line one</p><p class="sd-mala__line" data-i="1">Line two</p></div><span class="sd-mala__break" aria-hidden="true"></span><div class="sd-mala__stanza"><p class="sd-mala__line" data-i="2">Line three</p></div></div>'));
  assert.match(page, /<h2 class="sd-heading" id="bhajanRaagTitle">Raag Yaman<\/h2>/);
  assert.match(page, /data-action="bhajan-report" data-testid="report-open"/);
  assert.match(page, /data-action="bhajan-sing" data-testid="bhajan-sing" aria-haspopup="dialog">/);
  // Top to bottom: the shrine, the pitch, the words, the keyboard, the end, the buttons.
  const at = ["sd-bhajan__shrine", "sd-bhajan__keys", "sd-bhajan__words", "sd-bhajan__raag", "sd-bhajan__end", "sd-bhajan__foot"].map((c) => page.indexOf(c));
  assert.deepEqual([...at].sort((x, y) => x - y), at, "in order");
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-bhajan-sheet" id="reportModal" data-testid="report-dialog" aria-labelledby="reportTitle">/);
  assert.match(page, /<p class="sd-sheet-text">Sign in with your name and PIN to keep this bhajan/);
  assert.doesNotMatch(page, /id="songbookForm"/);
  assert.match(page, /<script src="\/js\/bhajan-page\.js\?v=\d+"><\/script>/);
  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
  await MasterBhajan.destroy({ where: { id: b.id } });
  invalidateMasterCache();
});

test("R2.5, R8: a bhajan's page for a singer: their pitch first (kept, else last sung, else usual), how often they sang it", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SingerBookmark = require("../models/SingerBookmark");
  const { invalidateMasterCache } = require("../services/catalogCache");
  const { addDays } = require("../services/sessionTimes");
  const { getLocalDateStr } = require("../services/helpers");
  const b = await MasterBhajan.create({ title: "R25 Sung Bhajan", deity: "Krishna", tempo: "Fast", shruti: "5P", shruti_female: "1P", is_active: true });
  invalidateMasterCache();
  const today = getLocalDateStr();
  const thisYear = today.slice(0, 4);
  const lastYear = String(Number(thisYear) - 1);
  await BhajanSubmission.bulkCreate([
    { session_date: `${lastYear}-11-13`, singer_name: "Test Singer", gender: "Male", title: "r25 sung bhajan", deity: "Krishna", scale: "4", speed: "Fast" },
    { session_date: `${lastYear}-12-04`, singer_name: " test singer ", gender: "Male", title: "Another title", master_id: b.id, deity: "Krishna", scale: "4.5", speed: "Fast" },
    { session_date: addDays(today, 9), singer_name: "Test Singer", gender: "Male", title: "R25 Sung Bhajan", master_id: b.id, deity: "Krishna", scale: "4.5", speed: "Fast" },
    { session_date: `${lastYear}-12-11`, singer_name: "Other Singer", gender: "Male", title: "R25 Sung Bhajan", master_id: b.id, deity: "Krishna", scale: "6", speed: "Fast" }
  ]);
  await SingerBookmark.create({ singer_id: 1, master_id: b.id, custom_scale: "3P", notes: "Slow start" });
  const agent = await signedInSinger();

  let page = await bhajanPage(agent, b.id);
  assert.match(page, /data-singer="1" data-saved="1" data-sa="E" data-guess="0">/);
  const at = page.indexOf('data-voice="yours"');
  const yours = page.slice(page.lastIndexOf("<button", at), page.indexOf("</button>", at));
  assert.match(yours, /role="radio" aria-checked="true" tabindex="0" data-action="bhajan-key" data-voice="yours" data-scale="3P" data-pitch="E" data-why="Yours: the pitch you keep for it\." data-testid="bhajan-your-pitch">/);
  assert.match(yours, /<span class="sd-bhajan__key-who">Yours<\/span>\s*<span class="sd-bhajan__key-scale">3P<\/span>\s*<span class="sd-bhajan__key-note">E<\/span>/);
  assert.match(page, /<p class="sd-bhajan__why" data-role="key-why">Yours: the pitch you keep for it\.<\/p>/);
  assert.match(page, /data-action="bhajan-tanpura" data-pitch="E"/);
  assert.doesNotMatch(page, /data-testid="bhajan-sing"|data-testid="sing-view"/, "no words: no Sing");
  assert.match(page, new RegExp(`You sang it twice here, last on 4 Dec ${lastYear}\. Marked for [0-9]{1,2} [A-Z][a-z]{2}( ${thisYear})?\.`));
  assert.match(page, /<input type="text" class="sd-input" id="sbCustomScale" value="3P"/);
  assert.match(page, /<textarea class="sd-input sd-bhajan-sheet__notes" id="sbNotes" rows="3" placeholder="[^"]*">Slow start<\/textarea>/);
  assert.match(page, /id="sbRemoveBtn" data-action="bhajan-unsave">Take it out<\/button>/);
  assert.match(page, /prefill_scale=3P&amp;/, "Mark takes the singer's pitch");

  // Not kept any more: the pitch they sang it in last time.
  await SingerBookmark.destroy({ where: { singer_id: 1, master_id: b.id } });
  page = await bhajanPage(agent, b.id);
  assert.match(page, /data-saved="0" data-sa="F#" data-guess="0">/);
  assert.match(page, /data-voice="yours" data-scale="4\.5" data-pitch="F#" data-why="Yours: the pitch you sang it in last time\."/);
  assert.match(page, /id="sbRemoveBtn" data-action="bhajan-unsave" hidden>/);

  await BhajanSubmission.destroy({ where: { title: ["r25 sung bhajan", "Another title", "R25 Sung Bhajan"] } });
  await MasterBhajan.destroy({ where: { id: b.id } });
  invalidateMasterCache();
});

test("R2.6: the tanpura's player in the player sheet: 12 notes on a dial, half steps, play, first string, change-over, volume", async () => {
  const html = (await request(app).get("/")).text;
  const at = html.indexOf('id="sdPlayerTanpura"');
  const slot = html.slice(at, html.indexOf("</dialog>", at));
  assert.match(slot, /<div class="sd-tanpura" data-tanpura-root data-testid="tanpura-player">/);
  assert.match(slot, /<div class="sd-tanpura__notes" role="radiogroup" aria-label="Sa, the tanpura(?:'|&#39;)s key">/);
  const notes = [...slot.matchAll(/role="radio" aria-checked="false" tabindex="-1" data-note="([A-G]#?)" aria-label="\1, scale ([0-9.]+)">\1<\/button>/g)];
  assert.deepEqual(notes.map((m) => m[1]), ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]);
  assert.match(slot, /data-tp-action="step" data-step="-1"><svg[^>]+>[\s\S]*?<\/svg><span>½ step down<\/span>/);
  assert.match(slot, /data-tp-action="toggle" data-testid="tanpura-play" aria-pressed="false" aria-label="Play the tanpura">/);
  assert.match(slot, /<input type="radio" name="tpFirst" id="tpFirstPa" value="Pa" checked><label for="tpFirstPa">Pa<\/label>/);
  assert.match(slot, /<input type="range" class="sd-tanpura__range" id="tpSpeed" min="1" max="5" step="1" value="3"/);
  assert.match(slot, /<input type="range" class="sd-tanpura__range" id="tpVolume" min="0" max="1" step="0.05" value="0.7">/);
  assert.doesNotMatch(slot, /fine tune|Sa only|>Ni</i, "only what the engine has (no fine tune: decided 2026-11-30)");
  assert.doesNotMatch(slot, /\son[a-z]+=|\sstyle="/, "no inline handlers or styles");
  assert.match(html, /<script src="\/js\/ui\/tanpura-player\.js\?v=\d+"><\/script>/);
});

test("R2.6: the engine moves a half step, names its change-over speeds and gives the lock screen its controls", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const handlers = {};
  const session = {
    metadata: null,
    playbackState: "none",
    setActionHandler: (name, fn) => {
      handlers[name] = fn;
    }
  };
  const sandbox = {
    console,
    navigator: { mediaSession: session },
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { readyState: "complete", querySelectorAll: () => [], querySelector: () => null, getElementById: () => null, addEventListener: () => {} },
    CustomEvent: function (type, init) {
      this.type = type;
      this.detail = init && init.detail;
    },
    window: { dispatchEvent: () => {}, MediaMetadata: function (meta) { Object.assign(this, meta); } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "public", "js", "tanpura.js"), "utf8"), sandbox);
  const t = sandbox.window.BhajanTanpura;
  assert.equal(t.getState().pitchNote, "C#");
  t.stepPitch(1);
  assert.equal(t.getState().pitchNote, "D");
  t.stepPitch(-3);
  assert.equal(t.getState().pitchNote, "B", "round the octave");
  assert.equal(t.speedName(1), "Lush & Slow");
  assert.equal(t.speedName(5), "Fast");

  await t.start(); // no Web Audio here: the drone is silent, the lock screen's part still runs
  assert.deepEqual(Object.keys(handlers).sort(), ["nexttrack", "pause", "play", "previoustrack", "stop"]);
  assert.equal(session.metadata.title, "Tanpura · Sa = B");
  assert.equal(session.playbackState, "playing");
  handlers.nexttrack();
  assert.equal(session.metadata.title, "Tanpura · Sa = C", "the track buttons move a half step");
  handlers.pause();
  assert.equal(t.getState().isPlaying, false);
  assert.equal(session.playbackState, "paused");
});

test("R2.7: My Hub: the singer, three counts, away on a Thursday, next bhajans, repertoire, history, reports, settings", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SingerBookmark = require("../models/SingerBookmark");
  const MasterBhajan = require("../models/MasterBhajan");
  const { addDays } = require("../services/sessionTimes");
  const { getLocalDateStr } = require("../services/helpers");
  const today = getLocalDateStr();
  const b = await MasterBhajan.create({ title: "R27 Saved Bhajan", deity: "Rama", shruti: "4P", shruti_female: "1P", is_active: true });
  await SingerBookmark.destroy({ where: { singer_id: 1 } });
  await SingerBookmark.create({ singer_id: 1, master_id: b.id, custom_scale: "4.5", notes: "Slow start" });
  await BhajanSubmission.bulkCreate([
    { session_date: addDays(today, 10), singer_name: "Test Singer", gender: "Male", title: "R27 Next One", deity: "Sai", scale: "5", speed: "Fast" },
    { session_date: addDays(today, -21), singer_name: "Test Singer", gender: "Male", title: "R27 Sung Before", deity: "Shiva", scale: "4", speed: "Slow" }
  ]);
  const agent = await signedInSinger();
  const page = pageOf((await agent.get("/my-hub")).text);
  assert.match(page, /<div class="sd-chrome sd-page sd-hub" data-hub-root data-testid="hub-page">/);
  assert.match(page, /<h1 class="sd-title-2">Test Singer<\/h1>/);
  assert.match(page, /<ul class="sd-hub__stats" aria-label="Your counts">/);
  assert.match(page, /<span class="sd-stat__value sd-num" id="hubRepertoireCount">1<\/span><span class="sd-caption">in your repertoire<\/span>/);
  assert.equal((page.match(/data-action="hub-away" data-date="\d{4}-\d{2}-\d{2}" aria-pressed="(true|false)"/g) || []).length, 4);
  const next = page.slice(page.indexOf('id="hubNextTitle"'), page.indexOf('id="hubRepertoireTitle"'));
  assert.match(next, /<span class="sd-row__title">R27 Next One<\/span>/);
  assert.match(next, /<span class="sd-key sd-key--soft">5 · G<\/span>/);
  const rep = page.slice(page.indexOf('id="hubRepertoireTitle"'), page.indexOf('id="hubHistoryTitle"'));
  assert.match(rep, /href="\/bhajan\/\d+" data-title="R27 Saved Bhajan"/);
  assert.match(rep, /<span class="sd-row__meta">“Slow start”<\/span>/);
  assert.match(rep, /<span class="sd-key sd-key--soft">4\.5 · F#<\/span>/);
  assert.match(rep, /data-action="hub-edit" data-id="\d+" data-title="R27 Saved Bhajan" data-scale="4\.5" data-notes="Slow start"/);
  assert.match(rep, /data-action="hub-unsave"/);
  const hist = page.slice(page.indexOf('id="hubHistoryTitle"'), page.indexOf('id="hubReportsTitle"'));
  assert.match(hist, /<span class="sd-row__title">R27 Sung Before<\/span>/);
  assert.match(page, /href="\/my-reports\?new=1&amp;from=\/singer-hub"/);
  for (const row of ["Usual pitch", "Change PIN", "Reminders", "Help and feedback", "About Bhajan Planner"]) {
    assert.ok(page.includes(`<span class="sd-row__title">${row}</span>`), row);
  }
  assert.match(page, /<a class="sd-row__main sd-hub__menu-item" href="\/notification-settings">/);
  assert.match(page, /<a class="sd-row__main sd-hub__menu-item" href="\/about" data-testid="hub-about">/);
  assert.match(page, /<form class="sd-hub__signout" id="hubSignOut" method="POST" action="\/singer\/logout" target="_top" data-admin="0">/);
  for (const id of ["hubScaleSheet", "hubPinSheet", "hubSongbookSheet"]) assert.ok(page.includes(`id="${id}"`), id);
  assert.doesNotMatch(page, /id="hubSwitchSheet"/, "switching singer is for admins");
  assert.match(page, /<script src="\/js\/hub\.js\?v=\d+"><\/script>/);
  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
  await BhajanSubmission.destroy({ where: { title: ["R27 Next One", "R27 Sung Before"] } });
  await SingerBookmark.destroy({ where: { singer_id: 1 } });
  await MasterBhajan.destroy({ where: { id: b.id } });
});

test("R2.7: About Bhajan Planner opens as a detail page with the photos' credits in plain words", async () => {
  const res = await request(app).get("/about").set("X-App-Shell", "1");
  assert.equal(res.status, 200);
  assert.match(res.text, /data-page-title="About Bhajan Planner"/);
  assert.match(res.text, /<h1 class="sd-title-2">Bhajan Planner<\/h1>/);
  const { photo } = require("../services/photoCredits");
  const p = photo("brindavan");
  assert.ok(res.text.includes(`<p class="sd-subheading">${p.title}</p>`));
  assert.ok(res.text.includes(`By ${p.author}.`));
  assert.match(res.text, /<a href="https:\/\/creativecommons\.org\/publicdomain\/mark\/1\.0\/" target="_blank" rel="noopener noreferrer">/);
  assert.match(res.text, /Changed for the app: Cut out from its background/);
  assert.doesNotMatch(res.text, /scripts\/swami-art|\(from R\d\)/, "no developer words");
  assert.match(res.text, /SIL Open Font License/);
  const router = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "js", "app-shell-router.js"), "utf8");
  assert.match(router, /p === "\/about" \|\|/, "a detail page: it opens in the sheet");
});

test("R2.7: Reminders: this phone's state, the name and PIN to turn them on, the taps you can feel; no handlers", async () => {
  const res = await request(app).get("/notification-settings").set("X-App-Shell", "1");
  assert.equal(res.status, 200);
  assert.match(res.text, /data-page-title="Reminders"/);
  assert.match(res.text, /<div class="sd-chrome sd-page sd-reminders" data-reminders-root data-testid="reminders-page">/);
  assert.match(res.text, /<p class="sd-subheading" id="notifStatusText" aria-live="polite">Checking…<\/p>/);
  assert.match(res.text, /<label class="sd-field__label" for="singerSelect">Your name<\/label>/);
  assert.match(res.text, /<input type="password" class="sd-input" id="settingsPinInput" maxlength="4"/);
  assert.match(res.text, /<a href="\/singer\/login\?redirect=%2Fnotification-settings">sign-in page<\/a>/);
  assert.match(res.text, /<input type="checkbox" id="hapticVibeToggle" role="switch">/);
  assert.equal((res.text.match(/data-action="haptic-try" data-type="[a-z]+"/g) || []).length, 8);
  assert.match(res.text, /<script src="\/js\/reminders\.js\?v=\d+"><\/script>/);
  const markup = markupOf(res.text);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
});

// R2.8 (audit P2.4 stage 2): the rebuilt singer pages and their parts have no inline handler and no inline style, so
// they keep working under R6's strict policy. (Their few page scripts get the policy's nonce in R6.)
test("R2.8: no inline handler or style in the rebuilt singer pages and their parts", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const files = [
    "views/singer-login.ejs", "views/dashboard.ejs", "views/submit-form.ejs", "views/session-select.ejs",
    "views/submission-status.ejs", "views/plan-view.ejs", "views/master-bank.ejs", "views/bhajan-details.ejs",
    "views/singer-hub.ejs", "views/notification-settings.ejs", "views/about.ejs",
    "views/partials/bank-row.ejs", "views/partials/bank-card.ejs", "views/partials/deity-cards-grid.ejs",
    "views/partials/plan-table-rows.ejs", "views/partials/sd-hero-art.ejs", "views/partials/sd-tanpura.ejs"
  ];
  const problems = [];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
    if (/\son[a-z]+\s*=/.test(text)) problems.push(`${rel}: an inline handler`);
    if (/\sstyle\s*=\s*"/.test(text)) problems.push(`${rel}: an inline style`);
  }
  assert.deepEqual(problems, []);
});

test("R7.2 follow-up: the deities' tiles are the user's own pictures, as given, wherever a deity's tile shows", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const { DEITY_ART } = require("../services/deityTone");
  assert.deepEqual(Object.keys(DEITY_ART), ["ganesha", "sarvadharma", "guru", "sai", "shiva", "narayana", "krishna", "hanuman", "rama", "devi"]);
  const sw = fs.readFileSync(path.join(__dirname, "..", "public", "sw.js"), "utf8");
  for (const [k, src] of Object.entries(DEITY_ART)) {
    // A picture changed later gets a new name, never the old one again (Mata's whole picture is devi-full).
    assert.match(src, new RegExp("^/images/deities/" + k + "(-[a-z0-9]+)?\\.webp\\?v=\\d+$"), k);
    assert.ok(fs.existsSync(path.join(__dirname, "..", "public", src.split("?")[0])), k + " picture");
    assert.ok(sw.includes('"' + src + '",'), k + ": kept for offline");
  }
  // The Songbook's own script swaps a row's tile to the same files.
  const songbookJs = fs.readFileSync(path.join(__dirname, "..", "public", "js", "songbook.js"), "utf8");
  const art = songbookJs.match(/const ART = (\{[^}]*\});/);
  assert.ok(art, "the Songbook script's list");
  assert.deepEqual({ ...vm.runInNewContext("(" + art[1] + ")") }, DEITY_ART, "the Songbook script, the same files");

  const img = (k) => '<img class="sd-icon sd-deity__art" src="' + DEITY_ART[k] + '" alt="" width="64" height="64" decoding="async">';
  assert.equal(app.locals.deityEmblem("Sai"), img("sai"));
  assert.equal(app.locals.deityEmblem("Sai Baba, Shiva"), img("sai"), "the first deity named");
  assert.equal(app.locals.deityEmblem("Krishna"), img("krishna"));
  assert.equal(app.locals.deityEmblem("Govinda"), img("krishna"), "another of Krishna's names");
  assert.equal(app.locals.deityEmblem("Vishnu"), img("narayana"));
  assert.equal(app.locals.deityEmblem("Ganapati"), img("ganesha"));
  assert.equal(app.locals.deityEmblem("Anjaneya"), img("hanuman"));
  assert.equal(app.locals.deityEmblem("Sarva Dharma"), img("sarvadharma"));
  assert.equal(app.locals.deityEmblem("Shiva"), img("shiva"));
  assert.equal(app.locals.deityEmblem("Raghunatha"), img("rama"), "another of Rama's names");
  assert.equal(app.locals.deityEmblem("Durga"), img("devi"), "Mata, by another name");
  assert.equal(app.locals.deityEmblem("Guru"), img("guru"));
  assert.match(app.locals.deityEmblem("Pandurang"), /<svg class="sd-icon"[^>]*><use href="[^"]+#deity-vitthala"><\/use><\/svg>/, "the others as before");

  const MasterBhajan = require("../models/MasterBhajan");
  const { invalidateMasterCache } = require("../services/catalogCache");
  const b = await MasterBhajan.create({ title: "R72 Sai Picture Bhajan", deity: "Sai", shruti: "1P", is_active: true });
  invalidateMasterCache();
  const page = await bhajanPage(request(app), b.id);
  assert.ok(page.includes('<span class="sd-bhajan__arch" aria-hidden="true"><img src="' + DEITY_ART.sai + '" alt="" width="256" height="256" decoding="async"></span>'), "the bhajan's page (its shrine, R8)");
  await MasterBhajan.destroy({ where: { id: b.id } });
  invalidateMasterCache();
});

test("The app's copyright: the About page names its creators and SSSSO Gandhinagar's right to use it; LICENSE says it in full", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const page = (await request(app).get("/about").set("X-App-Shell", "1")).text;
  const at = page.indexOf('data-testid="about-copyright"');
  assert.ok(at > 0 && at < page.indexOf('data-testid="about-credits"'), "before the photos' credits");
  const section = page.slice(at, page.indexOf("</section>", at));
  assert.match(section, /<h2 class="sd-heading" id="aboutMadeTitle">Who made it<\/h2>/);
  assert.match(section, /Created and managed by Prashant Bhatt and Soham Bhatt, and given to the Sri Sathya Sai Seva Organisation,\s+Gandhinagar, for its seva\./);
  // The words come from the language files now (raw © and –; once they were &copy; and &ndash;).
  assert.match(section, /(?:&copy;|©) 2025(?:&ndash;|–)2026 Prashant Bhatt and Soham Bhatt\. All rights reserved\./);
  assert.doesNotMatch(section, /\son[a-z]+=|\sstyle="/);

  const root = path.join(__dirname, "..");
  const licence = fs.readFileSync(path.join(root, "LICENSE"), "utf8");
  assert.match(licence, /^Bhajan Planner\r?\nCopyright \(c\) 2025-2026 Prashant Bhatt and Soham Bhatt\. All rights reserved\./);
  assert.match(licence, /The Authors grant the Sri Sathya Sai Seva Organisation, Gandhinagar \("SSSSO Gandhinagar"\) a free, permanent,/);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.license, "SEE LICENSE IN LICENSE");
  assert.equal(pkg.author, "Prashant Bhatt and Soham Bhatt");
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  assert.equal(lock.packages[""].license, pkg.license, "the lock file agrees");
});

// The user (2026-12-02): Mata's tile was "not centred and not completely visible" (the first crop cut her at the chin
// and the trishul at the edge). Now the whole picture, centred, the black outside her round glow transparent.
test("Mata's tile is her whole picture, centred, with see-through corners", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { DEITY_ART } = require("../services/deityTone");
  assert.equal(DEITY_ART.devi, "/images/deities/devi-full.webp?v=1");
  const root = path.join(__dirname, "..", "public", "images", "deities");
  assert.ok(!fs.existsSync(path.join(root, "devi.webp")), "the cut-off picture is gone");
  const webp = fs.readFileSync(path.join(root, "devi-full.webp"));
  assert.equal(webp.toString("ascii", 0, 4), "RIFF");
  assert.equal(webp.toString("ascii", 12, 16), "VP8X", "an extended WebP");
  assert.ok(webp[20] & 0x10, "with transparency (the corners outside her glow)");
  assert.equal(1 + webp.readUIntLE(24, 3), 256);
  assert.equal(1 + webp.readUIntLE(27, 3), 256);
});
