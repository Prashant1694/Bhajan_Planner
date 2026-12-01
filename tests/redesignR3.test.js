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
