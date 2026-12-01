/* The bulletins for the admins (redesign R4.3): the behaviour of views/admin-bulletins.ejs. Pin and publish go to
   /admin/bulletins/:id/toggle-pin and …/toggle-publish, then the list comes again; archiving is the row's form
   (confirmed by public/js/native-ui.js). No inline handler. */
(function () {
  "use strict";

  const root = document.querySelector("[data-bulletins-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }
  function say(text) {
    if (window.BPUI && window.BPUI.toast) window.BPUI.toast(text);
    else window.alert(text);
  }

  async function toggle(button, what) {
    const id = Number(button.getAttribute("data-id")) || 0;
    if (!id) return;
    button.disabled = true;
    try {
      const res = await fetch(`/admin/bulletins/${id}/toggle-${what}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json", "X-CSRF-Token": csrfToken() }
      });
      if (!res.ok) throw new Error("");
      window.location.reload();
    } catch (_) {
      say(what === "pin" ? "The bulletin could not be pinned. Try again." : "The bulletin could not be changed. Try again.");
      button.disabled = false;
    }
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el || !root.contains(el) || el.disabled) return;
    const action = el.getAttribute("data-action");
    if (action === "bulletin-pin") toggle(el, "pin");
    else if (action === "bulletin-publish") toggle(el, "publish");
  });
})();
