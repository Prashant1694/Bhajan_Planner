/* The installed app's first screen (redesign R7.4; public/launch.html). The service worker shows it at once when the
   app opens: at /launch.html (the manifests' start page) or in place of Home (installed apps that still open "/").
   Once its first frame is drawn, it asks for the page in its place (Back never returns here): at /launch.html the
   ?to= path (a path of this app only, else Home), in place of Home the same address. A cookie of a few seconds
   (bp_launch) tells the service worker that this request is the hand-off, so it goes to the network. The browser
   keeps this screen, with its halo turning, until that page is ready to show; a mark for the tab's session (bp_veil,
   read by public/js/ui/theme-init.js) has that page open with the same view and fade it into itself. */
(function () {
  "use strict";

  var to = "/";
  try {
    if (window.location.pathname === "/launch.html") {
      var asked = new URLSearchParams(window.location.search).get("to");
      // A path of this app: "/master-bank" or "/plan-view?date=…", never "//elsewhere" or "https://…".
      if (asked && /^\/(?![/\\])[^\s]*$/.test(asked)) to = asked;
    } else {
      to = window.location.pathname + window.location.search;
    }
  } catch (_) {
    /* an old browser: Home */
  }

  function go() {
    try {
      document.cookie = "bp_launch=1; Max-Age=15; Path=/; SameSite=Lax";
    } catch (_) {}
    try {
      window.sessionStorage.setItem("bp_veil", JSON.stringify({ at: Date.now() }));
    } catch (_) {
      /* storage blocked: the page simply appears */
    }
    window.location.replace(to);
  }

  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(function () {
      window.setTimeout(go, 0);
    });
  } else {
    window.setTimeout(go, 0);
  }
})();
