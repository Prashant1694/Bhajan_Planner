// A bhajan's words in Hindi and Gujarati script (multilingual module L9): the catalogue's Devanagari ships in
// data/bhajan-words-deva.json and reaches every database at start-up; Gujarati script is made from it letter by
// letter; a bhajan's page shows them to Hindi and Gujarati readers first, the Roman letters a tap away, and says
// when they are not checked yet; they are shown only while they belong to the Roman words (or an admin ticked them
// as checked); admins correct and check them in the Songbook's editor, and the file then leaves them alone; the
// Songbook finds a bhajan by its title in either script.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");

process.env.BP_TEST_SHELL = "1";
const { setupTestDb } = require("./setup");
const words = require("../services/devanagariWords");
const { devanagariToGujarati, hasDevanagari, wordsFor } = require("../public/js/ui/scriptConvert");
const { searchKey } = require("../public/js/ui/i18n");
const { layoutLyrics } = require("../services/lyricsLayout");

const ROOT = path.join(__dirname, "..");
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

const MasterBhajan = () => require("../models/MasterBhajan");
const fresh = () => require("../services/catalogCache").invalidateMasterCache();
const page = (id, lang) => {
  const req = request(app).get(`/bhajan/${id}`).set("X-App-Shell", "1");
  return lang ? req.set("Cookie", `bp_lang=${lang}`) : req;
};

// Forgets which version of the data file the database has, so the next sync reads it again.
async function forgetFileVersion() {
  const sequelize = require("../config/database");
  await sequelize.query("DELETE FROM _app_meta WHERE key = 'bhajan_words_deva_sha256'");
}

test("L9: the data file has Devanagari for the catalogue's bhajans with words, line for line", () => {
  const data = JSON.parse(fs.readFileSync(words.FILE, "utf8"));
  const seed = require("../master_bhajans.json");
  const byId = new Map(seed.map((r) => [String(r.id), r]));
  const withWords = seed.filter((r) => r.lyrics && String(r.lyrics).trim());
  const ids = Object.keys(data);
  assert.ok(ids.length >= withWords.length * 0.95, `${ids.length} of ${withWords.length} bhajans with words`);
  let current = 0;
  for (const id of ids) {
    const entry = data[id];
    const row = byId.get(id);
    assert.ok(row && row.lyrics, `${id} is a catalogue bhajan with words`);
    assert.ok(hasDevanagari(entry.title) && !/[A-Za-z]/.test(entry.title), `${id}: its title is in Devanagari`);
    assert.match(entry.from, /^[0-9a-f]{16}$/);
    // A bhajan whose Roman words changed since keeps its entry, which is then not used (devanagariIsCurrent).
    if (entry.from !== words.romanKey(row.lyrics)) continue;
    current += 1;
    const roman = words.normalizeWords(row.lyrics).split("\n");
    const deva = entry.words.split("\n");
    assert.equal(deva.length, roman.length, `${id}: as many lines as the Roman words`);
    deva.forEach((line, i) => {
      assert.equal(Boolean(line.trim()), Boolean(roman[i].trim()), `${id} line ${i + 1}: blank where the Roman is`);
      const note = /^\([^()]*\)$/.test(roman[i].trim()) && !/^\(\s*\d{1,2}\s*\)$/.test(roman[i].trim());
      if (line.trim() && !note) assert.ok(!/[A-Za-z]/.test(line), `${id} line ${i + 1} has no Roman letters: ${line}`);
    });
    assert.equal(entry.words, entry.words.normalize("NFC"), `${id}: NFC`);
  }
  assert.ok(current >= ids.length * 0.95, `${current} of ${ids.length} entries belong to today's Roman words`);
});

test("L9: Gujarati script is made from the Devanagari letter by letter", () => {
  assert.equal(devanagariToGujarati("ॐ श्री साई राम"), "ૐ શ્રી સાઈ રામ");
  assert.equal(devanagariToGujarati("गोविंद गोपाल ।"), "ગોવિંદ ગોપાલ ।", "the danda stays");
  assert.equal(devanagariToGujarati("ज़"), "જ઼", "a nukta letter: its base letter with the Gujarati nukta");
  assert.equal(devanagariToGujarati("ज़".normalize("NFC")), "જ઼");
  assert.equal(devanagariToGujarati("ऎ ऒ"), "એ ઓ", "short e and o: the nearest letters");
  assert.equal(devanagariToGujarati("Sai (3) [ राम ... ]"), "Sai (3) [ રામ ... ]", "the rest as it is");
  assert.equal(wordsFor("hi", "राम"), "राम");
  assert.equal(wordsFor("gu", "राम"), "રામ");
  assert.equal(wordsFor("en", "राम"), null);
  assert.equal(wordsFor("hi", ""), null);
  // the same title in either script and either spelling is found by the same search key
  assert.equal(searchKey("गोविन्द"), searchKey("गोविंद"));
  assert.equal(searchKey("ગોવિંદ"), searchKey("गोविंद"));
  assert.equal(searchKey("Govinda"), "govinda");
});

test("L9: the opening words once, in Devanagari too", () => {
  const laid = layoutLyrics("ओम् नमः शिवाय\n\nओम् नमः शिवाय हर हर\nशंभो शंकर (2)\n\nगौरी शंकर [ ओम् ... ]");
  assert.equal(laid.stanzas.length, 2);
  assert.equal(laid.stanzas[0][0].parts[0].text.trim(), "ओम् नमः शिवाय हर हर");
  assert.deepEqual(laid.stanzas[0][1].parts[1], { times: 2 });
  assert.equal(laid.stanzas[1][0].again, "ओम्");
});

test("L9: the Devanagari is shown while it belongs to the Roman words, or when it was checked", () => {
  const b = { lyrics: "Sai Ram\nSai Ram", title_deva: "साई राम", lyrics_deva: "साई राम\nसाई राम" };
  b.lyrics_deva_from = words.romanKey(b.lyrics);
  assert.deepEqual(words.scriptFor(b, "hi"), { title: "साई राम", words: "साई राम\nसाई राम", checked: false, lang: "hi" });
  assert.deepEqual(words.scriptFor(b, "gu"), { title: "સાઈ રામ", words: "સાઈ રામ\nસાઈ રામ", checked: false, lang: "gu" });
  assert.equal(words.scriptFor(b, "en"), null);
  // spaces at line ends and line endings do not count as a change
  assert.ok(words.devanagariIsCurrent({ ...b, lyrics: "Sai Ram  \r\nSai Ram\r\n" }));
  // other Roman words: not shown, unless checked
  const changed = { ...b, lyrics: "Sai Ram\nSai Krishna" };
  assert.equal(words.scriptFor(changed, "hi"), null);
  assert.equal(words.scriptFor({ ...changed, lyrics_deva_checked_at: new Date() }, "hi").checked, true);
  assert.equal(words.scriptFor({ ...b, lyrics_deva: "" }, "hi"), null);
});

test("L9: what the editor changes: nothing unless the Devanagari or its tick changed", () => {
  const stored = { lyrics: "Sai Ram", title_deva: "साई", lyrics_deva: "साई राम", lyrics_deva_from: words.romanKey("Sai Ram") };
  const now = new Date("2026-12-06T10:00:00Z");
  const opts = { lyrics: "Sai Ram", by: "Admin One", now };
  assert.deepEqual(words.editorUpdate(stored, { lyrics_deva: undefined, title_deva: undefined }, opts), {}, "not sent");
  assert.deepEqual(words.editorUpdate(stored, { title_deva: "साई ", lyrics_deva: "साई राम\n", checked: false }, opts), {}, "the same");
  assert.deepEqual(words.editorUpdate(stored, { title_deva: "साई", lyrics_deva: "साई राम", checked: "on" }, opts), {
    title_deva: "साई",
    lyrics_deva: "साई राम",
    lyrics_deva_from: words.romanKey("Sai Ram"),
    lyrics_deva_checked_at: now,
    lyrics_deva_by: "Admin One"
  });
  // corrected with new Roman words, not ticked: belongs to the new words, not checked
  const corrected = words.editorUpdate(stored, { title_deva: "साई", lyrics_deva: "साई कृष्ण", checked: false }, { ...opts, lyrics: "Sai Krishna" });
  assert.equal(corrected.lyrics_deva, "साई कृष्ण");
  assert.equal(corrected.lyrics_deva_from, words.romanKey("Sai Krishna"));
  assert.equal(corrected.lyrics_deva_checked_at, null);
  // emptied: none, and nothing to tick
  const emptied = words.editorUpdate(stored, { title_deva: "", lyrics_deva: "  ", checked: true }, opts);
  assert.deepEqual(emptied, { title_deva: null, lyrics_deva: null, lyrics_deva_from: null, lyrics_deva_checked_at: null, lyrics_deva_by: "Admin One" });
  // a new bhajan
  assert.deepEqual(words.editorUpdate({}, { title_deva: "", lyrics_deva: "", checked: false }, opts), {});
});

test("L9: the start-up sync brings the file's Devanagari, once per version, and leaves what admins saved or changed", async () => {
  const M = MasterBhajan();
  const data = JSON.parse(fs.readFileSync(words.FILE, "utf8"));
  const two = await M.findByPk(2, { raw: true });
  assert.equal(two.lyrics_deva, data["2"].words, "setup's sync gave bhajan 2 its Devanagari");
  assert.equal(two.title_deva, data["2"].title);
  assert.equal(two.lyrics_deva_from, words.romanKey(two.lyrics));
  assert.equal(await words.syncDevanagariWords(), null, "the same file again: nothing to do");

  // 6: corrected by an admin; 8: its Roman words changed; 9: its Devanagari lost
  await M.update({ lyrics_deva: "सुधारा हुआ", lyrics_deva_by: "Admin One" }, { where: { id: 6 } });
  const eight = await M.findByPk(8, { raw: true });
  await M.update({ lyrics: eight.lyrics + "\nOne more line", lyrics_deva: "पुराना" }, { where: { id: 8 } });
  await M.update({ lyrics_deva: null, title_deva: null, lyrics_deva_from: null }, { where: { id: 9 } });
  await forgetFileVersion();
  const result = await words.syncDevanagariWords();
  assert.ok(result && result.applied >= 1 && result.skipped >= 2, JSON.stringify(result));
  assert.equal((await M.findByPk(6, { raw: true })).lyrics_deva, "सुधारा हुआ");
  assert.equal((await M.findByPk(8, { raw: true })).lyrics_deva, "पुराना");
  assert.equal((await M.findByPk(9, { raw: true })).lyrics_deva, data["9"].words);
  await M.update({ lyrics: eight.lyrics, lyrics_deva: eight.lyrics_deva }, { where: { id: 8 } });
  fresh();
});

test("L9: a bhajan's page in Hindi and Gujarati shows its words in that script first, the Roman letters a tap away", async () => {
  const data = JSON.parse(fs.readFileSync(words.FILE, "utf8"));
  const deva = data["2"];
  const firstLine = deva.words.split("\n").find((l) => l.trim());

  const hi = await page(2, "hi");
  assert.equal(hi.status, 200);
  assert.match(hi.text, /data-testid="bhajan-script-title"[^>]*>/);
  assert.ok(hi.text.includes(`lang="hi" data-testid="bhajan-script-title">${deva.title}</p>`), "the title in Devanagari");
  assert.match(hi.text, /<div data-letters="script" lang="hi" data-testid="bhajan-script-words">/);
  assert.match(hi.text, /<div data-letters="roman" lang="en" hidden>/);
  assert.match(hi.text, /data-action="bhajan-letters" aria-pressed="false" data-testid="bhajan-letters">रोमन अक्षरों में</);
  assert.ok(hi.text.includes("कंप्यूटर ने देवनागरी में लिखे हैं"), "says they are not checked yet");
  assert.ok(hi.text.includes(firstLine.split(" ")[0]), "the words in Devanagari");
  assert.ok(hi.text.includes("Anjana Nanda Veeram"), "and the Roman words, hidden");
  // Copy takes the words in the letters shown (bhajan-page.js copyWords)
  assert.ok(hi.text.includes(`<template id="rawBhajanScript" data-title="${deva.title}"`), "the script's words for Copy");
  // one id each: the script's mala keeps the page's id
  assert.equal((hi.text.match(/id="lyricsContainer"/g) || []).length, 1);
  assert.equal((hi.text.match(/id="lyricsContainerRoman"/g) || []).length, 1);

  const gu = await page(2, "gu");
  assert.ok(gu.text.includes(`lang="gu" data-testid="bhajan-script-title">${devanagariToGujarati(deva.title)}</p>`), "the title in Gujarati");
  assert.match(gu.text, /<div data-letters="script" lang="gu"/);
  assert.match(gu.text, /રોમન અક્ષરોમાં/);
  const guWords = gu.text.slice(gu.text.indexOf('data-letters="script"'), gu.text.indexOf('data-letters="roman"'));
  assert.ok(/[\u0A80-\u0AFF]/.test(guWords), "Gujarati letters");
  assert.ok(!/[\u0900-\u0963\u0966-\u097F]/.test(guWords), "no Devanagari letters (the danda is both scripts')");

  const en = await page(2);
  assert.ok(!en.text.includes('data-testid="bhajan-letters"'), "English: no switch");
  assert.ok(!en.text.includes('id="rawBhajanScript"'));
  assert.ok(!en.text.includes('data-letters="script"'));
  assert.ok(!en.text.includes(deva.title));
});

test("L9: a bhajan whose Roman words changed shows them alone until its Devanagari is checked", async () => {
  const M = MasterBhajan();
  const b = await M.create({
    title: "L9 Practice Bhajan",
    deity: "Sai",
    is_active: true,
    lyrics: "Sai Ram Sai Ram\nSai Shyam",
    title_deva: "एल9 अभ्यास भजन",
    lyrics_deva: "साई राम साई राम\nसाई श्याम",
    lyrics_deva_from: words.romanKey("Sai Ram Sai Ram\nSai Shyam")
  });
  fresh();
  assert.match((await page(b.id, "hi")).text, /data-testid="bhajan-letters"/);
  await M.update({ lyrics: "Sai Ram Sai Ram\nSai Krishna" }, { where: { id: b.id } });
  fresh();
  const stale = (await page(b.id, "hi")).text;
  assert.ok(!stale.includes('data-testid="bhajan-letters"'), "no switch");
  assert.ok(!stale.includes("साई श्याम"), "not the old Devanagari");
  assert.ok(stale.includes("Sai Krishna"));
  await M.update({ lyrics_deva_checked_at: new Date() }, { where: { id: b.id } });
  fresh();
  const checked = (await page(b.id, "hi")).text;
  assert.ok(checked.includes("साई श्याम"), "checked: shown");
  assert.ok(!checked.includes("कंप्यूटर ने देवनागरी में लिखे हैं"), "checked: no note");
});

test("L9: admins correct and check the Devanagari in the Songbook's editor; the file then leaves it alone", async () => {
  const { agent, csrf } = await admin("10.83.1.1");
  const M = MasterBhajan();
  const songbook = await agent.get("/master-bank").set("X-App-Shell", "1");
  for (const id of ["bank-edit-title-deva", "bank-edit-lyrics-deva", "bank-edit-deva-checked", "bank-edit-deva-state"]) {
    assert.match(songbook.text, new RegExp(`data-testid="${id}"`), id);
  }

  // what the editor loads
  const loaded = await request(app).get("/api/bhajan/2/lyrics");
  const data = JSON.parse(fs.readFileSync(words.FILE, "utf8"));
  assert.deepEqual(loaded.body.deva, { title_deva: data["2"].title, lyrics_deva: data["2"].words, checked: false, current: true });

  // a save that does not touch the Devanagari leaves it as it is
  const before = await M.findByPk(2, { raw: true });
  const plain = await agent
    .post("/api/admin/update-master-bhajan/2")
    .set("X-CSRF-Token", csrf)
    .send({ title: before.title, tempo: "Fast", title_deva: before.title_deva, lyrics_deva: before.lyrics_deva, lyrics_deva_checked: false });
  assert.equal(plain.status, 200, plain.text);
  const kept = await M.findByPk(2, { raw: true });
  assert.equal(kept.lyrics_deva_by, null);
  assert.equal(kept.lyrics_deva_from, before.lyrics_deva_from);

  // corrected and ticked
  const corrected = before.lyrics_deva.replace(/^[^\n]*/, (line) => line + " ॥");
  const saved = await agent
    .post("/api/admin/update-master-bhajan/2")
    .set("X-CSRF-Token", csrf)
    .send({ title: before.title, title_deva: before.title_deva, lyrics_deva: corrected, lyrics_deva_checked: true });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.deva.checked, true);
  assert.equal(saved.body.deva.current, true);
  assert.equal(saved.body.deva.ts, searchKey(before.title_deva), "the Songbook's search key for its title");
  const row = await M.findByPk(2, { raw: true });
  assert.equal(row.lyrics_deva, corrected);
  assert.ok(row.lyrics_deva_checked_at, "ticked");
  assert.ok(row.lyrics_deva_by, "who saved it");
  fresh();
  const hi = (await page(2, "hi")).text;
  assert.ok(hi.includes(" ॥"), "the corrected words on the page");
  assert.ok(!hi.includes("कंप्यूटर ने देवनागरी में लिखे हैं"), "checked: no note");

  // the file comes again: the corrected words stay
  await forgetFileVersion();
  await words.syncDevanagariWords();
  assert.equal((await M.findByPk(2, { raw: true })).lyrics_deva, corrected);

  // too long is refused
  const long = await agent
    .post("/api/admin/update-master-bhajan/2")
    .set("X-CSRF-Token", csrf)
    .send({ title: before.title, title_deva: "क".repeat(201), lyrics_deva: corrected, lyrics_deva_checked: true });
  assert.equal(long.status, 400);
});

test("L9: the Songbook's catalogue carries a bhajan's Devanagari title as its search key", async () => {
  fresh();
  const catalog = (await request(app).get("/api/master-bhajans/catalog.json")).body;
  const data = JSON.parse(fs.readFileSync(words.FILE, "utf8"));
  const eleven = catalog.bhajans.find((b) => String(b.id) in data && b.id > 10 && b.ts);
  assert.ok(eleven, "a bhajan with a search key");
  assert.equal(eleven.ts, searchKey(data[String(eleven.id)].title));
  const withKey = catalog.bhajans.filter((b) => b.ts).length;
  assert.ok(withKey >= Object.keys(data).length * 0.9, `${withKey} bhajans searchable in Devanagari`);
  // the browser's Songbook compares it (songbook.js)
  const songbook = fs.readFileSync(path.join(ROOT, "public", "js", "songbook.js"), "utf8");
  assert.match(songbook, /words\(b\.ts\)/);
});
