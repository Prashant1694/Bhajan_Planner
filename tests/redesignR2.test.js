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
  const page = pageOf((await request(app).get("/singer/login")).text);
  const script = page.slice(page.indexOf("<script>"));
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

test("R2.3: Mark in three steps: tiles are buttons, the bhajan search, the dial, the tempo, the review sheet", async () => {
  const agent = await signedInSinger();
  const res = await agent.get("/submit-form");
  assert.equal(res.status, 200);
  const page = pageOf(res.text);
  assert.match(page, /<div class="sd-chrome sd-page sd-mark" data-mark-root>/);
  assert.match(page, /<h1 class="sd-title-2">For [A-Z][a-z]+day \d{1,2} [A-Z][a-z]+<\/h1>/);
  assert.match(page, /Marking closes [A-Z][a-z]+day at 11:59 PM\./);

  // The singer signed in: their name (read only) and voice (locked; the server reads locked_gender).
  assert.match(page, /id="singerName" required [^>]*value="Test Singer"[^>]*readonly/);
  assert.match(page, /<select class="sd-select" name="gender" id="gender" required disabled>/);
  assert.match(page, /<input type="hidden" name="locked_gender" id="lockedGender" value="Male" \/>/);

  // Eleven deity places, each a real button with the hooks; no inline handler anywhere on the page.
  const tiles = page.match(/<button type="button" class="sd-mark__deity[^"]*" data-testid="deity-card" data-state="(available|taken|blocked)" data-deity="[A-Za-z]+"/g) || [];
  assert.equal(tiles.length, 11);
  assert.match(page, /<input type="text" role="combobox" name="title" id="bhajanTitleInput" data-testid="bhajan-title" required/);
  assert.match(page, /<div class="sd-dial sd-mark__dial" data-dial data-role="scale-dial">/);
  assert.match(page, /name="scale" id="scaleInput" data-testid="scale"/);
  assert.equal((page.match(/<input type="radio" id="markTempo\d" name="tempo_choice" value="[a-z ]+">/g) || []).length, 5);
  assert.match(page, /<input type="hidden" name="speed" id="speedInput" \/>/);
  assert.match(page, /data-role="step-scale" hidden>/, "steps 2 and 3 wait for a bhajan");
  assert.match(page, /id="preSubmitBtn" data-testid="mark-review"/);
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-mark__sheet" id="confirmSubmitModal" aria-labelledby="markReviewTitle" data-testid="mark-confirm-dialog">/);
  assert.match(page, /id="confirmBtn" data-testid="mark-confirm" class="sd-btn sd-btn--gold sd-btn--lg sd-btn--block">.*Mark for [A-Z][a-z]+day<\/button>/);
  for (const id of ["selectBhajanModal", "songbookPickerModal", "detailsModal"]) assert.match(page, new RegExp(`<dialog class="[^"]+" id="${id}"`), id);
  assert.match(page, /<ol class="sd-card sd-list sd-mark__lineup-list" role="list">|Nobody has marked yet/);
  assert.match(page, /<script src="\/js\/mark\.js\?v=\d+"><\/script>/);

  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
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
  assert.match(page, /<h1 class="sd-title-2">Thursday bhajans<\/h1>/);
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
