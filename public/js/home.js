/* Home (views/dashboard.ejs): its inline script moved to a file (redesign R6.1: no inline script anywhere).
   - The countdown to the session: every second while Home shows, none while it is hidden (another tab, the phone
     asleep). The time comes from the server (India time); the phone's clock counts.
   - "Add the app to your home screen": only where it is not installed (public/js/pwa.js does the asking).
   window.BPHome.init(root) runs when the page is set up (script.js's initPageEnhancements): on the first load and each
   time the app shell mounts Home. */
(function () {
  "use strict";

  if (window.BPHome) return;

  function initCountdown(home) {
    const box = home.querySelector("[data-countdown]");
    if (!box) return;
    const target = Date.parse(box.getAttribute("data-countdown"));
    const parts = {};
    box.querySelectorAll("[data-unit]").forEach((el) => {
      parts[el.getAttribute("data-unit")] = el;
    });
    const two = (n) => (n < 10 ? "0" : "") + n;
    let timer = null;
    const shown = () => {
      const pane = home.closest(".shell-pane");
      return !document.hidden && (!pane || pane.classList.contains("active-pane")) && home.isConnected;
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const tick = () => {
      const left = Math.max(0, Math.floor((target - Date.now()) / 1000));
      if (parts.days) parts.days.textContent = two(Math.floor(left / 86400));
      if (parts.hours) parts.hours.textContent = two(Math.floor(left / 3600) % 24);
      if (parts.mins) parts.mins.textContent = two(Math.floor(left / 60) % 60);
      if (parts.secs) parts.secs.textContent = two(left % 60);
      if (left === 0) stop();
    };
    const start = () => {
      tick();
      if (!timer && shown()) {
        timer = setInterval(() => {
          if (shown()) tick();
          else stop();
        }, 1000);
      }
    };
    start();
    const follow = () => {
      if (!home.isConnected) {
        stop();
        document.removeEventListener("visibilitychange", follow);
        window.removeEventListener("bp:tabchange", follow);
        return;
      }
      if (shown()) start();
      else stop();
    };
    document.addEventListener("visibilitychange", follow);
    window.addEventListener("bp:tabchange", follow);
  }

  function init(root) {
    const scope = root || document;
    const home = scope.matches && scope.matches("[data-home-root]") ? scope : scope.querySelector("[data-home-root]:not([data-initialized])");
    if (!home || home.hasAttribute("data-initialized")) return;
    home.setAttribute("data-initialized", "true");

    initCountdown(home);
    // Withdrawing the singer's own bhajan (public/js/my-entry.js, release plan S7b).
    if (window.BPMyEntry) window.BPMyEntry.bind(home);

    const installRow = home.querySelector('[data-role="install-row"]');
    const installed = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true;
    if (installRow && installed) installRow.hidden = true;
    if (window.BPUI && !window.__homeInstallAction) {
      window.__homeInstallAction = true;
      window.BPUI.on("install-app", () => {
        if (typeof window.triggerPwaInstall === "function") window.triggerPwaInstall();
      });
    }
  }

  window.BPHome = { init };
  // On a page of its own (not mounted by the shell), set up now.
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => init(document));
  else init(document);
})();
