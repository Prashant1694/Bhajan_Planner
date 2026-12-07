/* The admin frame's behaviour (redesign R4.1): views/partials/sidebar.ejs and views/partials/topbar.ejs.
   - Up to a tablet's width the sidebar is a drawer: the menu button opens it; its close button, the scrim, Esc or a
     link in it close it. While it is open the page behind is inert and focus stays in the drawer.
   - On a desktop the sidebar can be folded to a rail of icons (kept on this device).
   - Ctrl+K (Cmd+K on a Mac) goes to the search.
   - Signing out also forgets the admin's name kept on this device (as the old button did).
   No inline handler: everything is delegated from the document. */
(function () {
  "use strict";

  if (window.BPAdminShell) return;

  const WIDE = window.matchMedia("(min-width: 1025px)");
  let opener = null;

  const side = () => document.getElementById("adminSide");
  const main = () => document.getElementById("adminMain");
  const menuButton = () => document.querySelector('[data-action="admin-side-open"]');

  function isOpen() {
    return document.body.classList.contains("sd-admin-open");
  }

  function open() {
    const drawer = side();
    if (!drawer || WIDE.matches || isOpen()) return;
    opener = document.activeElement;
    document.body.classList.add("sd-admin-open");
    const scrim = document.getElementById("adminScrim");
    if (scrim) scrim.hidden = false;
    const page = main();
    if (page) page.inert = true;
    const button = menuButton();
    if (button) button.setAttribute("aria-expanded", "true");
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-modal", "true");
    const close = drawer.querySelector('[data-action="admin-side-close"]');
    if (close) close.focus();
  }

  function close(restoreFocus) {
    if (!isOpen()) return;
    document.body.classList.remove("sd-admin-open");
    const scrim = document.getElementById("adminScrim");
    if (scrim) scrim.hidden = true;
    const page = main();
    if (page) page.inert = false;
    const button = menuButton();
    if (button) button.setAttribute("aria-expanded", "false");
    const drawer = side();
    if (drawer) {
      drawer.removeAttribute("role");
      drawer.removeAttribute("aria-modal");
    }
    if (restoreFocus !== false && opener && typeof opener.focus === "function") opener.focus();
    opener = null;
  }

  document.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest('[data-action="admin-side-open"], [data-action="admin-side-close"]') : null;
    if (el) {
      e.preventDefault();
      if (el.getAttribute("data-action") === "admin-side-open") open();
      else close();
      return;
    }
    // A link in the drawer: the drawer closes as the page goes.
    const link = e.target.closest ? e.target.closest("#adminSide a[href]") : null;
    if (link && isOpen()) close(false);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) {
      e.preventDefault();
      close();
      return;
    }
    // Keep Tab inside the open drawer.
    if (e.key === "Tab" && isOpen()) {
      const drawer = side();
      const items = drawer ? Array.from(drawer.querySelectorAll("a[href], button:not([disabled]), summary, input, [tabindex]:not([tabindex='-1'])")).filter((x) => x.offsetParent !== null) : [];
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
      const search = document.getElementById("adminSearchInput");
      if (search) {
        e.preventDefault();
        if (isOpen()) close(false);
        search.focus();
        search.select();
      }
    }
  });

  document.addEventListener("submit", (e) => {
    if (e.target && e.target.matches && e.target.matches("[data-admin-signout]")) {
      try {
        localStorage.removeItem("bp_is_admin");
        localStorage.removeItem("bp_admin_name");
        localStorage.removeItem("bp_admin_role");
      } catch (_) {}
      // The pages kept on this phone for offline use (release plan S5; an admin's too since 2026-12-07).
      try {
        const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
        if (sw) sw.postMessage({ type: "BP_FORGET_OFFLINE" });
      } catch (_) {}
    }
  });

  // ---------------------------------------------------------------- folding on a desktop
  // Folded, the sidebar is a rail of icons that opens while hovered or focused. The choice is kept on this device,
  // under the old sidebar's key ("hover" = folded, "pinned" = open), so an admin's earlier choice carries over.
  const MODE_KEY = "admin_sidebar_mode";

  function savedFolded() {
    try {
      const mode = localStorage.getItem(MODE_KEY);
      if (mode) return mode === "hover";
      return localStorage.getItem("admin_sidebar_collapsed") === "true";
    } catch (_) {
      return false;
    }
  }

  function setFolded(folded, remember) {
    document.body.classList.toggle("sd-admin-folded", folded && WIDE.matches);
    const button = document.querySelector('[data-action="admin-side-fold"]');
    if (button) {
      button.setAttribute("aria-pressed", folded ? "true" : "false");
      button.title = folded ? "Keep the sidebar open" : "Fold the sidebar";
    }
    if (remember) {
      try {
        localStorage.setItem(MODE_KEY, folded ? "hover" : "pinned");
      } catch (_) {}
    }
  }

  document.addEventListener("click", (e) => {
    const fold = e.target.closest ? e.target.closest('[data-action="admin-side-fold"]') : null;
    if (!fold) return;
    e.preventDefault();
    setFolded(fold.getAttribute("aria-pressed") !== "true", true);
  });

  const onWidth = () => {
    if (WIDE.matches) close(false);
    setFolded(savedFolded(), false);
  };
  if (WIDE.addEventListener) WIDE.addEventListener("change", onWidth);
  else if (WIDE.addListener) WIDE.addListener(onWidth);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", onWidth);
  else onWidth();

  window.BPAdminShell = { open, close, setFolded };
})();
