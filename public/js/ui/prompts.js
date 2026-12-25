/* The app shell's prompts (redesign R1.5): one a browser session at most, only on Home, never over each other.
   - BPInterstitial.claim(name): the first prompt to ask in a session gets it; the others (pwa.js, notifications.js)
     stay away. Never over a shared link (only "/"), never on admin or sign-in pages, and never over a sheet that is
     open (the player, a page in the detail sheet, another prompt): then it does not ask this time, and the session's
     turn stays free. The language does not use it up for the install card (public/js/pwa.js), which follows.
   - What is new: a sheet (views/partials/shell-prompts.ejs) shown once to each device; closing it in any way
     (Got it, the grabber, Escape, a tap outside) counts as seen, and lets the reminders prompt ask on a later visit.
   Pages opened on their own have no prompts (the old ones went with the old sheets: redesign R6.2). */
(function () {
  "use strict";

  var SESSION_KEY = "bp_interstitial_shown";
  var SEEN_KEY = "bp_whats_new_2026_12_new_look";

  function sheetOpen() {
    return Boolean(document.querySelector("dialog[open], .sd-detail.open"));
  }

  window.BPInterstitial = window.BPInterstitial || {
    claim: function (name) {
      try {
        if ((window.location.pathname || "/") !== "/") return false;
        var shown = window.sessionStorage.getItem(SESSION_KEY);
        if (shown && shown !== name && !(shown === "language" && name === "install")) return false;
        if (sheetOpen()) return false;
        window.sessionStorage.setItem(SESSION_KEY, name);
        return true;
      } catch (_) {
        return false;
      }
    }
  };

  function seen() {
    try {
      return window.localStorage.getItem(SEEN_KEY) === "true";
    } catch (_) {
      return true;
    }
  }

  function init() {
    var sheet = document.getElementById("whatsNewOverlay");
    if (!sheet || sheet.tagName !== "DIALOG" || seen() || !window.BPUI) return;

    sheet.addEventListener("close", function () {
      try {
        window.localStorage.setItem(SEEN_KEY, "true");
      } catch (_) {}
      try {
        window.dispatchEvent(new CustomEvent("bp:whatsnew-dismissed"));
      } catch (_) {}
    });

    var hub = document.getElementById("whatsNewHubBtn");
    if (hub) {
      hub.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        window.BPUI.closeSheet(sheet);
        if (window.AppShell && typeof window.AppShell.switchTab === "function") window.AppShell.switchTab("hub");
        else window.location.href = hub.getAttribute("href");
      });
    }

    setTimeout(function () {
      // The install card goes first.
      if (seen() || (window.BPInstall && window.BPInstall.wantsTurn()) || !window.BPInterstitial.claim("whats-new")) return;
      window.BPUI.openSheet(sheet);
    }, 500);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
