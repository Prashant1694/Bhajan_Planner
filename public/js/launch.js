/* The installed app's first screen (redesign R7.4; public/launch.html). It is on screen as soon as the app opens; once
   its first frame is drawn, it asks for the app's page (?to=, a path of this app only, else Home) in its place, so
   Back never returns here. The browser keeps this screen, with its halo turning, until that page is ready to show:
   a quick network shows it for a moment, a slow one for as long as it takes. */
(function () {
  "use strict";

  var to = "/";
  try {
    var asked = new URLSearchParams(window.location.search).get("to");
    // A path of this app: "/master-bank" or "/plan-view?date=…", never "//elsewhere" or "https://…".
    if (asked && /^\/(?![/\\])[^\s]*$/.test(asked)) to = asked;
  } catch (_) {
    /* an old browser: Home */
  }

  function go() {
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
