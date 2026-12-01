/* The administrators (redesign R4.4): the search and the chips of views/admin-users.ejs (the old page's filter, with
   no inline handler). Switching an account off or on is the row's form, confirmed by public/js/native-ui.js. */
(function () {
  "use strict";

  const root = document.querySelector("[data-admins-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  let filter = "all";
  const search = document.getElementById("adminsFilterInput");

  function apply() {
    const q = ((search && search.value) || "").trim().toLowerCase();
    const rows = Array.from(root.querySelectorAll("li.admin-table-row"));
    let shown = 0;
    rows.forEach((r) => {
      const byFilter =
        filter === "all" ||
        (filter === "super" && r.getAttribute("data-role") === "super") ||
        (filter === "standard" && r.getAttribute("data-role") === "standard") ||
        (filter === "active" && r.getAttribute("data-status") === "active") ||
        (filter === "disabled" && r.getAttribute("data-status") === "disabled") ||
        (filter === "google" && r.getAttribute("data-google") === "google");
      const hit = byFilter && (!q || (r.getAttribute("data-search") || "").includes(q));
      r.hidden = !hit;
      if (hit) shown++;
    });
    const count = document.getElementById("adminCountDisplay");
    const word = rows.length === 1 ? "administrator" : "administrators";
    if (count) count.textContent = shown === rows.length ? `${rows.length} ${word}` : `${shown} of ${rows.length} ${word}`;
    const none = document.getElementById("adminEmptyState");
    if (none) none.hidden = shown > 0 || !rows.length;
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest('[data-action="admins-filter"]') : null;
    if (!el) return;
    filter = el.getAttribute("data-filter") || "all";
    root.querySelectorAll('[data-action="admins-filter"]').forEach((b) => {
      const on = b === el;
      b.classList.toggle("sd-chip--on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    apply();
  });

  let timer = 0;
  if (search) {
    search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(apply, 120);
    });
  }
})();
