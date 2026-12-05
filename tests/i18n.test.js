// The multilingual module (L0): the shared phrase code, the language files, the keys the code uses, and how a
// request's language is picked and switched.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb } = require("./setup");
const core = require("../public/js/ui/i18n");
const i18n = require("../services/i18n");
const { usedKeys, mentionedKeys, ROOT } = require("./helpers/i18nScan");

// Keys the code builds at run time (so no literal t("...") names them): their prefixes.
const DYNAMIC_PREFIXES = [
  "term.",
  "common.gender.",
  "mark.session.",
  "common.bulletin.category.",
  "error.4",
  "error.5",
  "js.reports.cat.",
  "js.reports.subject.",
  "js.reports.description.",
  "js.reports.more.",
  "js.tanpura.speed",
  "common.reportStatus.",
  "activity.place.",
  "rem.tries.",
  // Mark's "not marked" page: srv.mark.<key>.title / .text (controllers/plannerController.js renderStatusPage;
  // tests/i18nPages.test.js checks every key it names).
  "srv.mark."
];
// A Hindi or Gujarati phrase may equal the English one only when it has no Latin words in it (a number, a sign) or
// its key is listed here (a name that stays as it is).
const SAME_AS_ENGLISH = new Set([]);

const DEVANAGARI = /[ऀ-ॿ]/;
const GUJARATI = /[઀-૿]/;

function readLocale(lang) {
  const read = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {});
  return {
    ...read(path.join(ROOT, "locales", `${lang}.json`)),
    ...read(path.join(ROOT, "locales", "terms", `${lang}.json`))
  };
}

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/);
  return m ? m[1] : "";
}

// ---------- The shared code (public/js/ui/i18n.js) ----------

test("i18n L0: a phrase is filled in, a missing key shows itself, a missing value stays visible", () => {
  const tr = core.createTranslator("hi", { "a.b": "नमस्ते {name}", "a.c": "{x} और {y}" });
  assert.equal(tr.lang, "hi");
  assert.equal(tr.t("a.b", { name: "राम" }), "नमस्ते राम");
  assert.equal(tr.t("a.c", { x: 1 }), "1 और {y}");
  assert.equal(tr.t("a.missing"), "a.missing");
  assert.equal(core.createTranslator("fr", {}).lang, "en", "an unknown language is English");
});

test("i18n L0: plurals follow each language's rule (Hindi and Gujarati: 0 and 1 are 'one')", () => {
  const messages = { "n.one": "{count} one", "n.other": "{count} other" };
  const en = core.createTranslator("en", messages);
  const hi = core.createTranslator("hi", messages);
  const gu = core.createTranslator("gu", messages);
  assert.equal(en.t("n", { count: 1 }), "1 one");
  assert.equal(en.t("n", { count: 0 }), "0 other");
  assert.equal(hi.t("n", { count: 0 }), "0 one");
  assert.equal(gu.t("n", { count: 1 }), "1 one");
  assert.equal(gu.t("n", { count: 5 }), "5 other");
  assert.equal(core.createTranslator("en", { "m.other": "{count} only" }).t("m", { count: 1 }), "1 only", "falls back to .other");
  assert.ok(en.has("n") && !en.has("x"));
});

test("i18n L0: dates in each language, a calendar day never shifted, digits 0-9", () => {
  const en = core.createTranslator("en", {});
  const hi = core.createTranslator("hi", {});
  const gu = core.createTranslator("gu", {});
  assert.equal(en.date("2026-12-05", "long"), "Saturday, 5 December 2026");
  assert.equal(hi.date("2026-12-05", "long"), "शनिवार, 5 दिसंबर 2026");
  assert.match(gu.date("2026-12-05", "long"), /^શનિવાર, 5 ડિસેમ્બર,? 2026$/);
  // 31 Dec 23:30 in India is still 31 Dec, whatever the server's own time zone.
  assert.match(en.date(new Date("2026-12-31T18:00:00Z"), "dayMonth"), /^31 December$/);
  assert.equal(en.date("", "long"), "");
  assert.equal(en.date("not a date", "long"), "");
  assert.doesNotMatch(gu.date("2026-12-05", "medium") + hi.date("2026-12-05", "medium"), /[०-९૦-૯]/);
});

test("i18n L0: deity and raag names are translated part by part; an unknown part stays as written", () => {
  const tr = core.createTranslator("hi", { "term.deity.rama": "राम", "term.deity.krishna": "कृष्ण", "term.raag.yamankalyan": "यमन कल्याण" });
  assert.equal(tr.deity("Rama, Krishna"), "राम, कृष्ण");
  assert.equal(tr.deity("Rama, Ayyappa"), "राम, Ayyappa");
  assert.equal(tr.raag("Yaman Kalyan"), "यमन कल्याण");
  assert.equal(tr.deity(""), "");
  assert.equal(core.termKey("Sarva Dharma"), "sarvadharma");
});

// ---------- The language files ----------

test("i18n L0: Hindi and Gujarati have every English key, the same placeholders, and no HTML", () => {
  const en = readLocale("en");
  assert.ok(Object.keys(en).length > 0);
  for (const lang of ["hi", "gu"]) {
    const other = readLocale(lang);
    const script = lang === "hi" ? DEVANAGARI : GUJARATI;
    const problems = [];
    for (const key of Object.keys(en)) {
      if (!(key in other)) {
        problems.push(`${lang}: missing ${key}`);
        continue;
      }
      const text = other[key];
      if (typeof text !== "string" || !text.trim()) problems.push(`${lang}: empty ${key}`);
      if (core.placeholders(text).join() !== core.placeholders(en[key]).join()) problems.push(`${lang}: placeholders differ in ${key}`);
      if (text === en[key] && /[A-Za-z]{2}/.test(text) && !SAME_AS_ENGLISH.has(key)) problems.push(`${lang}: not translated: ${key}`);
      if (text !== en[key] && /[A-Za-z]{3}/.test(text.replace(/\{[a-zA-Z0-9_]+\}/g, "")) && !script.test(text)) {
        problems.push(`${lang}: no ${lang === "hi" ? "Devanagari" : "Gujarati"} letters in ${key}`);
      }
    }
    for (const key of Object.keys(other)) if (!(key in en)) problems.push(`${lang}: ${key} is not in English`);
    assert.deepEqual(problems, []);
  }
  for (const [key, text] of Object.entries(en)) {
    assert.doesNotMatch(text, /<[a-z/!]/i, `${key} holds HTML`);
    assert.match(key, /^[a-z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/, `${key} is a dotted key`);
  }
});

test("i18n L0: a plural comes as .one and .other, and the shipped phrases and the terms do not share a key", () => {
  const en = readLocale("en");
  for (const key of Object.keys(en)) {
    if (key.endsWith(".one")) assert.ok(`${key.slice(0, -4)}.other` in en, `${key} has its .other`);
  }
  const terms = path.join(ROOT, "locales", "terms", "en.json");
  if (fs.existsSync(terms)) {
    const main = JSON.parse(fs.readFileSync(path.join(ROOT, "locales", "en.json"), "utf8"));
    for (const key of Object.keys(JSON.parse(fs.readFileSync(terms, "utf8")))) {
      assert.ok(key.startsWith("term."), `${key} in terms starts with term.`);
      assert.ok(!(key in main), `${key} is in both files`);
    }
  }
});

// ---------- The keys the code uses ----------

test("i18n L0: every key the code names exists, and a page script only names keys sent to the browser", () => {
  const en = readLocale("en");
  const exists = (key) => key in en || `${key}.other` in en;
  const problems = [];
  for (const { key, file, client } of usedKeys()) {
    if (!exists(key)) problems.push(`${file}: ${key} is not in locales/en.json`);
    if (client && !i18n.isClientKey(key)) problems.push(`${file}: ${key} is used by a page script but is not under ${i18n.CLIENT_PREFIXES.join(" ")}`);
  }
  assert.deepEqual([...new Set(problems)], []);
});

test("i18n L0: no key in the files is unused", () => {
  const en = readLocale("en");
  const used = new Set(usedKeys().map((u) => u.key));
  for (const key of mentionedKeys(new Set(Object.keys(en).map((k) => k.split(".")[0])))) used.add(key);
  const unused = Object.keys(en).filter((key) => {
    const base = key.replace(/\.(one|other)$/, "");
    if (used.has(key) || used.has(base)) return false;
    return !DYNAMIC_PREFIXES.some((p) => key.startsWith(p));
  });
  assert.deepEqual(unused, []);
});

// ---------- Picking the language ----------

test("i18n L0: the language is picked: just chosen > this device > the singer > the phone > English", () => {
  assert.equal(i18n.pickLocale({ query: "gu", cookie: "hi", singer: "en", acceptLanguage: "hi" }), "gu");
  assert.equal(i18n.pickLocale({ cookie: "hi", singer: "gu" }), "hi");
  assert.equal(i18n.pickLocale({ cookie: "xx", singer: "gu" }), "gu");
  assert.equal(i18n.pickLocale({ acceptLanguage: "gu-IN,gu;q=0.9,en;q=0.8" }), "gu");
  assert.equal(i18n.pickLocale({ acceptLanguage: "en-IN,en;q=0.9,hi;q=0.8" }), "en", "only the phone's first language counts");
  assert.equal(i18n.pickLocale({}), "en");
});

test("i18n L0: an admin's correction replaces the shipped phrase; an empty one does not", () => {
  const key = "common.language.unknown";
  const shipped = i18n.t("hi", key);
  try {
    i18n.setOverrides({ hi: { [key]: "यह भाषा अभी नहीं है।" }, gu: { [key]: "  " } });
    assert.equal(i18n.t("hi", key), "यह भाषा अभी नहीं है।");
    assert.equal(i18n.t("gu", key), readLocale("gu")[key]);
    assert.notEqual(i18n.clientScript("hi").body.indexOf("यह भाषा अभी नहीं है।"), -1, "the page scripts get it too");
  } finally {
    i18n.setOverrides({});
  }
  assert.equal(i18n.t("hi", key), shipped);
});

// ---------- Over HTTP ----------

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

test("i18n L0: a page is answered in the device's language, with <html lang> and its phrases script", async () => {
  const plain = await request(app).get("/plan-view");
  assert.equal(plain.status, 200);
  assert.match(plain.text, /<html lang="en"/);

  const hindi = await request(app).get("/plan-view").set("Cookie", "bp_lang=hi");
  assert.match(hindi.text, /<html lang="hi"/);
  assert.equal(hindi.headers["content-language"], "hi");
  const script = i18n.clientScript("hi").url;
  assert.ok(hindi.text.includes(`<script src="${script}"></script>`), "the Hindi phrases script");
  assert.match(hindi.text, /rel="preload" href="\/fonts\/noto-sans-devanagari-v33-devanagari\.woff2"/);

  const phone = await request(app).get("/plan-view").set("Accept-Language", "gu-IN,gu;q=0.9");
  assert.match(phone.text, /<html lang="gu"/);

  const chosen = await request(app).get("/plan-view?lang=gu");
  assert.match(chosen.text, /<html lang="gu"/);
  assert.match(String(chosen.headers["set-cookie"]), /bp_lang=gu/, "?lang= is remembered");

  const admin = await request(app).get("/admin-login").set("Cookie", "bp_lang=hi");
  assert.match(admin.text, /<html lang="en"/, "the admin pages stay English for now");
  assert.ok(admin.text.includes(i18n.clientScript("en").url), "with the English phrases");
});

test("i18n L0: /i18n/<lang>.js is the language's phrases, cached for good at its version", async () => {
  const { hash, url } = i18n.clientScript("gu");
  const res = await request(app).get(url);
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /javascript/);
  assert.match(res.headers["cache-control"], /immutable/);
  const sandbox = {};
  new Function("window", res.text)(sandbox);
  assert.equal(sandbox.BP_I18N.lang, "gu");
  assert.equal(sandbox.BP_I18N.messages["common.language.unknown"], readLocale("gu")["common.language.unknown"]);
  for (const key of Object.keys(sandbox.BP_I18N.messages)) assert.ok(i18n.isClientKey(key), `${key} is meant for the browser`);

  const old = await request(app).get("/i18n/gu.js?v=old");
  assert.match(old.headers["cache-control"], /no-cache/, "an old version is not cached for good");
  assert.notEqual(hash, i18n.clientScript("hi").hash);
  assert.equal((await request(app).get("/i18n/fr.js")).status, 404);
});

test("i18n L0: the switch remembers the choice on the device and on the singer's account", async () => {
  const Singer = require("../models/Singer");
  const visitor = request.agent(app);
  const page = await visitor.get("/plan-view");
  const res = await visitor.post("/api/language").set("X-CSRF-Token", csrfOf(page.text)).send({ lang: "hi" });
  assert.equal(res.status, 200);
  assert.deepEqual({ ok: res.body.ok, lang: res.body.lang, saved: res.body.saved }, { ok: true, lang: "hi", saved: false });
  assert.match((await visitor.get("/plan-view")).text, /<html lang="hi"/);

  const bad = await visitor.post("/api/language").set("X-CSRF-Token", csrfOf(page.text)).send({ lang: "fr" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, readLocale("hi")["common.language.unknown"], "the error is in the page's language");

  const singer = request.agent(app);
  const login = await singer.get("/singer/login");
  const signedIn = await singer.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(signedIn.status, 200);
  const hub = await singer.get("/plan-view");
  const chose = await singer.post("/api/language").set("X-CSRF-Token", csrfOf(hub.text)).send({ lang: "gu" });
  assert.equal(chose.body.saved, true);
  assert.equal((await Singer.findByPk(1)).preferred_language, "gu");

  // A new phone: no cookie yet, so the singer's own choice.
  const phone = request.agent(app);
  const phoneLogin = await phone.get("/singer/login");
  await phone.post("/api/singer/login").set("X-CSRF-Token", csrfOf(phoneLogin.text)).send({ singer_id: 1, pin: "1234" });
  const fresh = await phone.get("/plan-view");
  assert.match(fresh.text, /<html lang="gu"/);

  // The plain form: back to the page it came from, never to another site.
  const form = await visitor.post("/language").type("form").send({ lang: "en", next: "//evil.example/x", _csrf: csrfOf(page.text) });
  assert.equal(form.status, 303);
  assert.equal(form.headers.location, "/");
  await Singer.update({ preferred_language: null }, { where: { id: 1 } });
});
