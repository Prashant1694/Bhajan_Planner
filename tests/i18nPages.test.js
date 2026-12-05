// The multilingual module L2: Home, Mark a bhajan (with the page that says a session is not open) and the Live Plan
// in Hindi and Gujarati. The data keeps its English (the form still sends "Shiva" and "medium slow"); what a person
// reads is in their language: the words, the deity names, the tempos, the dates and times.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

process.env.BP_TEST_SHELL = "1";
const { setupTestDb } = require("./setup");
const i18n = require("../services/i18n");
const core = require("../public/js/ui/i18n");

const shown = (lang, key, params) => core.escapeHtml(i18n.t(lang, key, params));

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/);
  return m ? m[1] : "";
}

// The page itself, without the frame around it.
function mainOf(html) {
  const m = /<main[\s\S]*<\/main>/.exec(html);
  return m ? m[0] : html;
}

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

async function singerIn(lang) {
  const agent = request.agent(app);
  const login = await agent.get("/singer/login");
  const res = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(res.status, 200);
  return { get: (url) => agent.get(url).set("Cookie", `bp_lang=${lang}`) };
}

function nextThursday() {
  const { getThursdaySubmissionStatus } = require("../services/helpers");
  const thu = getThursdaySubmissionStatus();
  return thu.openThursday || thu.nextThursdayDate;
}

test("i18n L2: Home in Hindi: its words, no English sentence of its own, the days in Hindi", async () => {
  const res = await request(app).get("/").set("Cookie", "bp_lang=hi");
  assert.equal(res.status, 200);
  const page = mainOf(res.text);
  for (const key of ["home.tiles", "home.seeAll", "common.samastha"]) assert.ok(page.includes(shown("hi", key)), `${key} in Hindi`);
  assert.doesNotMatch(page, /Marking closes|Bhajans start at|Mark a bhajan/, "no English sentence of Home's own");
  assert.match(page, /(सोमवार|मंगलवार|बुधवार|गुरुवार|शुक्रवार|शनिवार|रविवार)/, "a weekday in Hindi");
});

test("i18n L2: Mark in Gujarati: the steps, the deity cards in Gujarati with their stored names, the tempos, the closing day", async () => {
  const agent = await singerIn("gu");
  const res = await agent.get(`/submit-form?session_date=${nextThursday()}`);
  assert.equal(res.status, 200);
  const page = mainOf(res.text);
  assert.ok(page.includes(`data-role="step-of" aria-live="polite">${shown("gu", "js.mark.stepOf", { n: 1 })}</p>`), "Step 1 of 4 in Gujarati");
  assert.ok(page.includes(`<h2 class="sd-mark__step-title" id="markStep1" tabindex="-1">${shown("gu", "mark.step1")}</h2>`));
  assert.ok(page.includes(shown("gu", "mark.markIt")), "Mark it");
  // The deity cards: the name in Gujarati, the stored name in data-deity (the form sends it).
  assert.match(page, /data-deity="Shiva"[^>]*>[\s\S]*?<span class="sd-mark__deity-name">શિવ<\/span>/);
  assert.match(page, /data-deity="SarvaDharma"[^>]*>[\s\S]*?<span class="sd-mark__deity-name">સર્વ ધર્મ<\/span>/);
  // The tempos: the value the form sends stays English, the label is Gujarati.
  assert.match(page, /value="medium slow"><label for="markTempo1">મધ્યમ-ધીમું<\/label>/);
  // Marking closes the night before, said in Gujarati (the session is a Thursday: Wednesday).
  assert.ok(page.includes(shown("gu", "home.line.open", { day: "બુધવાર" })), "closes on Wednesday, in Gujarati");
  assert.match(page, /<h1 class="sd-title-2">ગુરુવાર, \d{1,2} [^<]+ માટે<\/h1>/, "the session's day in Gujarati");
  assert.doesNotMatch(page, />\s*(Step|Next|Back|Change|Tempo|Raag|Mark it)\b/, "no English button or label left");
});

test("i18n L2: a session that is not open says so in Hindi, its date in Hindi, with the open ones to choose", async () => {
  const { addDays } = require("../services/sessionTimes");
  const friday = addDays(nextThursday(), 8);
  const agent = await singerIn("hi");
  const res = await agent.get(`/submit-form?session_date=${friday}`);
  assert.equal(res.status, 200);
  const page = mainOf(res.text);
  assert.ok(page.includes(`<h1 class="sd-heading">${shown("hi", "mark.select.notOpenHeading")}</h1>`));
  assert.match(page, /<strong>शुक्रवार, \d{1,2} [^<]+<\/strong>/, "the date in Hindi, bold");
  assert.ok(page.includes(shown("hi", "mark.select.chooseAvailable")));
  assert.ok(page.includes(shown("hi", "common.backHome")));
  assert.doesNotMatch(page, /Session Not Open|Please select/);
});

test("i18n L2: the Live Plan in Hindi: the lineup's deities and tempos, the partner, the printed table, the picker", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const date = nextThursday();
  await BhajanSubmission.bulkCreate([
    { session_date: date, singer_name: "Other Singer", gender: "Female", partner_name: "Thulasi", title: "L2 Ganesha First", deity: "Ganesha", scale: "5P", speed: "medium slow" },
    { session_date: date, singer_name: "Test Singer", gender: "Male", title: "L2 Shiva Mine", deity: "Shiva", scale: "4.5", speed: "Fast" }
  ]);
  try {
    const agent = await singerIn("hi");
    const res = await agent.get(`/plan-view?session_date=${date}`);
    assert.equal(res.status, 200);
    const page = mainOf(res.text);
    assert.ok(page.includes(`<h1 class="sd-title-2">${shown("hi", "plan.title.thursday")}</h1>`));
    assert.match(page, /<p class="sd-meta">2 भजन · 7:30 PM से<\/p>/);
    const list = page.slice(page.indexOf('data-role="plan-list"'), page.indexOf("<!-- On paper -->"));
    assert.match(list, /data-title="L2 Ganesha First" data-singer="Other Singer, Thulasi के साथ"/, "the stored title; the pair in Hindi");
    assert.match(list, /aria-hidden="true"><\/span>गणेश<\/span>\s*<span class="sd-tempo">मध्यम-धीमा<\/span>/);
    assert.match(list, /<span class="sd-tempo">तेज़<\/span>/);
    assert.match(list, /<span class="sd-status sd-status--published">आप<\/span>/, "the singer's own");
    const paper = page.slice(page.indexOf("<!-- On paper -->"));
    assert.match(paper, /<th>गायक<\/th>/);
    assert.match(paper, /<small class="plan-partner-sub">Thulasi के साथ<\/small>/);
    assert.match(paper, /<strong>संगतकार \(हारमोनियम और तबला\):<\/strong>/);
    assert.match(page, /<option value="\d{4}-\d{2}-\d{2}" selected>[^<]*· इस गुरुवार<\/option>/, "the picker in Hindi");
    assert.doesNotMatch(page, />\s*(Calendar|Print|Now singing|Up next|Tune|Singer|Deity|Tempo)\s*</, "no English label left");
  } finally {
    await BhajanSubmission.destroy({ where: { session_date: date, title: ["L2 Ganesha First", "L2 Shiva Mine"] } });
  }
});

test("i18n L2: the browser has Mark's and the Live Plan's words, the deity names and the tempos", async () => {
  const res = await request(app).get("/i18n/gu.js");
  assert.equal(res.status, 200);
  for (const key of ["js.mark.stepOf", "js.mark.cooldown.lately", "js.plan.nextYou", "common.withPartner", "common.raagOf", "term.deity.sarvadharma", "term.speed.mediumslow"]) {
    assert.ok(res.text.includes(JSON.stringify(key)), `${key} is sent`);
  }
});
