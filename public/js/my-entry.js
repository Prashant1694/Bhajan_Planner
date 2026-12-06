/* A singer's own bhajan on Home and My Hub (release plan S7b): "Withdraw" asks first, then takes it off the lineup
   (POST /api/my-bhajans/<id>/withdraw) and shows the page again; "Change" is a plain link to Mark
   (/submit-form?session_date=…&replace=<id>), where the bhajan marked takes its place. The server checks every rule
   (services/myEntries.js): the singer who marked it, until marking closes, the session not locked.
   window.BPMyEntry.bind(root) is called by home.js and hub.js when their page is set up. */
(function () {
  "use strict";

  if (window.BPMyEntry) return;

  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);

  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function toast(text) {
    if (window.BPUI && typeof window.BPUI.toast === "function") window.BPUI.toast(text);
    else if (window.AppShell && typeof window.AppShell.toast === "function") window.AppShell.toast(text);
  }

  // The page again, from the server (the shell keeps pages for a while: that copy is dropped first).
  function showAgain() {
    if (window.AppShell && typeof window.AppShell.refreshCurrent === "function") {
      if (typeof window.AppShell.invalidateCache === "function") window.AppShell.invalidateCache();
      window.AppShell.refreshCurrent();
    } else {
      window.location.reload();
    }
  }

  async function withdraw(button) {
    const title = button.getAttribute("data-title") || "";
    const ok =
      window.BPUI && typeof window.BPUI.confirm === "function"
        ? await window.BPUI.confirm({
            title: t("js.mine.withdrawAsk", { title }),
            message: t("js.mine.withdrawText"),
            confirmText: t("js.mine.withdraw"),
            isDestructive: true
          })
        : window.confirm(t("js.mine.withdrawAsk", { title }));
    if (!ok) return;
    button.disabled = true;
    try {
      const res = await fetch("/api/my-bhajans/" + encodeURIComponent(button.getAttribute("data-id") || "") + "/withdraw", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        // The title is only for the singer's own activity list (the server reads the entry itself).
        body: JSON.stringify({ title })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        toast(t("js.mine.withdrawn", { title }));
        showAgain();
        return;
      }
      toast(data.error || t("js.mine.failed"));
    } catch (_) {
      toast(t("js.reports.noConnection"));
    }
    button.disabled = false;
  }

  function bind(root) {
    if (!root || root.getAttribute("data-mine-ready") === "1") return;
    root.setAttribute("data-mine-ready", "1");
    root.addEventListener("click", (e) => {
      const button = e.target.closest('[data-action="withdraw-entry"]');
      if (button && root.contains(button) && !button.disabled) withdraw(button);
    });
  }

  window.BPMyEntry = { bind };
  // Loaded after its page's own script: the pages already on screen.
  document.querySelectorAll("[data-home-root], [data-hub-root]").forEach(bind);
})();
