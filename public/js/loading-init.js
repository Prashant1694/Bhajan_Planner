/* The splash screen, before it is drawn (redesign R6.1; views/partials/loading.ejs): when it was seen this session, the
   page is marked so that loading.css hides it at once. What the old inline script's document.write did; loaded as a
   plain script just before the splash's markup. */
(function () {
  try {
    if (sessionStorage.getItem("mandir_splash_seen") === "1") document.documentElement.classList.add("bp-splash-seen");
  } catch (_) {
    /* storage may be off */
  }
})();
