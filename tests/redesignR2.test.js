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
  assert.equal((src.match(/\.sort\(compareLineup\)/g) || []).length, 3);
  assert.doesNotMatch(src, /a\.list_order === 0\) return 1/);
});
