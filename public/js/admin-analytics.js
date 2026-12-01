/* Analytics (redesign R4.4): the bars of views/analytics.ejs take their length from each row's data-share (a percent
   of the longest bar), set as a custom property through the style object: the page has no inline style. Without
   this script the bars stay empty and the figures beside them still give every value. */
(function () {
  "use strict";

  const root = document.querySelector("[data-analytics-root]");
  if (!root) return;
  root.querySelectorAll(".sd-bars__row[data-share]").forEach((row) => {
    const share = Math.max(0, Math.min(100, Number(row.getAttribute("data-share")) || 0));
    row.style.setProperty("--sd-share", `${share}%`);
  });
})();
