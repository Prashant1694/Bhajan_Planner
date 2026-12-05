// Bulletins in three languages (multilingual module L7): an admin writes a bulletin's title and words in English
// and, if they like, in Hindi and Gujarati; each reader reads the language they chose on the bulletins page, a
// bulletin's page and Home, field by field, the English where nothing was written (and a bulletin's page says it is
// in English only); the words are escaped in every language; an edit keeps, changes or clears the translations; the
// admin list says which languages a bulletin has; an older database gets the new column at start-up.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

process.env.BP_TEST_SHELL = "1";
const { setupTestDb } = require("./setup");
const i18n = require("../services/i18n");
const bulletinText = require("../services/bulletinText");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function csrfOf(html) {
  const meta = String(html).match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = String(html).match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

async function admin(ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username: "regular_admin", password: "AdminPass#12345", _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: csrfOf(dash.text) };
}

const reader = (lang) => (url) => request(app).get(url).set("Cookie", `bp_lang=${lang}`);
const mainOf = (html) => {
  const at = html.indexOf("<main");
  return at < 0 ? html : html.slice(at);
};

const FORM = {
  title: "L7 Practice on Saturday",
  content: "Practice at 6 pm in the hall.\nBring water.",
  title_hi: "L7 शनिवार को अभ्यास",
  content_hi: "शाम 6 बजे हॉल में अभ्यास।\nपानी साथ लाएँ।",
  title_gu: "L7 શનિવારે અભ્યાસ",
  content_gu: "",
  category: "event",
  status: "published",
  is_pinned: "on"
};

test("L7: a bulletin written in three languages is read in each reader's own, the English where none was written", async () => {
  const { agent, csrf } = await admin("10.82.1.1");
  const form = await agent.get("/admin/bulletins/new");
  assert.equal(form.status, 200);
  for (const lang of ["hi", "gu"]) {
    assert.match(form.text, new RegExp(`data-testid="bulletin-form-${lang}"`));
    assert.match(form.text, new RegExp(`name="title_${lang}" lang="${lang}"`));
    assert.match(form.text, new RegExp(`name="content_${lang}" lang="${lang}"`));
  }

  const created = await agent.post("/admin/bulletins").type("form").send({ ...FORM, _csrf: csrf });
  assert.equal(created.status, 302, created.text);
  const Bulletin = require("../models/Bulletin");
  const bulletin = await Bulletin.findOne({ where: { title: FORM.title } });
  assert.ok(bulletin);
  assert.deepEqual(bulletinText.translationsOf(bulletin), {
    hi: { title: FORM.title_hi, content: FORM.content_hi },
    gu: { title: FORM.title_gu }
  });
  assert.deepEqual(bulletinText.languagesOf(bulletin), ["en", "hi", "gu"]);

  // The bulletins page.
  const hiList = mainOf((await reader("hi")("/bulletins")).text);
  assert.ok(hiList.includes(FORM.title_hi), "the Hindi title");
  assert.ok(hiList.includes("शाम 6 बजे हॉल में अभ्यास। पानी साथ लाएँ।"), "the Hindi words' start");
  assert.ok(!hiList.includes(FORM.title), "not the English title");
  const guList = mainOf((await reader("gu")("/bulletins")).text);
  assert.ok(guList.includes(`<span class="sd-news__title">${FORM.title_gu}</span>`), "the Gujarati title, in the page's language");
  assert.match(guList, /<span class="sd-news__text" lang="en">Practice at 6 pm in the hall\. Bring water\.<\/span>/, "the English words, marked English");
  const enList = mainOf((await reader("en")("/bulletins")).text);
  assert.ok(enList.includes(`<span class="sd-news__title">${FORM.title}</span>`));
  assert.ok(!enList.includes(FORM.title_hi));

  // A bulletin's page.
  const hi = await reader("hi")(`/bulletins/${bulletin.id}`);
  assert.equal(hi.status, 200);
  assert.match(hi.text, new RegExp(`<title>${FORM.title_hi}`), "the tab's title in Hindi");
  assert.ok(hi.text.includes(`<h1 class="sd-title-2 sd-news__headline">${FORM.title_hi}</h1>`));
  assert.ok(hi.text.includes("शाम 6 बजे हॉल में अभ्यास।<br>पानी साथ लाएँ।"), "the Hindi words with their line break");
  assert.ok(!hi.text.includes('data-testid="bulletin-in-english"'), "no English-only note");
  const gu = await reader("gu")(`/bulletins/${bulletin.id}`);
  assert.ok(gu.text.includes(`<h1 class="sd-title-2 sd-news__headline">${FORM.title_gu}</h1>`));
  assert.ok(gu.text.includes(`<p class="sd-caption" data-testid="bulletin-in-english">${i18n.t("gu", "news.inEnglish")}</p>`), "says the words are in English");
  assert.match(gu.text, /<div class="sd-card sd-card--pad sd-news__body" lang="en">Practice at 6 pm in the hall\.<br>Bring water\.<\/div>/);
  const en = await reader("en")(`/bulletins/${bulletin.id}`);
  assert.ok(en.text.includes(`<h1 class="sd-title-2 sd-news__headline">${FORM.title}</h1>`));
  assert.ok(!en.text.includes('data-testid="bulletin-in-english"'));
  assert.ok(!en.text.includes(FORM.title_hi));

  // Home's news (the bulletin is pinned, so it is among the three shown).
  const home = mainOf((await reader("hi")("/")).text);
  assert.ok(home.includes(`<span class="sd-home__news-title">${FORM.title_hi}</span>`), "Home's news in Hindi");
  const homeGu = mainOf((await reader("gu")("/")).text);
  assert.ok(homeGu.includes(`<span class="sd-home__news-title">${FORM.title_gu}</span>`));
  assert.match(homeGu, /<span class="sd-home__news-text" lang="en">Practice at 6 pm/);

  // The admin list says which languages it has; the editor shows them again.
  const list = await agent.get("/admin/bulletins");
  assert.match(list.text, /data-testid="bulletin-languages">Also in Hindi and Gujarati<\/span>/);
  const edit = await agent.get(`/admin/bulletins/${bulletin.id}/edit`);
  assert.ok(edit.text.includes(`value="${FORM.title_hi}"`));
  assert.ok(edit.text.includes(`>${FORM.content_hi}</textarea>`));
  assert.ok(edit.text.includes(`value="${FORM.title_gu}"`));
  await bulletin.destroy();
});

test("L7: an edit changes or clears the translations, an older form keeps them, and every language is escaped", async () => {
  const { agent, csrf } = await admin("10.82.1.2");
  const Bulletin = require("../models/Bulletin");
  await agent.post("/admin/bulletins").type("form").send({ ...FORM, title: "L7 Edits", _csrf: csrf });
  const bulletin = await Bulletin.findOne({ where: { title: "L7 Edits" } });
  const save = (fields) => agent.post(`/admin/bulletins/${bulletin.id}`).type("form").send({ title: "L7 Edits", content: FORM.content, status: "published", category: "event", _csrf: csrf, ...fields });

  // A form without the language fields (a page opened before the update) keeps them.
  assert.equal((await save({})).status, 302);
  await bulletin.reload();
  assert.equal(bulletinText.translationsOf(bulletin).hi.title, FORM.title_hi);

  // Words that look like markup are shown as words, in Hindi as in English.
  await save({ title_hi: "<b>शीर्षक</b>", content_hi: "<script>alert(1)</script> & आगे", title_gu: "", content_gu: "" });
  const page = await reader("hi")(`/bulletins/${bulletin.id}`);
  assert.ok(!page.text.includes("<script>alert(1)</script>"));
  assert.ok(page.text.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; आगे"));
  assert.ok(page.text.includes("&lt;b&gt;शीर्षक&lt;/b&gt;"));
  await bulletin.reload();
  assert.equal(bulletinText.translationsOf(bulletin).gu, undefined, "Gujarati cleared");

  // Every field emptied: English only again.
  await save({ title_hi: "  ", content_hi: "", title_gu: "", content_gu: "" });
  await bulletin.reload();
  assert.equal(bulletin.translations, null);
  const list = await agent.get("/admin/bulletins");
  const row = list.text.slice(list.text.indexOf(`/admin/bulletins/${bulletin.id}/edit`));
  assert.ok(!row.slice(0, 600).includes("bulletin-languages"), "no other language listed");
  const hi = await reader("hi")(`/bulletins/${bulletin.id}`);
  assert.match(hi.text, /<h1 class="sd-title-2 sd-news__headline" lang="en">L7 Edits<\/h1>/);
  assert.ok(hi.text.includes('data-testid="bulletin-in-english"'));
  await bulletin.destroy();
});

test("L7: translations that cannot be read are ignored; an older database gets the column at start-up", async () => {
  assert.deepEqual(bulletinText.translationsOf({ translations: "{not json" }), {});
  assert.deepEqual(bulletinText.translationsOf({ translations: JSON.stringify({ fr: { title: "x" }, hi: "x", gu: { title: " " } }) }), {});
  assert.deepEqual(bulletinText.inLanguage({ title: "T", content: "C", translations: null }, "hi"), { title: "T", content: "C", titleLang: "en", contentLang: "en" });
  assert.equal(bulletinText.fromForm({ title: "x" }), undefined, "no language field: keep");
  assert.equal(bulletinText.fromForm({ title_hi: "", content_gu: " " }), null, "all empty: none");
  assert.equal(JSON.parse(bulletinText.fromForm({ title_gu: "ક".repeat(300) })).gu.title.length, 200, "cut to the title's length");

  const sequelize = require("../config/database");
  await sequelize.query("ALTER TABLE bulletins DROP COLUMN translations");
  const { initializeDatabase } = require("../services/databaseInitializer");
  await initializeDatabase();
  const [cols] = await sequelize.query("PRAGMA table_info(bulletins)");
  assert.ok(cols.some((c) => c.name === "translations"), "the column is back");
});
