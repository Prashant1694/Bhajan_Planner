/* Analytics (release plan S6; views/analytics.ejs). The bars take their length from each row's data-share (a percent
   of the longest bar), set as a custom property through the style object: the page has no inline style. The column
   charts come drawn by the server at a default width; here they are drawn again at the card's own width from the
   same layout (public/js/analytics-charts.js), so their words stay at their real size on a phone, and redrawn when
   the width changes. A column's figures show in a tooltip on pointing at it, or on focusing the chart and moving
   with the arrow keys (said aloud by a polite live region too). Without this script the bars stay empty, the charts
   scale, and every figure is still in text beside its mark or in the chart's table view. */
(function () {
  "use strict";

  const root = document.querySelector("[data-analytics-root]");
  if (!root) return;
  root.querySelectorAll(".sd-bars__row[data-share]").forEach((row) => {
    const share = Math.max(0, Math.min(100, Number(row.getAttribute("data-share")) || 0));
    row.style.setProperty("--sd-share", `${share}%`);
  });

  const Charts = window.AnalyticsCharts;
  if (!Charts) return;
  const SVG = "http://www.w3.org/2000/svg";

  function el(name, attrs, text) {
    const node = document.createElementNS(SVG, name);
    for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, String(v));
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setUpChart(figure) {
    const svg = figure.querySelector(".sd-chart__svg");
    const tip = figure.querySelector(".sd-chart__tip");
    const say = figure.querySelector("[data-chart-say]");
    if (!svg || !tip) return;
    // The figures, as the server wrote them on the hit areas.
    const values = [...svg.querySelectorAll(".sd-chart__hit")].map((r) => ({
      label: r.getAttribute("data-label") || "",
      value: Number(r.getAttribute("data-value")) || 0,
      tip: r.getAttribute("data-tip") || ""
    }));
    if (!values.length) return;
    const baseHeight = Number(figure.getAttribute("data-height")) || 220;
    let layout = null;
    let active = -1;
    let drawnWidth = 0;

    function draw() {
      const width = Math.round(figure.clientWidth);
      if (width < 120 || width === drawnWidth) return;
      drawnWidth = width;
      const height = width < 480 ? Math.round(baseHeight * 0.85) : baseHeight;
      layout = Charts.columnLayout(values, { width, height, left: 36 });
      const { plot, columns, ticks, showLabel, peak } = layout;
      const base = plot.y + plot.h;
      const band = plot.w / columns.length;
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      svg.setAttribute("width", width);
      svg.setAttribute("height", height);
      svg.classList.add("is-drawn");
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      const grid = el("g", { class: "sd-chart__grid", "aria-hidden": "true" });
      for (const t of ticks) {
        grid.appendChild(el("line", { x1: plot.x, x2: plot.x + plot.w, y1: t.y, y2: t.y }));
        grid.appendChild(el("text", { class: "sd-chart__tick", x: plot.x - 6, y: t.y, dy: "0.32em", "text-anchor": "end" }, Charts.tickText(t.value)));
      }
      const cols = el("g", { class: "sd-chart__cols", "aria-hidden": "true" });
      columns.forEach((c, i) => {
        const d = Charts.columnPath(c);
        if (d) cols.appendChild(el("path", { class: "sd-chart__col", d, "data-i": i }));
      });
      const labels = el("g", { class: "sd-chart__labels", "aria-hidden": "true" });
      columns.forEach((c, i) => {
        if (showLabel[i]) labels.appendChild(el("text", { class: "sd-chart__label", x: c.cx, y: base + 16, "text-anchor": "middle" }, c.label));
      });
      if (peak >= 0) labels.appendChild(el("text", { class: "sd-chart__peak", x: columns[peak].cx, y: columns[peak].y - 6, "text-anchor": "middle" }, Charts.tickText(columns[peak].value)));
      const hits = el("g", { class: "sd-chart__hits" });
      columns.forEach((c, i) => {
        hits.appendChild(el("rect", { class: "sd-chart__hit", x: plot.x + band * i, y: plot.y, width: band, height: plot.h, "data-i": i, "data-label": c.label, "data-value": c.value, "data-tip": c.tip }));
      });
      svg.append(grid, cols, labels, hits);
      if (active >= 0) show(active, false);
    }

    function show(i, announce) {
      if (!layout || i < 0 || i >= layout.columns.length) return;
      active = i;
      const c = layout.columns[i];
      svg.classList.add("is-pointing");
      svg.querySelectorAll(".sd-chart__col").forEach((p) => p.classList.toggle("is-active", Number(p.getAttribute("data-i")) === i));
      tip.textContent = c.tip;
      tip.hidden = false;
      // Over the column, kept inside the chart.
      const scale = svg.getBoundingClientRect().width / layout.width || 1;
      const half = tip.offsetWidth / 2;
      const x = Math.max(half, Math.min(figure.clientWidth - half, c.cx * scale));
      tip.style.left = `${x}px`;
      tip.style.top = `${Math.max(0, (c.h > 0 ? c.y : layout.plot.y + layout.plot.h) * scale - 8)}px`;
      if (announce && say) say.textContent = c.tip;
    }

    function hide() {
      active = -1;
      tip.hidden = true;
      svg.classList.remove("is-pointing");
      svg.querySelectorAll(".sd-chart__col.is-active").forEach((p) => p.classList.remove("is-active"));
    }

    svg.addEventListener("pointermove", (e) => {
      const hit = e.target.closest && e.target.closest(".sd-chart__hit");
      if (hit) show(Number(hit.getAttribute("data-i") || [...hit.parentNode.children].indexOf(hit)), false);
    });
    svg.addEventListener("pointerleave", () => {
      if (document.activeElement !== svg) hide();
    });
    svg.addEventListener("focus", () => show(active >= 0 ? active : values.length - 1, true));
    svg.addEventListener("blur", hide);
    svg.addEventListener("keydown", (e) => {
      const last = values.length - 1;
      const moves = { ArrowRight: active + 1, ArrowLeft: active - 1, Home: 0, End: last };
      if (e.key === "Escape") {
        hide();
        return;
      }
      if (!(e.key in moves)) return;
      e.preventDefault();
      show(Math.max(0, Math.min(last, moves[e.key])), true);
    });

    draw();
    if ("ResizeObserver" in window) {
      let queued = false;
      new ResizeObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          draw();
        });
      }).observe(figure);
    }
  }

  root.querySelectorAll("[data-chart]").forEach(setUpChart);
})();
