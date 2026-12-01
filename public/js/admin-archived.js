/* Archived bhajans (redesign R4.5): the behaviour of views/admin-archived-master.ejs, the old page's logic with no
   inline handler. Typing filters the bhajans on this page (the form searches all of them); a super admin restores one
   to the Songbook (/api/admin/restore-master-bhajan/:id) after the app's confirmation, and it leaves the list. */
(function () {
  "use strict";

  const root = document.querySelector("[data-archived-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  function say(text) {
    if (window.BPUI && window.BPUI.toast) window.BPUI.toast(text);
    else window.alert(text);
  }
  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }
  const rows = () => Array.from(root.querySelectorAll("li.archived-row"));

  const search = document.getElementById("filterArchivedTitle");
  let timer = 0;
  function apply() {
    const q = ((search && search.value) || "").trim().toLowerCase();
    const all = rows();
    let shown = 0;
    all.forEach((r) => {
      const hit = !q || (r.getAttribute("data-search") || "").includes(q);
      r.hidden = !hit;
      if (hit) shown++;
    });
    const none = document.getElementById("archivedNoMatch");
    if (none) none.hidden = shown > 0 || !all.length;
  }
  if (search) {
    search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(apply, 120);
    });
  }

  async function restore(button) {
    const title = button.getAttribute("data-title") || "this bhajan";
    const ui = window.BPUI;
    const ok = ui && ui.confirm ? await ui.confirm({ message: `Bring “${title}” back into the Songbook? It can then be searched and marked again.` }) : window.confirm(`Bring “${title}” back into the Songbook?`);
    if (!ok) return;
    button.disabled = true;
    try {
      const res = await fetch(`/api/admin/restore-master-bhajan/${encodeURIComponent(button.getAttribute("data-id") || "")}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json", "X-CSRF-Token": csrfToken() }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || "");
      const row = button.closest("li.archived-row");
      const shown = rows().filter((r) => !r.hidden);
      const next = shown[shown.indexOf(row) + 1] || shown[shown.indexOf(row) - 1] || null;
      if (row) row.remove();
      say(`“${title}” is back in the Songbook.`);
      const focusTo = next ? next.querySelector('[data-action="archived-restore"]') : search;
      if (focusTo) focusTo.focus();
      if (!rows().length) window.location.reload();
    } catch (err) {
      say((err && err.message) || "It could not be restored. Try again.");
      button.disabled = false;
    }
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest('[data-action="archived-restore"]') : null;
    if (el && !el.disabled) restore(el);
  });
})();
