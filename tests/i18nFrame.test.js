// The multilingual module L1: the frame (app bar, rail, tab bar, prompts), the sign-in page, the error pages and the
// static pages in Hindi and Gujarati, and the language switch in each of its places.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");

// Rendered with the shell on, as a phone sees Home and My Hub.
process.env.BP_TEST_SHELL = "1";
const { setupTestDb } = require("./setup");
const i18n = require("../services/i18n");
const core = require("../public/js/ui/i18n");
const theme = require("../public/js/ui/theme-init.js");

const ROOT = path.join(__dirname, "..");
const phrases = {};
for (const lang of ["en", "hi", "gu"]) phrases[lang] = JSON.parse(fs.readFileSync(path.join(ROOT, "locales", `${lang}.json`), "utf8"));

// A phrase as a page shows it (EJS escapes it).
function shown(lang, key, params) {
  return core.escapeHtml(i18n.t(lang, key, params));
}

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/);
  return m ? m[1] : "";
}

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

test("i18n L1: Home's frame in Hindi: tabs, rail, skip link, the switch on Hindi, the prompt in all three languages", async () => {
  const res = await request(app).get("/").set("Cookie", "bp_lang=hi");
  assert.equal(res.status, 200);
  assert.match(res.text, /<html lang="hi"/);
  for (const key of ["common.tab.home", "common.tab.bank", "common.tab.plan", "common.tab.singer", "shell.skip", "shell.rail.more", "common.nav.archives", "common.nav.bulletins"]) {
    assert.ok(res.text.includes(shown("hi", key)), `${key} in Hindi`);
  }
  const tabbar = /<nav class="sd-tabbar[\s\S]*?<\/nav>/.exec(res.text);
  assert.ok(tabbar, "the tab bar");
  assert.doesNotMatch(tabbar[0], />(Home|Songbook|Live Plan|My Hub)</, "no English tab label left");
  assert.ok(tabbar[0].includes(`aria-label="${shown("hi", "shell.tabs")}"`), "the tab bar's name");
  assert.match(res.text, /<span class="sd-shell-bar__org" lang="en">SSSSO Gandhinagar<\/span>/, "the organisation's name as it is");

  const rail = /<form class="sd-lang sd-lang--rail"[\s\S]*?<\/form>/.exec(res.text);
  assert.ok(rail, "the rail has the switch");
  assert.match(rail[0], /data-testid="language-switch-rail"/);
  assert.match(rail[0], /<input type="radio" id="lang-rail-hi" name="lang" value="hi" checked>/);
  assert.match(rail[0], /<label for="lang-rail-gu" lang="gu">ગુજરાતી<\/label>/);
  assert.match(rail[0], /name="next" value="\/"/, "the plain form comes back here");
  assert.match(res.text, /data-testid="language-switch-sheet"/, "a visitor has the switch in the bell's sheet too");

  const prompt = /<dialog [^>]*id="langPromptOverlay"[\s\S]*?<\/dialog>/.exec(res.text);
  assert.ok(prompt, "the language prompt is there");
  for (const lang of ["en", "hi", "gu"]) {
    assert.ok(prompt[0].includes(`<span lang="${lang}">${shown(lang, "prompt.language.title")}</span>`), `its title in ${lang}`);
    assert.match(prompt[0], new RegExp(`data-testid="prompt-language-${lang}"`));
    assert.ok(prompt[0].includes(shown(lang, "prompt.language.sample")), `the ${lang} button speaks ${lang}`);
  }
  assert.match(prompt[0], /value="hi" lang="hi" data-testid="prompt-language-hi" aria-current="true"/, "the page's language is marked");
  assert.match(res.text, /<script src="\/js\/ui\/language\.js\?v=\d+"><\/script>/);
});

test("i18n L1: the sign-in page in Gujarati, with the switch on its card", async () => {
  const res = await request(app).get("/singer/login").set("Cookie", "bp_lang=gu");
  assert.equal(res.status, 200);
  assert.match(res.text, /<html lang="gu"/);
  assert.ok(res.text.includes(`<title>${shown("gu", "common.signIn")}`), "the page's title");
  for (const key of ["js.signin.welcome", "common.yourName", "common.pin.label", "signin.trust", "signin.help", "js.signin.haveCode"]) {
    assert.ok(res.text.includes(shown("gu", key)), `${key} in Gujarati`);
  }
  assert.match(res.text, /data-testid="language-switch-card"/);
  assert.match(res.text, /<input type="radio" id="lang-card-gu" name="lang" value="gu" checked>/);
  assert.match(res.text, /name="next" value="\/singer\/login"/);
  assert.ok(res.text.includes(shown("gu", "common.gender.male")), "the singers' list says male and female in Gujarati");
});

test("i18n L1: sign-in errors come in the device's language; English keeps its words", async () => {
  const agent = request.agent(app);
  const page = await agent.get("/singer/login").set("Cookie", "bp_lang=hi");
  const token = csrfOf(page.text);

  const noName = await agent.post("/api/singer/login").set("Cookie", "bp_lang=hi").set("X-CSRF-Token", token).send({ pin: "1234" });
  assert.equal(noName.body.error, phrases.hi["signin.err.noName"]);

  const noPin = await agent.post("/api/singer/login").set("Cookie", "bp_lang=hi").set("X-CSRF-Token", token).send({ singer_id: 2, pin: "1234" });
  assert.equal(noPin.body.error, phrases.hi["signin.err.noPin"]);

  const english = await agent.post("/api/singer/login").set("Cookie", "bp_lang=en").set("X-CSRF-Token", token).send({ pin: "1234" });
  assert.equal(english.body.error, "Please select your name from the list.");
  assert.equal(phrases.en["signin.err.attemptsLeft.one"], "({count} attempt left before a pause.)");
  assert.equal(i18n.t("hi", "signin.err.attemptsLeft", { count: 1 }), phrases.hi["signin.err.attemptsLeft.one"].replace("{count}", "1"));
  assert.equal(i18n.t("en", "signin.err.paused", { count: 5 }), phrases.en["signin.err.paused.other"].replace("{count}", "5"));
});

test("i18n L1: a missing page in Gujarati (the error page's words, its buttons)", async () => {
  const res = await request(app).get("/no-such-page-anywhere").set("Cookie", "bp_lang=gu").set("Accept", "text/html");
  assert.equal(res.status, 404);
  assert.match(res.text, /<html lang="gu"/);
  assert.ok(res.text.includes(shown("gu", "error.404.title")), "the title");
  assert.ok(res.text.includes(shown("gu", "error.404.message")), "the message");
});

test("i18n L1: My Hub's settings have the language row, on the singer's own language", async () => {
  const Singer = require("../models/Singer");
  await Singer.update({ preferred_language: "gu" }, { where: { id: 1 } });
  try {
    const agent = request.agent(app);
    const login = await agent.get("/singer/login");
    const signedIn = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
    assert.equal(signedIn.status, 200);
    const hub = await agent.get("/my-hub");
    assert.equal(hub.status, 200);
    assert.match(hub.text, /data-testid="hub-language"/);
    assert.match(hub.text, /<span class="sd-row__title" id="hubLanguageLabel">ભાષા<\/span>/);
    const row = /<form class="sd-lang sd-lang--row"[\s\S]*?<\/form>/.exec(hub.text);
    assert.ok(row, "the switch in the row");
    assert.match(row[0], /aria-labelledby="hubLanguageLabel"/, "named by the row's title");
    assert.doesNotMatch(row[0], /sd-lang__label/, "no second label");
    assert.match(row[0], /value="gu" checked/);
    assert.doesNotMatch(hub.text, /data-testid="language-switch-sheet"/, "a signed-in singer has it in My Hub, not in the bell");
  } finally {
    await Singer.update({ preferred_language: null }, { where: { id: 1 } });
  }
});

test("i18n L1: the static pages carry every language, and the chosen one shows before the first paint", () => {
  for (const file of ["offline.html", "launch.html"]) {
    const html = fs.readFileSync(path.join(ROOT, "public", file), "utf8");
    assert.match(html, /<html lang="en"[^>]* data-lang-from-cookie>/, `${file} reads the device's choice`);
    for (const lang of ["hi", "gu"]) assert.match(html, new RegExp(`<span data-l="${lang}" lang="${lang}">`), `${file} in ${lang}`);
  }
  const base = fs.readFileSync(path.join(ROOT, "public", "css", "sandhya", "base.css"), "utf8");
  assert.ok(base.includes('html:not([lang="hi"]) [data-l="hi"]'), "the other languages are hidden");

  const attrs = { "data-lang-from-cookie": "" };
  const store = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const win = {
    location: { search: "" },
    localStorage: store,
    sessionStorage: store,
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: {
      cookie: "other=1; bp_lang=gu",
      documentElement: {
        hasAttribute: (k) => k in attrs,
        setAttribute: (k, v) => {
          attrs[k] = v;
        },
        classList: { add: () => {}, remove: () => {} }
      },
      querySelector: () => null,
      addEventListener: () => {}
    }
  };
  theme.boot(win);
  assert.equal(attrs.lang, "gu");
});

test("i18n L1: every sheet and script the switch needs is kept for use offline", () => {
  const sw = fs.readFileSync(path.join(ROOT, "public", "sw.js"), "utf8");
  for (const file of ["/js/ui/i18n.js", "/js/ui/language.js"]) assert.match(sw, new RegExp(`"${file.replace(/[/.]/g, "\\$&")}\\?v=\\d+"`), file);
  assert.match(sw, /data-l|हिन्दी|ऑफ़लाइन/, "the service worker's own offline page speaks Hindi too");
});
