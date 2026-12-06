// The analytics charts' geometry (release plan S6), shared by the page and its PDF: the server draws the page's charts
// (views/analytics.ejs) and the PDF's (services/analyticsPdfService.js) from it, and the page's script
// (public/js/admin-analytics.js) redraws them at the screen's own width from it, so all three show one graphic.
// Marks follow the app's chart rules: one baseline, columns at most 24 px wide with a 4 px rounded data end and a
// square base, a 2 px gap between neighbours, solid hairline grid lines, clean round ticks, labels used sparingly.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.AnalyticsCharts = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Clean axis ticks from 0 to at least max: steps of 1, 2 or 5 times a power of ten, about four of them.
  function niceTicks(max, wanted = 4) {
    const top = Math.max(1, Number(max) || 0);
    const raw = top / wanted;
    const power = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw) || 10 * power;
    const ticks = [];
    for (let v = 0; v <= top + step * 0.0001; v += step) ticks.push(Math.round(v * 1000) / 1000);
    if (ticks[ticks.length - 1] < top) ticks.push(Math.round((ticks[ticks.length - 1] + step) * 1000) / 1000);
    return ticks;
  }

  /**
   * A column chart: values [{ label, value, tip }] in a box width x height. Returns the plot area, the columns
   * ({ x, y, w, h, value, label, tip }), the ticks ({ value, y }) and which x labels to show (every one when they fit,
   * else every n-th, always the last).
   */
  function columnLayout(values, { width = 640, height = 220, left = 36, right = 8, top = 18, bottom = 26, maxBar = 24, gap = 2 } = {}) {
    const plot = { x: left, y: top, w: Math.max(10, width - left - right), h: Math.max(10, height - top - bottom) };
    const max = Math.max(0, ...values.map((v) => Number(v.value) || 0));
    const ticks = niceTicks(max);
    const scaleTop = ticks[ticks.length - 1];
    const n = Math.max(1, values.length);
    const band = plot.w / n;
    const barW = Math.max(2, Math.min(maxBar, band - gap));
    const columns = values.map((v, i) => {
      const value = Number(v.value) || 0;
      const h = scaleTop ? (value / scaleTop) * plot.h : 0;
      return {
        x: Math.round((plot.x + band * i + (band - barW) / 2) * 10) / 10,
        y: Math.round((plot.y + plot.h - h) * 10) / 10,
        w: Math.round(barW * 10) / 10,
        h: Math.round(h * 10) / 10,
        cx: Math.round((plot.x + band * i + band / 2) * 10) / 10,
        value,
        label: v.label,
        tip: v.tip || `${v.label}: ${value}`
      };
    });
    const labelWidth = Math.max(...values.map((v) => String(v.label || "").length), 1) * 6.2 + 6;
    const every = Math.max(1, Math.ceil(labelWidth / band));
    const showLabel = columns.map((_, i) => i === columns.length - 1 || (columns.length - 1 - i) % every === 0);
    const tickList = ticks.map((value) => ({ value, y: Math.round((plot.y + plot.h - (scaleTop ? (value / scaleTop) * plot.h : 0)) * 10) / 10 }));
    // The one label on the plot: the highest column's value (the axis and the table view carry the rest).
    let peak = -1;
    columns.forEach((c, i) => {
      if (c.value > 0 && (peak < 0 || c.value > columns[peak].value)) peak = i;
    });
    return { width, height, plot, columns, ticks: tickList, showLabel, peak };
  }

  // An SVG path for a column with a 4 px rounded top and a square base (no radius larger than half its width/height).
  function columnPath(c, radius = 4) {
    if (c.h <= 0) return "";
    const r = Math.min(radius, c.w / 2, c.h);
    const x0 = c.x;
    const x1 = c.x + c.w;
    const y0 = c.y;
    const yb = c.y + c.h;
    const f = (n) => Math.round(n * 10) / 10;
    return `M${f(x0)} ${f(yb)}V${f(y0 + r)}Q${f(x0)} ${f(y0)} ${f(x0 + r)} ${f(y0)}H${f(x1 - r)}Q${f(x1)} ${f(y0)} ${f(x1)} ${f(y0 + r)}V${f(yb)}Z`;
  }

  // "Dec 26" for a month key "2026-12", the year for a year key.
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function periodLabel(key) {
    if (/^\d{4}-\d{2}$/.test(key)) return `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(2, 4)}`;
    return String(key);
  }
  function periodLong(key) {
    if (/^\d{4}-\d{2}$/.test(key)) return `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
    return String(key);
  }
  // "6 Dec 2026" for a day.
  function dayLabel(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) return "–";
    return `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
  }
  function dayShort(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) return "–";
    return `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
  }

  // The charts of a period's figures, as column layouts (the page and the PDF size them to their own boxes).
  function chartValues(data) {
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    return {
      timeline: data.timeline.map((b) => ({
        label: periodLabel(b.key),
        value: b.sung,
        tip: `${periodLong(b.key)}: ${plural(b.sung, "bhajan", "bhajans")} in ${plural(b.sessions, "session", "sessions")}`
      })),
      marking: data.marking.buckets.map((b) => ({ label: b.label, value: b.count, tip: `${b.long || b.label}: ${plural(b.count, "bhajan", "bhajans")} (${b.pct}%)` })),
      listeners: data.listeners.days.map((d) => ({
        label: dayShort(d.day),
        value: d.peak,
        tip: `${dayLabel(d.day)}: ${plural(d.peak, "listener", "listeners")} at the most, ${Math.round(d.minutes)} min on air`
      }))
    };
  }

  // Compact figures on an axis: 1,200 -> 1.2K from 10,000 up; in full below.
  function tickText(v) {
    if (v >= 10000) return `${Math.round(v / 100) / 10}K`;
    return Number(v).toLocaleString("en-IN");
  }

  return { niceTicks, columnLayout, columnPath, chartValues, periodLabel, periodLong, dayLabel, dayShort, tickText };
});
