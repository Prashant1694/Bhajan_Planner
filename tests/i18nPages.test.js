// The multilingual module L2-L4: Home, Mark a bhajan (with the page that says a session is not open), the Live Plan,
// the Songbook, a bhajan's page, the tanpura, My Hub, Archives, Bulletins, the reports, reminders, About and My
// activity in Hindi and Gujarati. The data keeps its English (the form still
// sends "Shiva" and "medium slow"); what a person reads is in their language: the words, the deity, raag and tempo
// names, the dates and times.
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

// L3: the Songbook, a bhajan's page and the tanpura. Titles and words stay as stored; the deity, raag, tempo,
// language and level are read through the terms.
async function bhajanFor(fields) {
  const MasterBhajan = require("../models/MasterBhajan");
  const { invalidateMasterCache } = require("../services/catalogCache");
  const b = await MasterBhajan.create({ deity: "Krishna", shruti: "5P", shruti_female: "2P", is_active: true, ...fields });
  invalidateMasterCache();
  return b;
}

test("i18n L3: a raag's name is translated name by name, '~' and the stored English kept apart", () => {
  const hi = i18n.translator("hi");
  const en = i18n.translator("en");
  assert.equal(hi.raag("Kalyani / Yaman"), "कल्याणी / यमन");
  assert.equal(hi.raag("mishra abheri / bhimpalas"), "मिश्र आभेरि / भीमपलास");
  assert.equal(hi.raag("minor (sindhu bhairavi / bhairavi)"), "माइनर (सिंधु भैरवी / भैरवी)");
  assert.equal(hi.raag("charukeshi, pilu, ~ darbari"), "चारुकेशी, पीलू, ~ दरबारी", "'close to' stays");
  assert.equal(hi.raag("Unknown Raag"), "Unknown Raag", "an unknown name stays as written");
  assert.equal(en.raag("mishra kalyani / yaman"), "Mishra Kalyani / Yaman");
  assert.equal(en.raag("Shree - Carnatic"), "Shree - Carnatic");
});

test("i18n L3: the Songbook in Gujarati: its words, the filters' names in Gujarati with their stored values", async () => {
  const b = await bhajanFor({ title: "L3 Gujarati Raag", raga: "mishra kalyani / yaman", tempo: "medium slow" });
  try {
    const agent = await singerIn("gu");
    const res = await agent.get("/master-bank");
    assert.equal(res.status, 200);
    const page = mainOf(res.text);
    for (const key of ["bank.searchLabel", "bank.anyTempo", "bank.anyRaag", "bank.practise", "bank.repertoire"]) {
      assert.ok(page.includes(shown("gu", key)), `${key} in Gujarati`);
    }
    assert.ok(page.includes(shown("gu", "bank.searchPlaceholder")), "the search's hint");
    assert.match(page, /<option value="mishra kalyani \/ yaman">મિશ્ર કલ્યાણી \/ યમન \(1\)<\/option>/, "the raag filter: stored value, Gujarati name");
    assert.match(page, /<option value="medium slow">મધ્યમ-ધીમું<\/option>/, "the tempo filter");
    const tempos = [...page.matchAll(/<select id="filterBankTempo"[\s\S]*?<\/select>/g)][0][0];
    assert.equal((tempos.match(/<option value="medium">/g) || []).length, 1, "a tempo once, whatever its case");
    assert.match(page, /સાઈ · રાગ [^<]+ · [^<]+/, "a row's deity, raag and tempo in Gujarati");
    assert.doesNotMatch(page, />\s*(Filters|Clear filters|Keep practising|Your repertoire|Mark|Save|Any tempo|Any raag)\s*</, "no English label left");
  } finally {
    await b.destroy();
  }
});

test("i18n L3: a bhajan's page in Hindi: deity, raag, tempo, language and level in Hindi; title and words as stored", async () => {
  const b = await bhajanFor({ title: "L3 Hari Om", raga: "mishra kalyani / yaman", tempo: "medium slow", language: "sanskrit / hindi", level: "simple", lyrics: "Hari Om Hari Om\nGovinda Gopala" });
  try {
    const agent = await singerIn("hi");
    const res = await agent.get(`/bhajan/${b.id}`);
    assert.equal(res.status, 200);
    const page = mainOf(res.text);
    assert.match(page, /<p class="sd-bhajan__kicker">कृष्ण · राग मिश्र कल्याणी \/ यमन<\/p>/);
    assert.match(page, /<p class="sd-bhajan__facts">मध्यम-धीमा · संस्कृत \/ हिंदी · सरल<\/p>/);
    assert.ok(page.includes("L3 Hari Om") && page.includes("Govinda Gopala"), "the title and the words as stored");
    for (const key of ["bhajan.history.never", "bhajan.words", "bhajan.report", "js.reports.cat.lyrics", "js.reports.cat.other", "bhajan.markIt"]) {
      assert.ok(page.includes(shown("hi", key)), `${key} in Hindi`);
    }
    assert.ok(page.includes(shown("hi", "js.bhajan.tanpuraIn", { note: "G" })), "the tanpura in the bhajan's key");
    assert.doesNotMatch(page, />\s*(Pitch|Words|Listen|Report a mistake|Mark it|Sing|More|Send the report|Thank you)\s*</, "no English label left");
  } finally {
    await b.destroy();
  }
});

test("i18n L3: the browser has the Songbook's, the bhajan page's and the tanpura's words, the raag names and the swaras", async () => {
  const res = await request(app).get("/i18n/hi.js");
  assert.equal(res.status, 200);
  for (const key of ["js.bank.count.one", "js.bank.savedTo", "js.bhajan.playNote", "js.bhajan.keyboardRaag", "js.tanpura.speed3", "js.tanpura.said", "term.raag.yaman", "term.raag.mishra", "term.swaraShort.n", "common.voice.ladies"]) {
    assert.ok(res.text.includes(JSON.stringify(key)), `${key} is sent`);
  }
});

// L4: the rest of the singer side. Each page: its own words in the language asked for, and not their English.
async function inLanguage(get, url, lang, keys) {
  const res = await get(url);
  assert.equal(res.status, 200, url);
  const page = mainOf(res.text);
  for (const key of keys) {
    assert.ok(page.includes(shown(lang, key)), `${url}: ${key} in ${lang}`);
    assert.ok(!page.includes(`>${shown("en", key)}<`), `${url}: ${key} not in English`);
  }
  return res.text;
}
const anyone = (lang) => (url) => request(app).get(url).set("Cookie", `bp_lang=${lang}`);

test("i18n L4: My Hub in Gujarati, Archives and Bulletins in Hindi, the reports and reminders pages in Gujarati", async () => {
  const gu = await singerIn("gu");
  await inLanguage(gu.get, "/my-hub", "gu", ["hub.pin.title", "hub.history.title", "hub.settings", "hub.set.reminders"]);
  await inLanguage(gu.get, "/my-reports", "gu", ["reports.title"]);
  await inLanguage(anyone("gu"), "/notification-settings", "gu", ["rem.lead", "rem.haptics"]);
  await inLanguage(anyone("hi"), "/database", "hi", ["common.nav.archives", "archive.empty.title"]);
  await inLanguage(anyone("hi"), "/bulletins", "hi", ["news.lead"]);
});

test("i18n L4: About in Hindi: its words, the tab's title, the credits' links still open in a new tab", async () => {
  const html = await inLanguage(anyone("hi"), "/about", "hi", ["about.what.title", "about.made.text", "about.sounds.title", "about.fonts.text"]);
  assert.ok(html.includes(shown("hi", "hub.set.about")), "the tab's title");
  for (const url of ["https://freesound.org/s/153262/", "https://creativecommons.org/licenses/by/4.0/", "https://github.com/sgossner/VCSL"]) {
    assert.ok(html.includes(`<a href="${url}" target="_blank" rel="noopener noreferrer">`), url);
  }
});

test("i18n L4: My activity's steps and days in Hindi; English when no language is given", () => {
  const { activityDays, stepOf } = require("../services/activityWords");
  const hi = i18n.translator("hi");
  assert.equal(stepOf({ action: "USER_LOGIN" }, hi).text, i18n.t("hi", "activity.signedIn"));
  assert.equal(stepOf({ action: "USER_LOGIN" }).text, "Signed in");
  const opened = stepOf({ action: "VIEW_PAGE", page_url: "/master-bank?deity=Shiva" }, hi).text;
  assert.equal(opened, i18n.t("hi", "activity.opened", { place: i18n.t("hi", "activity.place.songbook") }));
  const now = new Date("2026-12-05T12:00:00Z");
  const days = activityDays([{ action: "USER_LOGIN", created_at: "2026-12-01T14:00:00Z" }], now, hi);
  assert.equal(days.length, 1);
  assert.match(days[0].label, /मंगलवार/, "the day in Hindi");
});

test("i18n L4: the browser has My Hub's, Archives', the reports', the reminders' and the players' words", async () => {
  const res = await request(app).get("/i18n/gu.js");
  assert.equal(res.status, 200);
  for (const key of ["js.hub.away", "js.archive.found.one", "js.reports.cat.lyrics", "js.notif.minutes.one", "js.rem.noPin", "js.audio.jump", "js.live.listening.other", "common.reportStatus.pending"]) {
    assert.ok(res.text.includes(JSON.stringify(key)), `${key} is sent`);
  }
});

// L5: the server's words to singers.
test("i18n L5: every answer of Mark's 'not marked' page has its heading and words in all three languages", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(path.join(__dirname, "..", "controllers", "plannerController.js"), "utf8");
  const keys = [...source.matchAll(/^\s+key: "([a-zA-Z]+)",?$/gm)].map((m) => m[1]);
  assert.ok(keys.length >= 15, String(keys.length));
  for (const lang of ["en", "hi", "gu"]) {
    const has = (key) => i18n.t(lang, key) !== key;
    for (const key of keys) {
      assert.ok(has(`srv.mark.${key}.title`), `${lang}: srv.mark.${key}.title`);
      if (key !== "locked") assert.ok(has(`srv.mark.${key}.text`), `${lang}: srv.mark.${key}.text`);
    }
  }
});

test("i18n L5: Mark's answer in Hindi (a date that does not exist, a closed session), My Hub's answers in Gujarati", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const mb = await MasterBhajan.findOne({ where: { deity: "Ganesha", is_active: true } });
  const form = (sessionDate) => ({ session_date: sessionDate, singer_name: "Test Singer", gender: "Male", deity: "Ganesha", title: mb.title, master_bhajan_id: mb.id, speed: "Medium", scale: "5" });
  const agent = request.agent(app).set("X-Forwarded-For", "10.71.1.1");
  const login = await agent.get("/singer/login");
  await agent.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  const csrf = csrfOf((await agent.get("/submit-form")).text);
  const post = (date, lang) => agent.post("/submit-form").set("Cookie", `bp_lang=${lang}`).set("X-CSRF-Token", csrf).type("form").send(form(date));

  const impossible = await post("2027-02-31", "hi");
  assert.equal(impossible.status, 400);
  assert.ok(impossible.text.includes(shown("hi", "srv.mark.noSuchDate.title")), "the heading in Hindi");
  assert.ok(impossible.text.includes(shown("hi", "srv.mark.noSuchDate.text")), "the words in Hindi");
  assert.ok(impossible.text.includes(`>${shown("hi", "error.goBack")}<`), "the way back in Hindi");
  const closed = await post("2026-10-15", "gu");
  assert.equal(closed.status, 400);
  assert.ok(closed.text.includes(shown("gu", "srv.mark.notOpen.title")), "a closed session in Gujarati");
  assert.match((await post("2026-10-15", "en")).text, /Session Not Open/, "English as before");

  // My Hub: a new PIN that is not 4 numbers, a pitch saved.
  const pin = await agent.post("/api/singer/change-pin").set("Cookie", "bp_lang=gu").set("X-CSRF-Token", csrf).send({ current_pin: "1234", new_pin: "12" });
  assert.equal(pin.body.error, i18n.t("gu", "srv.hub.newPinDigits"));
});

test("What is new says as many steps as marking has, in each language", () => {
  const four = { en: "four", hi: "चार", gu: "ચાર" };
  for (const [lang, word] of Object.entries(four)) {
    assert.match(i18n.t(lang, "js.mark.stepOf", { n: 1 }), /4/, lang);
    assert.ok(i18n.t(lang, "prompt.whatsNew.point2").includes(word), lang);
  }
});

test("i18n L5: a rate limit and a server failure speak the request's language; English stays as it was", async () => {
  const { rateLimit } = require("../middleware/security");
  const express = require("express");
  const mini = express();
  mini.use((req, res, next) => {
    const lang = /bp_lang=(\w+)/.exec(req.headers.cookie || "");
    req.t = (key, params) => i18n.t(lang ? lang[1] : "en", key, params);
    req.locale = lang ? lang[1] : "en";
    next();
  });
  mini.get("/api/x", rateLimit({ windowMs: 60000, max: 0, message: "srv.limit.pin" }), (req, res) => res.json({ ok: true }));
  const hi = await request(mini).get("/api/x").set("Cookie", "bp_lang=hi");
  assert.equal(hi.status, 429);
  assert.equal(hi.body.error, i18n.t("hi", "srv.limit.pin"));
  const en = await request(mini).get("/api/x");
  assert.equal(en.body.error, "Too many PIN attempts. Please wait 15 minutes.");

  const { serverFailed } = require("../services/errorResponse");
  mini.get("/api/fail", (req, res) => serverFailed(req, res, new Error("test"), "load the bulletins"));
  const failedHi = await request(mini).get("/api/fail").set("Cookie", "bp_lang=hi");
  assert.equal(failedHi.status, 500);
  assert.ok(failedHi.body.error.startsWith(i18n.t("hi", "srv.failed.json", { ref: failedHi.body.ref })), failedHi.body.error);
  const failedEn = await request(mini).get("/api/fail");
  assert.match(failedEn.body.error, /^Could not load the bulletins\. Try again in a moment \(reference \w+\)\.$/);
});
