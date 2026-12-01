/* The Live Studio's header before the first paint (redesign R5): folded when it was folded last time on this laptop
   (the choice is the header's fold button: public/js/live-stream-studio.js). Loaded as a plain script right inside
   .ls-studio-wrap, so it runs before the header is drawn; no inline script. */
(function () {
  try {
    if (localStorage.getItem("bp-studio-header-compact") === "1") {
      const wrap = document.currentScript && document.currentScript.parentElement;
      if (wrap) wrap.classList.add("is-header-compact");
    }
  } catch (_) {
    /* storage may be off */
  }
})();
