// The analytics page as a PDF (release plan S6): the same figures and the same graphics, drawn with pdfkit from the
// same layouts (services/analyticsCharts.js), on A4 pages for printing or sending. Day colours: one purple for a
// single series, its ramp (light to dark) for slow to fast; the text in the page's inks, never in a chart colour.
"use strict";

const { loadPdfKit } = require("./pdfkit");
const { columnLayout, columnPath, chartValues, dayLabel, tickText } = require("../public/js/analytics-charts");

const C = {
  primary: "#5b2ea6",
  track: "#ece5f8",
  ink: "#24163f",
  ink2: "#6a5d84",
  line: "#e6e0f0",
  card: "#faf8fe",
  ramp: ["#b9a3e6", "#9a7bd9", "#7a54c8", "#5b2ea6", "#3f1d7a"],
  none: "#cfc9da",
  white: "#ffffff"
};

const PAGE = { size: "A4", margin: 40 };

// Words from the data in the built-in fonts, which have Western European letters only: an accent folded away
// ("Shrī" prints "Shri"), anything else as "?" rather than a wrong letter.
const PDF_EXTRA = "\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u2022"; // dashes, quotes, ellipsis, bullet
const pdfText = (value) =>
  String(value == null ? "" : value)
    .normalize("NFC")
    .replace(/[^\u0020-\u00ff]/g, (ch) => {
      if (PDF_EXTRA.includes(ch)) return ch;
      const plain = ch.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
      return /^[\u0020-\u00ff]+$/.test(plain) ? plain : "?";
    })
    .replace(/\s+/g, " ")
    .trim();
const fmt = (n) => Number(n || 0).toLocaleString("en-IN");
const signed = (n) => (n > 0 ? `+${fmt(n)}` : n < 0 ? `-${fmt(Math.abs(n))}` : "no change"); // (the built-in font has no minus sign)

/** The PDF's bytes for a period's figures (computeAnalytics). */
async function buildAnalyticsPdf(data, { madeAt = new Date(), site = "Bhajan Planner" } = {}) {
  const PDFDocument = await loadPdfKit();
  const doc = new PDFDocument({ size: PAGE.size, margin: PAGE.margin, bufferPages: true, info: { Title: `Analytics · ${data.range.label}`, Author: site } });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));

  const W = doc.page.width - PAGE.margin * 2;
  const left = PAGE.margin;
  const bottomLimit = () => doc.page.height - PAGE.margin - 24;
  const ensure = (h) => {
    if (doc.y + h > bottomLimit()) {
      doc.addPage();
      doc.y = PAGE.margin;
    }
  };
  // A section's heading, kept on one page with the first part of what follows it (keep: its height).
  const heading = (text, sub, keep = 90) => {
    ensure(keep + 44);
    doc.moveDown(0.6);
    doc.font("Helvetica-Bold").fontSize(13).fillColor(C.ink).text(text, left, doc.y, { width: W });
    if (sub) doc.font("Helvetica").fontSize(8.5).fillColor(C.ink2).text(sub, left, doc.y + 1, { width: W });
    doc.moveDown(0.4);
  };

  // Header.
  doc.font("Helvetica-Bold").fontSize(20).fillColor(C.ink).text("Analytics", left, PAGE.margin);
  doc
    .font("Helvetica")
    .fontSize(10)
    .fillColor(C.ink2)
    .text(`${data.range.label}: ${dayLabel(data.range.from)} to ${dayLabel(data.range.to)}. Only sessions already held are counted.`, { width: W });
  doc.text(`${site} · made ${dayLabel(madeAt.toISOString().slice(0, 10))}, ${madeAt.toTimeString().slice(0, 5)}`, { width: W });
  doc.moveDown(0.6);

  // The figures in tiles, three to a row, with the change on the period before.
  const k = data.kpis;
  const ch = k.change;
  const tiles = [
    ["Sessions held", fmt(k.sessions), ch ? signed(ch.sessions) : ""],
    ["Bhajans sung", fmt(k.sung), ch ? signed(ch.sung) : ""],
    ["Different bhajans", fmt(k.different), ch ? signed(ch.different) : ""],
    ["Singers taking part", fmt(k.singers), ch ? signed(ch.singers) : ""],
    ["Bhajans a session", String(k.perSession), ch ? signed(ch.perSession) : ""],
    ["Sung for the first time", fmt(k.firstTime), ""]
  ];
  const tileW = (W - 16) / 3;
  const tileH = 54;
  const tilesTop = doc.y;
  tiles.forEach(([label, value, change], i) => {
    const x = left + (i % 3) * (tileW + 8);
    const y = tilesTop + Math.floor(i / 3) * (tileH + 8);
    doc.roundedRect(x, y, tileW, tileH, 6).fill(C.card);
    doc.font("Helvetica").fontSize(8.5).fillColor(C.ink2).text(label, x + 10, y + 8, { width: tileW - 20 });
    doc.font("Helvetica-Bold").fontSize(17).fillColor(C.ink).text(value, x + 10, y + 20, { width: tileW - 20 });
    if (change) doc.font("Helvetica").fontSize(7.5).fillColor(C.ink2).text(`${change} on the period before`, x + 10, y + 40, { width: tileW - 20 });
  });
  doc.y = tilesTop + (tileH + 8) * 2;

  const values = chartValues(data);
  const columns = (list, h, note) => {
    ensure(h + 30);
    const top = doc.y;
    const L = columnLayout(list, { width: W, height: h, left: 34, top: 14 });
    doc.save();
    doc.translate(left, top);
    for (const t of L.ticks) {
      doc.moveTo(L.plot.x, t.y).lineTo(L.plot.x + L.plot.w, t.y).lineWidth(0.6).strokeColor(C.line).stroke();
      doc.font("Helvetica").fontSize(7).fillColor(C.ink2).text(tickText(t.value), 0, t.y - 4, { width: L.plot.x - 6, align: "right" });
    }
    L.columns.forEach((c, i) => {
      if (c.h > 0) doc.path(columnPath(c)).fill(C.primary);
      if (L.showLabel[i]) doc.font("Helvetica").fontSize(6.8).fillColor(C.ink2).text(c.label, c.cx - 30, L.plot.y + L.plot.h + 5, { width: 60, align: "center" });
    });
    if (L.peak >= 0) {
      const p = L.columns[L.peak];
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(C.ink).text(fmt(p.value), p.cx - 30, p.y - 11, { width: 60, align: "center" });
    }
    doc.restore();
    doc.y = top + h + 4;
    if (note) doc.font("Helvetica").fontSize(8).fillColor(C.ink2).text(note, left, doc.y, { width: W });
  };

  const bars = (rows, { nameW = 130, figure = (r) => fmt(r.count), color = () => C.primary } = {}) => {
    const max = Math.max(1, ...rows.map((r) => r.count));
    for (const r of rows) {
      ensure(16);
      const y = doc.y;
      const trackX = left + nameW + 8;
      const trackW = W - nameW - 8 - 70;
      doc.font("Helvetica").fontSize(8.5).fillColor(C.ink).text(pdfText(r.name), left, y, { width: nameW, ellipsis: true, lineBreak: false });
      doc.roundedRect(trackX, y + 2, trackW, 7, 3).fill(C.track);
      const w = (r.count / max) * trackW;
      if (w > 0) doc.roundedRect(trackX, y + 2, Math.max(3, w), 7, 3).fill(color(r));
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(C.ink).text(figure(r), trackX + trackW + 6, y, { width: 64, align: "right", lineBreak: false });
      doc.y = y + 14;
    }
  };

  // A table: columns [{ head, width, right }] (figures right-aligned, header with them), rows of cells.
  const table = (cols, rows) => {
    const widthLeft = W - cols.reduce((sum, c) => sum + (c.width || 0), 0);
    const widths = cols.map((c) => c.width || widthLeft);
    const draw = (cells, bold, y) => {
      let x = left;
      cells.forEach((cell, i) => {
        doc
          .font(bold ? "Helvetica-Bold" : "Helvetica")
          .fontSize(8)
          .fillColor(bold ? C.ink2 : C.ink)
          .text(pdfText(cell), x + 3, y, { width: widths[i] - 6, align: cols[i].right ? "right" : "left", ellipsis: true, lineBreak: false, height: 10 });
        x += widths[i];
      });
    };
    const header = () => {
      const y = doc.y;
      draw(cols.map((c) => c.head), true, y);
      doc.moveTo(left, y + 12).lineTo(left + W, y + 12).lineWidth(0.6).strokeColor(C.line).stroke();
      doc.y = y + 16;
    };
    ensure(40);
    header();
    for (const r of rows) {
      if (doc.y + 13 > bottomLimit()) {
        doc.addPage();
        doc.y = PAGE.margin;
        header();
      }
      const y = doc.y;
      draw(r, false, y);
      doc.y = y + 13;
    }
  };

  if (data.empty) {
    heading("Nothing sung in this period", "Choose a longer period, or check that sessions have been held.");
  } else {
    heading(`Bhajans sung, by ${data.timeline.length && data.timeline[0].kind === "year" ? "year" : "month"}`, "Each column: the bhajans sung in that period's sessions.", 180);
    columns(values.timeline, 170);

    heading("Deities", "Largest first. A bhajan for two deities counts for both.");
    bars(data.deities.map((d) => ({ name: d.name, count: d.count })), { figure: (r) => `${fmt(r.count)} · ${data.deities.find((d) => d.name === r.name).pct}%` });

    heading("Tempo", "Slow to fast.");
    ensure(60);
    {
      const y = doc.y;
      const parts = data.tempo.filter((t) => t.count > 0);
      const total = parts.reduce((s, t) => s + t.count, 0) || 1;
      let x = left;
      parts.forEach((t) => {
        const w = (t.count / total) * W;
        const fill = t.key === "unspecified" ? C.none : C.ramp[["slow", "mediumSlow", "medium", "mediumFast", "fast"].indexOf(t.key)];
        doc.roundedRect(x, y, Math.max(1, w - 2), 24, 4).fill(fill);
        if (w > 34) {
          const light = ["slow", "unspecified", "mediumSlow"].includes(t.key);
          doc.font("Helvetica-Bold").fontSize(8.5).fillColor(light ? C.ink : C.white).text(`${t.pct}%`, x + 6, y + 8, { width: w - 10, lineBreak: false });
        }
        x += w;
      });
      doc.y = y + 30;
      let lx = left;
      parts.forEach((t) => {
        const fill = t.key === "unspecified" ? C.none : C.ramp[["slow", "mediumSlow", "medium", "mediumFast", "fast"].indexOf(t.key)];
        doc.roundedRect(lx, doc.y + 1, 8, 8, 2).fill(fill);
        const label = `${t.label} ${fmt(t.count)}`;
        doc.font("Helvetica").fontSize(8).fillColor(C.ink).text(label, lx + 11, doc.y, { lineBreak: false });
        lx += 11 + doc.widthOfString(label) + 14;
      });
      doc.y += 16;
    }

    if (data.raags.length) {
      heading("Raags", `The ten most sung${data.raagOther ? `; ${fmt(data.raagOther)} more in other raags` : ""}${data.raagNotGiven ? `; ${fmt(data.raagNotGiven)} with no raag given` : ""}.`);
      bars(data.raags.map((r) => ({ name: r.name, count: r.count })));
    }

    heading("The most sung bhajans", `${fmt(data.sungOnce)} different bhajans were sung only once in this period.`);
    table(
      [{ head: "No.", width: 28, right: true }, { head: "Bhajan" }, { head: "Deity", width: 100 }, { head: "Times", width: 44, right: true }, { head: "Singers", width: 50, right: true }, { head: "Last sung", width: 76, right: true }],
      data.mostSung.map((b, i) => [i + 1, b.title, b.deity || "–", fmt(b.count), fmt(b.singers), dayLabel(b.lastSung)])
    );

    if (data.notForAYear.length) {
      heading("Not sung for over a year", "Sung before, not in the year to the period's end: the ones sung most often first.");
      table(
        [{ head: "No.", width: 28, right: true }, { head: "Bhajan" }, { head: "Deity", width: 100 }, { head: "Times before", width: 66, right: true }, { head: "Last sung", width: 76, right: true }],
        data.notForAYear.map((b, i) => [i + 1, b.title, b.deity || "–", fmt(b.times), dayLabel(b.lastSung)])
      );
    }

    heading("Singers", `${fmt(data.singers.length)} took part (as lead or partner). Voices: ${data.voices.femalePct}% female, ${data.voices.malePct}% male.`);
    table(
      [{ head: "No.", width: 28, right: true }, { head: "Singer" }, { head: "As lead", width: 54, right: true }, { head: "As partner", width: 62, right: true }, { head: "Evenings", width: 56, right: true }, { head: "Last sang", width: 76, right: true }],
      data.singers.map((s, i) => [i + 1, s.name, fmt(s.lead), fmt(s.partner), fmt(s.sessions), dayLabel(s.lastSang)])
    );
    if (data.resting.length) {
      heading("Resting singers", `On the roster, sang before, not in the last 8 weeks of the period${data.neverSang ? `; ${fmt(data.neverSang)} on the roster have never sung` : ""}.`);
      table([{ head: "Singer" }, { head: "Last sang", width: 90, right: true }, { head: "Weeks ago", width: 70, right: true }], data.resting.map((s) => [s.name, dayLabel(s.lastSang), fmt(s.weeksSince)]));
    }

    heading(
      "How early bhajans are marked",
      data.marking.counted
        ? `Days between marking a bhajan and its session. Half are marked ${data.marking.medianDays} day${data.marking.medianDays === 1 ? "" : "s"} or more ahead.`
        : "No marking times in this period.",
      data.marking.counted ? 150 : 10
    );
    if (data.marking.counted) columns(values.marking, 140);

    heading(
      "Listeners and recordings",
      `${fmt(data.listeners.evenings)} evening${data.listeners.evenings === 1 ? "" : "s"} streamed live (${data.listeners.hours} hours), ${data.listeners.averagePeak} listeners at the most on an average evening${data.listeners.best ? `, ${fmt(data.listeners.best.peak)} on ${dayLabel(data.listeners.best.day)}` : ""}. ` +
        `${fmt(data.recordings.count)} recording${data.recordings.count === 1 ? "" : "s"} published (${data.recordings.hours} hours): ${fmt(data.recordings.sessionsRecorded)} of ${fmt(data.recordings.sessionsHeld)} sessions held.`,
      values.listeners.length ? 160 : 10
    );
    if (values.listeners.length) columns(values.listeners, 130, "Columns: the most listeners at once on each evening streamed (the last 26).");
  }

  // Page numbers.
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor(C.ink2)
      .text(`Analytics · ${data.range.label} · page ${i + 1} of ${range.count}`, PAGE.margin, doc.page.height - PAGE.margin + 6, { width: W, align: "center", lineBreak: false });
  }
  doc.end();
  return done;
}

module.exports = { buildAnalyticsPdf, pdfText, PDF_COLORS: C };
