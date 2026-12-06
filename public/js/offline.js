/* The offline page (public/offline.html; release plan S5): what is kept on this phone for offline use, as links.
   The service worker keeps pages in its offline store (public/sw.js): a whole page under /__bp_offline/page/..., a
   page the app loads into itself under /__bp_offline/fragment/.... Opening one of these addresses with no signal
   shows its kept copy (or Home's, which then shows it). The words are in English, Hindi and Gujarati (data-l), as
   the rest of the page. No inline script: the page's rules allow none. */
(function () {
  "use strict";

  var PAGES = [
    { path: "/", words: ["Home", "होम", "હોમ"] },
    { path: "/plan-view", words: ["Live Plan", "भजन क्रम", "ભજન ક્રમ"] },
    { path: "/master-bank", words: ["Songbook", "भजनावली", "ભજનાવલી"] },
    { path: "/my-hub", words: ["My Hub", "मेरा पृष्ठ", "મારું પૃષ્ઠ"] },
    { path: "/bulletins", words: ["Bulletins", "घोषणाएँ", "જાહેરાતો"] }
  ];
  var BHAJANS = ["{n} bhajan pages: open them from the Songbook or My Hub", "{n} भजन पेज: भजनावली या मेरा पृष्ठ से खोलें", "{n} ભજન પેજ: ભજનાવલી કે મારું પૃષ્ઠ પરથી ખોલો"];
  var LANGS = ["en", "hi", "gu"];

  function words(list, n) {
    var frag = document.createDocumentFragment();
    list.forEach(function (text, i) {
      var span = document.createElement("span");
      span.setAttribute("data-l", LANGS[i]);
      if (i) span.setAttribute("lang", LANGS[i]);
      span.textContent = String(text).replace("{n}", String(n));
      frag.appendChild(span);
    });
    return frag;
  }

  function show(kept) {
    var box = document.getElementById("offlineKept");
    var list = document.getElementById("offlineKeptList");
    if (!box || !list) return;
    var hasHome = kept.page["/"];
    var shown = 0;
    PAGES.forEach(function (p) {
      // A whole page kept, or the app's copy of it with Home's page to open it in.
      if (!kept.page[p.path] && !(hasHome && kept.fragment[p.path])) return;
      var li = document.createElement("li");
      var a = document.createElement("a");
      a.className = "sd-btn sd-btn--sm";
      a.href = p.path;
      a.appendChild(words(p.words));
      li.appendChild(a);
      list.appendChild(li);
      shown += 1;
    });
    if (kept.bhajans && (hasHome || kept.page["/master-bank"])) {
      var note = document.createElement("li");
      note.className = "sd-caption";
      note.appendChild(words(BHAJANS, kept.bhajans));
      list.appendChild(note);
    }
    if (shown) box.hidden = false;
  }

  if (!("caches" in window)) return;
  caches
    .keys()
    .then(function (names) {
      var store = names.filter(function (n) {
        return n.indexOf("bp-offline-pages-") === 0;
      })[0];
      return store ? caches.open(store).then(function (c) { return c.keys(); }) : [];
    })
    .then(function (keys) {
      var kept = { page: {}, fragment: {}, bhajans: 0 };
      var bhajans = {};
      keys.forEach(function (req) {
        var m = /^\/__bp_offline\/(page|fragment)(\/[^?]*)/.exec(new URL(req.url).pathname);
        if (!m) return;
        kept[m[1]][m[2]] = true;
        if (/^\/bhajan\/\d+$/.test(m[2])) bhajans[m[2]] = true;
      });
      kept.bhajans = Object.keys(bhajans).length;
      show(kept);
    })
    .catch(function () {});
})();
