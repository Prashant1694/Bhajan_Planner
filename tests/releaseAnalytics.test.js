// Release plan S6: the analytics page rebuilt from what was really sung, and the same figures and charts as a PDF.
// The figures (services/analyticsService.js) are pure and checked on made-up rows; the charts' geometry
// (public/js/analytics-charts.js) against the app's chart rules; the page and its PDF through the app.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const { computeAnalytics, resolveRange, MARKING_BUCKETS } = require("../services/analyticsService");
const Charts = require("../public/js/analytics-charts");

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}
async function superAdmin() {
  const agent = request.agent(app).set("X-Forwarded-For", "10.66.0.1");
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username: process.env.SUPER_ADMIN_USER, password: process.env.SUPER_ADMIN_PASS, _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  return agent;
}

const TODAY = "2026-12-06";
const row = (o) => ({ singer_name: "Asha Rao", partner_name: null, gender: "Female", title: "Jaya Ganesha", deity: "Ganesha", speed: "Medium", raga: "", master_id: null, created_at: null, ...o });

test("S6: a period is the days asked for, never past today, with the period of the same length before it", () => {
  const twelve = resolveRange({}, TODAY);
  assert.deepEqual([twelve.key, twelve.from, twelve.to], ["12m", "2025-12-07", "2026-12-06"]);
  assert.deepEqual(twelve.prev, { from: "2024-12-07", to: "2025-12-06" }, "the twelve months before");
  assert.equal(resolveRange({ range: "3m" }, TODAY).from, "2026-09-07");
  assert.equal(resolveRange({ range: "year" }, TODAY).from, "2026-01-01");
  const all = resolveRange({ range: "all" }, TODAY, "2024-06-06");
  assert.deepEqual([all.from, all.prev], ["2024-06-06", null], "all time starts at the first session; nothing before it");
  const chosen = resolveRange({ from: "2026-11-01", to: "2027-03-01" }, TODAY);
  assert.deepEqual([chosen.key, chosen.from, chosen.to], ["custom", "2026-11-01", TODAY], "a chosen end after today stops at today");
  assert.deepEqual(chosen.prev, { from: "2026-09-26", to: "2026-10-31" }, "the 36 days before");
  assert.equal(resolveRange({ from: "2026-11-09", to: "2026-11-01" }, TODAY).key, "12m", "dates the wrong way round: the default");
  assert.equal(resolveRange({ from: "nonsense", to: "2026-11-01" }, TODAY).key, "12m");
  assert.equal(resolveRange({ range: "<script>" }, TODAY).key, "12m");
});

test("S6: only sessions held count; a bhajan or a singer is one however it was typed; a partner takes part too", () => {
  const masters = [{ id: 7, title: "Jaya Ganesha", deity: "Ganesha", raga: "Hamsadhwani", tempo: "Fast" }];
  const roster = [{ id: 1, name: "Asha Rao" }, { id: 2, name: "Mohan Das" }];
  const rows = [
    row({ session_date: "2026-11-05", master_id: 7 }),
    row({ session_date: "2026-11-12", title: "JAYA  GANESHA", singer_name: "asha  rao" }),
    row({ session_date: "2026-11-12", title: "Hari Om", deity: "Hanuman, Rama", singer_name: "Mohan Das", partner_name: "Asha Rao", gender: "Male", speed: "" }),
    row({ session_date: "2026-12-10", title: "Future One", singer_name: "Someone Later" })
  ];
  const range = resolveRange({}, TODAY);
  const a = computeAnalytics({ rows, masters, roster, range, today: TODAY });
  assert.equal(a.kpis.sessions, 2, "the session still to come is not counted");
  assert.equal(a.kpis.sung, 3);
  assert.equal(a.kpis.different, 2, "the Songbook's bhajan typed two ways is one bhajan");
  assert.equal(a.kpis.singers, 2, "the name typed in small letters is the same singer; the partner is not counted twice");
  assert.equal(a.mostSung[0].title, "Jaya Ganesha");
  assert.equal(a.mostSung[0].count, 2);
  assert.equal(a.mostSung[0].masterId, 7, "linked to the Songbook");
  const deities = Object.fromEntries(a.deities.map((d) => [d.name, d.count]));
  assert.deepEqual([deities.Hanuman, deities.Rama, deities.Ganesha], [1, 1, 2], "a bhajan for two deities counts for each");
  // Tempo: the singer's, else the Songbook's; "Not given" when neither says.
  const tempo = Object.fromEntries(a.tempo.map((t) => [t.key, t.count]));
  assert.deepEqual([tempo.medium, tempo.unspecified], [2, 1]);
  assert.equal(a.tempo.reduce((s, t) => s + t.pct, 0), 100);
  assert.deepEqual(a.raags, [{ name: "Hamsadhwani", count: 2 }], "the Songbook's raag when the entry gave none");
  assert.equal(a.raagNotGiven, 1);
  const asha = a.singers.find((s) => s.name === "Asha Rao");
  assert.deepEqual([asha.lead, asha.partner, asha.sessions], [2, 1, 2], "two bhajans as lead and one as partner, on two evenings");
  assert.deepEqual([a.voices.female, a.voices.male, a.voices.femalePct + a.voices.malePct], [2, 1, 100]);
});

test("S6: first time, not sung for a year, resting singers, and the change on the period before", () => {
  const roster = [{ id: 1, name: "Asha Rao" }, { id: 2, name: "Resting Ravi" }, { id: 3, name: "New Nisha" }];
  const rows = [
    row({ session_date: "2024-03-07", title: "Old Favourite" }),
    row({ session_date: "2024-03-14", title: "Old Favourite" }),
    row({ session_date: "2025-06-05", title: "Jaya Ganesha" }),
    row({ session_date: "2026-08-06", title: "Jaya Ganesha", singer_name: "Resting Ravi" }),
    row({ session_date: "2026-11-26", title: "Jaya Ganesha" }),
    row({ session_date: "2026-12-03", title: "Brand New" })
  ];
  const a = computeAnalytics({ rows, roster, range: resolveRange({}, TODAY), today: TODAY });
  assert.equal(a.kpis.firstTime, 1, "Brand New only: Jaya Ganesha was sung before the period");
  assert.deepEqual(a.notForAYear.map((b) => [b.title, b.times, b.lastSung]), [["Old Favourite", 2, "2024-03-14"]]);
  assert.deepEqual(a.resting.map((s) => s.name), ["Resting Ravi"], "sang in August, not in the 8 weeks to today");
  assert.equal(a.resting[0].weeksSince, 17);
  assert.equal(a.neverSang, 1, "New Nisha");
  assert.deepEqual(a.kpis.before, { sessions: 1, sung: 1, different: 1, singers: 1, perSession: 1 }, "June 2025, in the twelve months before");
  assert.equal(a.kpis.change.sung, 2);
  assert.equal(a.timeline.length, 13, "a column for each month the period touches");
  assert.equal(a.timeline.find((b) => b.key === "2026-11").sung, 1);
});

test("S6: how early bhajans are marked, the listeners and the recordings", () => {
  const at = (day, hour) => new Date(`${day}T${String(hour).padStart(2, "0")}:00:00+05:30`).toISOString();
  const rows = [
    row({ session_date: "2026-12-03", created_at: at("2026-12-03", 10) }),
    row({ session_date: "2026-12-03", created_at: at("2026-12-02", 20) }),
    row({ session_date: "2026-12-03", created_at: at("2026-11-30", 9) }),
    row({ session_date: "2026-12-03", created_at: at("2026-11-25", 9) }),
    row({ session_date: "2026-11-26", created_at: at("2026-12-01", 9), title: "Typed in later" })
  ];
  const streams = [
    { session_date: "2026-12-03", started_at: "2026-12-03T13:30:00Z", ended_at: "2026-12-03T15:00:00Z", peak_listeners: 20 },
    { session_date: "2026-12-03", started_at: "2026-12-03T15:05:00Z", ended_at: "2026-12-03T15:35:00Z", peak_listeners: 31 },
    { session_date: "2026-11-26", started_at: "2026-11-26T13:30:00Z", ended_at: "2026-11-26T14:30:00Z", peak_listeners: 9 },
    { session_date: "2024-01-04", started_at: "2024-01-04T13:30:00Z", ended_at: "2024-01-04T14:30:00Z", peak_listeners: 99 }
  ];
  const recordings = [{ session_date: "2026-12-03", duration_seconds: 5400 }, { session_date: "2023-01-05", duration_seconds: 3600 }];
  const a = computeAnalytics({ rows, streams, recordings, range: resolveRange({}, TODAY), today: TODAY });
  const counts = Object.fromEntries(a.marking.buckets.map((b) => [b.key, b.count]));
  assert.deepEqual(counts, { day: 1, d1: 1, d2: 1, d4: 0, w1: 1 }, "a bhajan typed in days after its session is not a marking");
  assert.equal(a.marking.counted, 4);
  assert.equal(a.marking.medianDays, 2);
  assert.deepEqual(MARKING_BUCKETS.map((b) => b.label), ["Same day", "1 day", "2–3 days", "4–6 days", "7+ days"]);
  assert.equal(a.listeners.evenings, 2, "two streams on one evening are one evening; the old one is outside the period");
  assert.deepEqual(a.listeners.best, { day: "2026-12-03", peak: 31 });
  assert.equal(a.listeners.hours, 3);
  assert.equal(a.listeners.averagePeak, 20);
  assert.deepEqual(a.recordings, { count: 1, hours: 1.5, sessionsRecorded: 1, sessionsHeld: 2 });
});

test("S6: the charts' geometry keeps the chart rules: thin columns, a gap, a rounded top on a square base, clean ticks", () => {
  assert.deepEqual(Charts.niceTicks(64), [0, 20, 40, 60, 80]);
  assert.deepEqual(Charts.niceTicks(7), [0, 2, 4, 6, 8]);
  const values = Array.from({ length: 13 }, (_, i) => ({ label: `M${i}`, value: i * 5 }));
  const L = Charts.columnLayout(values, { width: 720, height: 240 });
  for (const c of L.columns) assert.ok(c.w <= 24, "at most 24 px wide");
  for (let i = 1; i < L.columns.length; i += 1) assert.ok(L.columns[i].x - (L.columns[i - 1].x + L.columns[i - 1].w) >= 2, "a gap of 2 px at least");
  assert.equal(L.ticks[0].value, 0);
  assert.ok(L.ticks[L.ticks.length - 1].value >= 60, "the axis reaches the highest column");
  assert.equal(L.peak, 12, "the one value label: the highest column's");
  assert.ok(L.showLabel[L.showLabel.length - 1], "the last column is always labelled");
  const narrow = Charts.columnLayout(values, { width: 300, height: 200 });
  assert.ok(narrow.showLabel.filter(Boolean).length < values.length, "fewer labels when they would not fit");
  const path = Charts.columnPath(L.columns[12]);
  const base = L.plot.y + L.plot.h;
  assert.match(path, new RegExp(`^M[\\d.]+ ${base}V`), "drawn up from the baseline");
  assert.match(path, /Q/, "with a rounded top");
  assert.equal(Charts.columnPath({ x: 0, y: 10, w: 10, h: 0 }), "", "nothing for a zero");
  // The page's script and the server share this file (the browser reads window.AnalyticsCharts).
  const fs = require("fs");
  const src = fs.readFileSync(require.resolve("../public/js/analytics-charts"), "utf8");
  assert.match(src, /else root\.AnalyticsCharts = factory\(\);/);
});

test("S6: the page: a period row, figures with their change, charts with table views, no inline style; the PDF", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const { getLocalDateStr } = require("../services/helpers");
  const today = getLocalDateStr();
  const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  const markedAt = new Date(Date.parse(`${day(-9)}T06:00:00Z`));
  const made = await BhajanSubmission.bulkCreate([
    { session_date: day(-7), singer_name: "S6 Asha", gender: "Female", title: "S6 Jaya Ganesha", deity: "Ganesha", scale: "5", speed: "Slow", raga: "Hamsadhwani", created_at: markedAt },
    { session_date: day(-7), singer_name: "S6 Mohan", gender: "Male", title: "S6 Hari Om", deity: "Shiva", scale: "4", speed: "Fast", created_at: markedAt },
    { session_date: day(7), singer_name: "S6 Later", gender: "Male", title: "S6 Not Yet Sung", deity: "Sai", scale: "4", speed: "Fast" }
  ]);
  try {
    const visitor = await request(app).get("/admin/analytics.pdf");
    assert.ok([302, 303, 401, 403].includes(visitor.status), `the PDF is for admins (got ${visitor.status})`);

    const agent = await superAdmin();
    const res = await agent.get("/admin/analytics?range=3m&refresh=1");
    assert.equal(res.status, 200);
    const page = res.text.slice(res.text.indexOf('data-testid="admin-analytics"'));
    assert.doesNotMatch(page.replace(/<script[\s\S]*?<\/script>/g, ""), /\sstyle="/, "no inline style");
    assert.match(page, /<a class="sd-chip sd-chip--on" href="\/admin\/analytics\?range=3m" aria-current="page">Last 3 months<\/a>/);
    assert.match(page, /<a class="sd-chip" href="\/admin\/analytics">Last 12 months<\/a>/, "the default period has the plain address");
    assert.match(page, /href="\/admin\/analytics\.pdf\?range=3m" download data-testid="analytics-pdf"/, "the PDF of the period shown");
    assert.match(page, /<input class="sd-input" type="date" id="analyticsFrom" name="from" value="\d{4}-\d{2}-\d{2}" max="\d{4}-\d{2}-\d{2}" required>/);
    assert.ok(!page.includes("S6 Not Yet Sung"), "a session still to come is not counted");
    assert.match(page, /S6 Jaya Ganesha/);
    assert.match(page, /<\/svg>(?:[\d,.]+ (?:more|fewer) than before|the same as before)<\/span>/, "each figure says how it moved");
    // The charts: SVG with words for screen readers, focusable, and a table view with every figure.
    assert.match(page, /<figure class="sd-chart" data-chart data-height="240" id="chartTimeline">/);
    assert.match(page, /<svg class="sd-chart__svg" viewBox="0 0 720 240" width="720" height="240" role="img" aria-label="Bhajans sung by month, [^"]+" tabindex="0">/);
    assert.match(page, /<rect class="sd-chart__hit" [^>]*data-tip="[A-Z][a-z]{2} \d{4}: \d+ bhajans? in \d+ sessions?"/);
    assert.ok((page.match(/<summary>As a table<\/summary>/g) || []).length >= 2, "the time line and the marking chart have table views");
    assert.match(page, /<svg class="sd-segbar" width="100%" height="44" role="img" aria-label="Tempo: Slow \d+%/);
    assert.match(page, /<script src="\/js\/analytics-charts\.js\?v=\d+"><\/script>\s*<script src="\/js\/admin-analytics\.js\?v=\d+"><\/script>/);

    // The figures follow a new entry without waiting for the cache (the history's write counter).
    const more = await BhajanSubmission.create({ session_date: day(-7), singer_name: "S6 Uma", gender: "Female", title: "S6 Govinda Hare", deity: "Krishna", scale: "5", speed: "Medium" });
    made.push(more);
    const again = await agent.get("/admin/analytics?range=3m");
    assert.match(again.text, /S6 Govinda Hare/);

    const pdf = await agent.get("/admin/analytics.pdf?range=3m").buffer(true).parse((r, cb) => {
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers["content-type"], /^application\/pdf/);
    assert.match(pdf.headers["content-disposition"], /^attachment; filename="analytics-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.pdf"$/);
    assert.equal(pdf.headers["cache-control"], "private, no-store");
    assert.equal(pdf.body.slice(0, 5).toString(), "%PDF-");
    assert.ok(pdf.body.length > 3000);
  } finally {
    await BhajanSubmission.destroy({ where: { id: made.map((r) => r.id) } });
  }
});

test("S6: the PDF draws the page's figures on numbered A4 pages, and an empty period on one", async () => {
  const { buildAnalyticsPdf } = require("../services/analyticsPdfService");
  const rows = [];
  for (let w = 0; w < 30; w += 1) {
    const d = new Date(Date.parse("2026-06-04T00:00:00Z") + w * 7 * 864e5).toISOString().slice(0, 10);
    for (let k = 0; k < 12; k += 1) rows.push(row({ session_date: d, title: `Bhajan ${(w * 7 + k) % 40}`, singer_name: `Singer ${k % 9}`, deity: ["Ganesha", "Shiva", "Sai", "Rama"][k % 4], speed: ["Slow", "Medium", "Fast"][k % 3] }));
  }
  const full = computeAnalytics({ rows, range: resolveRange({}, TODAY), today: TODAY });
  const pdf = await buildAnalyticsPdf(full, { madeAt: new Date("2026-12-06T12:00:00Z") });
  const text = pdf.toString("latin1");
  assert.equal(text.slice(0, 5), "%PDF-");
  const pages = (text.match(/\/Type \/Page\b/g) || []).length;
  assert.ok(pages >= 2 && pages <= 6, `a few pages, no blank ones (${pages})`);
  const empty = computeAnalytics({ rows: [], range: resolveRange({ from: "2019-01-01", to: "2019-02-01" }, TODAY), today: TODAY });
  const one = (await buildAnalyticsPdf(empty)).toString("latin1");
  assert.equal((one.match(/\/Type \/Page\b/g) || []).length, 1);
  // Words from the data in the built-in font: accents it lacks folded away, other scripts as "?", never a wrong letter.
  const { pdfText } = require("../services/analyticsPdfService");
  assert.equal(pdfText("Shrī Rāma – Jaya"), "Shri Rama – Jaya");
  assert.equal(pdfText("Café  Om"), "Café Om");
  assert.equal(pdfText("ગો Hare"), "?? Hare");
});
