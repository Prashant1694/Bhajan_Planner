/* A forgotten admin password, step 2 (redesign R3.5): the behaviour of views/forgot-password-google.ejs, moved out of
   the page so it has no inline script. Google's button is drawn once Google's library has loaded; the credential it
   gives is checked at /auth/google/recovery, and the page goes on to the next step it names. */
(function () {
  "use strict";

  let started = false;

  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function showError(text) {
    const el = document.getElementById("recoveryGoogleError");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  async function check(response) {
    showError("");
    try {
      const result = await fetch("/auth/google/recovery", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({ credential: response && response.credential })
      });
      const data = await result.json().catch(() => ({}));
      if (!result.ok || !data.success) {
        showError(data.error || "Google could not confirm the account. Try again.");
        return;
      }
      // Only a step of this app's own (the answer names /forgot-password/reset).
      const next = String(data.redirect || "");
      window.location.href = next.startsWith("/") && !next.startsWith("//") ? next : "/forgot-password";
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
      text: "continue_with",
      shape: "pill",
      width: Math.min(400, Math.max(200, place.clientWidth || 320))
    });
  }

  function start() {
    const place = document.getElementById("recoveryGoogleButton");
    const google = window.google;
    if (started || !place || !google || !google.accounts || !google.accounts.id) return;
    started = true;
    const clientId = place.getAttribute("data-client-id") || "";
    if (!clientId) {
      place.hidden = true;
      showError("Google sign-in is not set up here. Ask a super admin to reset your password.");
      return;
    }
    google.accounts.id.initialize({ client_id: clientId, callback: check, auto_select: false });
    draw(place);
    window.addEventListener("bp:themechange", () => draw(place));
  }

  // Google's library calls this when it has loaded; it may also have loaded first.
  window.onGoogleLibraryLoad = start;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
  // The page's load waits for Google's library: if it is still missing then, it could not load.
  window.addEventListener("load", () => {
    start();
    if (!started) showError("Google's sign-in could not load. Check the connection, then open this page again.");
  });
})();
