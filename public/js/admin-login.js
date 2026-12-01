/* Admin sign-in (redesign R4.7): the behaviour of views/admin-login.ejs, moved out of the page so it has no inline
   script. Google's button is drawn once Google's library has loaded; the credential it gives is checked at
   /auth/google, and the page goes on to the admin page the server names (the whole window, if the page sits in a
   frame). The password form needs no script. */
(function () {
  "use strict";

  let started = false;

  function csrfToken() {
    const field = document.querySelector('#adminLoginForm input[name="_csrf"]');
    if (field && field.value) return field.value;
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function showError(text) {
    const el = document.getElementById("adminGoogleError");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  // Only a page of this app's own.
  function safeNext(value) {
    const next = String(value || "");
    return next.startsWith("/") && !next.startsWith("//") ? next : "/admin";
  }

  async function check(response) {
    showError("");
    try {
      const result = await fetch("/auth/google", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({ credential: response && response.credential })
      });
      const data = await result.json().catch(() => ({}));
      if (!result.ok || !data.success) {
        showError(data.error || "Google could not sign you in. Try again.");
        return;
      }
      try {
        localStorage.setItem("bp_is_admin", "true");
        if (data.admin && data.admin.displayName) localStorage.setItem("bp_admin_name", data.admin.displayName);
        if (data.admin && data.admin.role) localStorage.setItem("bp_admin_role", data.admin.role);
      } catch (_) {
        /* storage may be off */
      }
      const target = safeNext(data.redirect);
      if (window.top && window.top !== window) window.top.location.href = target;
      else window.location.href = target;
    } catch (_) {
      showError("No connection. Try again.");
    }
  }

  // Google's button matches the page: its dark button by night, its light one by day, drawn again when the theme
  // turns at sunrise or sunset (bp:themechange, public/js/ui/theme-init.js). Google draws it in a frame of its own;
  // the frame keeps a light colour scheme (pages/singer.css), so no white box shows around it on a dark page. As wide
  // as the card allows (Google's most is 400 px), in line with the Sign in button.
  let drawnTheme = "";
  function draw(place) {
    const theme = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    if (theme === drawnTheme) return;
    drawnTheme = theme;
    place.textContent = "";
    window.google.accounts.id.renderButton(place, {
      type: "standard",
      theme: theme === "dark" ? "filled_black" : "outline",
      size: "large",
      text: "signin_with",
      shape: "pill",
      width: Math.min(400, Math.max(200, place.clientWidth || 320))
    });
  }

  function start() {
    const place = document.getElementById("adminGoogleButton");
    const google = window.google;
    if (started || !place || !google || !google.accounts || !google.accounts.id) return;
    started = true;
    google.accounts.id.initialize({ client_id: place.getAttribute("data-client-id") || "", callback: check, auto_select: false });
    draw(place);
    window.addEventListener("bp:themechange", () => draw(place));
  }

  if (!document.getElementById("adminGoogleButton")) return;
  // Google's library calls this when it has loaded; it may also have loaded first.
  window.onGoogleLibraryLoad = start;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
  // The page's load waits for Google's library: if it is still missing then, it could not load.
  window.addEventListener("load", () => {
    start();
    if (!started) showError("Google's sign-in could not load. Sign in with your password, or open this page again.");
  });
})();
