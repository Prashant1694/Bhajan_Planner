/* Activity (redesign R4.4): the behaviour of views/activity-logs.ejs, the old page's logic with no inline handler.
   The search shows the steps on this page that match; super admins can clear the steps over 30 days old
   (/admin/activity-logs/purge), after a confirmation. Messages are the app's toasts (public/js/ui/ui.js). */
(function () {
  "use strict";

  const root = document.querySelector("[data-activity-admin-root]");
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

  const search = document.getElementById("activitySearchInput");
  let timer = 0;
  function apply() {
    const q = ((search && search.value) || "").trim().toLowerCase();
    const rows = Array.from(root.querySelectorAll("li.activity-row"));
    let shown = 0;
    rows.forEach((r) => {
      const hit = !q || (r.getAttribute("data-search") || "").includes(q);
      r.hidden = !hit;
      if (hit) shown++;
    });
    const count = document.getElementById("activityCountDisplay");
    if (count) count.textContent = q ? `${shown} of ${rows.length} steps on this page` : `${rows.length} steps on this page`;
    const none = document.getElementById("activityEmptyState");
    if (none) none.hidden = shown > 0 || !rows.length;
  }
  if (search) {
    search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(apply, 120);
    });
  }

  async function purge(button) {
    const ui = window.BPUI;
    const ok = ui && ui.confirm ? await ui.confirm({ message: "Clear every step over 30 days old? They cannot come back.", isDestructive: true }) : window.confirm("Clear every step over 30 days old?");
    if (!ok) return;
    button.disabled = true;
    try {
      const res = await fetch("/admin/activity-logs/purge", {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json", "X-CSRF-Token": csrfToken() }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || "");
      window.location.reload();
    } catch (err) {
      say((err && err.message) || "The old steps could not be cleared. Try again.");
      button.disabled = false;
    }
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest('[data-action="activity-purge"]') : null;
    if (el && !el.disabled) purge(el);
  });
})();
