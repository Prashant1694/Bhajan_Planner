/* The loading veil (2026-12-01; the user: the launch screen's animation "should apply everywhere, doesn't matter
   which page is being loaded, whenever a page is loading and it takes time, the animation should come and go with it
   ... make the animation fade out and blend into the screen"). The launch screen's look (public/css/sandhya/veil.css):
   - over the page area while the app shell brings a page: BPVeil.begin(scope) returns a token, BPVeil.end(token)
     when the page is in (public/js/app-shell-router.js: the tabs' pages in #shellViewport, a page in the detail
     sheet). The app bar and the tab bar stay usable around it.
   - over the whole screen (#sdVeil, views/partials/veil.ejs) when the browser goes to another page: a link, a form,
     or any navigation the browser announces (the Navigation API). If it had to show, the next page opens with it on
     (a mark in sessionStorage that public/js/ui/theme-init.js reads before the first paint) and fades it into itself
     once it has loaded: BPVeil.settle(), run here at "load".
   Only a wait long enough to notice shows it (SHOW_AFTER); once shown it stays MIN_SHOWN at least, so it never
   flickers; it leaves with the longer fade of veil.css. A download, a stopped load or a page brought back by Back
   takes it away again. Decorative only (aria-hidden): the pages' placeholders carry aria-busy. */
(function () {
  "use strict";
  if (window.BPVeil) return;

  var SHOW_AFTER = 400; // ms: a wait shorter than this shows nothing
  var MIN_SHOWN = 550; // ms: once on the screen, at least this long
  var FADE_OUT = 480; // ms: --sd-veil-out in veil.css
  var STUCK = 12000; // ms: a page left that is still here (a download, a stopped load) takes the veil away
  var SETTLE_MAX = 2500; // ms after this script: a page still loading pictures fades the veil out anyway
  var KEY = "bp_veil"; // sessionStorage: the page being left showed the veil (read by theme-init.js)
  var root = document.documentElement;

  // "Om Sri Sai Ram" in the page's language (multilingual module), as text.
  function om() {
    var words = window.BPI18n ? window.BPI18n.t("common.omSriSaiRam") : "Om Sri Sai Ram";
    return String(words).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function markup(full) {
    return (
      '<div class="sd-veil__stage"><div class="sd-veil__mark"><span class="sd-veil__glow"></span>' +
      '<span class="sd-veil__halo"></span><span class="sd-veil__disc"><img src="/images/logo.png" alt="" width="62" height="62"></span></div>' +
      (full ? '<p class="sd-veil__om">' + om() + '</p><p class="sd-veil__name">Bhajan Planner</p>' : "") +
      "</div>"
    );
  }

  function fadeIn(el) {
    el.classList.remove("is-leaving");
    void el.offsetWidth; // from hidden: the fade runs
    el.classList.add("is-on");
  }

  // Returns the timer that ends the fade (clear it to keep the veil: a new wait began meanwhile).
  function fadeOut(el, done) {
    el.classList.add("is-leaving");
    el.classList.remove("is-on");
    return window.setTimeout(function () {
      el.classList.remove("is-leaving");
      if (done) done();
    }, FADE_OUT + 40);
  }

  // ---- Over a part of the page (the app shell) ----
  var scopes = [];

  function stateOf(scope) {
    for (var i = 0; i < scopes.length; i++) if (scopes[i].scope === scope) return scopes[i];
    var st = { scope: scope, el: null, count: 0, shownAt: 0, showTimer: null, hideTimer: null };
    scopes.push(st);
    return st;
  }

  function place(st) {
    if (st.el.parentNode !== st.scope) st.scope.appendChild(st.el);
    // In the detail sheet, below its header (its title and Close stay in view).
    var body = st.scope.querySelector(".sd-detail__body");
    st.el.style.top = body ? body.offsetTop + "px" : "";
  }

  function showScoped(st) {
    if (!st.el) {
      st.el = document.createElement("div");
      st.el.className = "sd-veil sd-veil--scoped";
      st.el.setAttribute("aria-hidden", "true");
      st.el.dataset.testid = "veil-scoped";
      st.el.innerHTML = markup(false);
    }
    place(st);
    fadeIn(st.el);
    st.shownAt = Date.now();
  }

  function begin(scope) {
    if (!scope || !scope.appendChild) return null;
    var st = stateOf(scope);
    st.count++;
    window.clearTimeout(st.hideTimer);
    st.hideTimer = null;
    if (st.el && st.el.classList.contains("is-leaving")) {
      // A new wait while it fades: it comes back.
      place(st);
      fadeIn(st.el);
      st.shownAt = Date.now();
    } else if (!st.showTimer && !(st.el && st.el.classList.contains("is-on"))) {
      st.showTimer = window.setTimeout(function () {
        st.showTimer = null;
        if (st.count > 0) showScoped(st);
      }, SHOW_AFTER);
    }
    return { st: st, done: false };
  }

  function end(token) {
    if (!token || token.done) return;
    token.done = true;
    var st = token.st;
    st.count = Math.max(0, st.count - 1);
    if (st.count > 0) return;
    window.clearTimeout(st.showTimer);
    st.showTimer = null;
    if (!st.el || !st.el.classList.contains("is-on")) return;
    var wait = Math.max(0, MIN_SHOWN - (Date.now() - st.shownAt));
    st.hideTimer = window.setTimeout(function () {
      st.hideTimer = fadeOut(st.el, function () {
        st.hideTimer = null;
        if (st.count === 0 && st.el && st.el.parentNode) st.el.parentNode.removeChild(st.el);
      });
    }, wait);
  }

  // ---- Over the whole screen (going to another page) ----
  var leaving = false;
  var leaveTimer = null;
  var stuckTimer = null;

  function pageVeil() {
    var el = document.getElementById("sdVeil");
    if (!el && document.body) {
      el = document.createElement("div");
      el.id = "sdVeil";
      el.className = "sd-veil sd-veil--page";
      el.setAttribute("aria-hidden", "true");
      el.innerHTML = markup(true);
      document.body.appendChild(el);
    }
    return el;
  }

  function leave() {
    if (leaving) return;
    leaving = true;
    window.clearTimeout(leaveTimer);
    leaveTimer = window.setTimeout(function () {
      var el = pageVeil();
      if (!el) return;
      fadeIn(el);
      try {
        window.sessionStorage.setItem(KEY, JSON.stringify({ at: Date.now() }));
      } catch (_) {
        /* storage blocked: the next page simply appears */
      }
      stuckTimer = window.setTimeout(stay, STUCK);
    }, SHOW_AFTER);
  }

  // The page is still here after all (a download, a stopped load, or this page back from the browser's memory).
  function stay() {
    leaving = false;
    window.clearTimeout(leaveTimer);
    window.clearTimeout(stuckTimer);
    try {
      window.sessionStorage.removeItem(KEY);
    } catch (_) {}
    var el = document.getElementById("sdVeil");
    if (el && (el.classList.contains("is-on") || root.classList.contains("sd-veil-incoming"))) {
      el.classList.add("is-on");
      root.classList.remove("sd-veil-incoming");
      fadeOut(el);
    }
  }

  // This page opened with the veil on (the one before showed it): it fades into the page.
  var settled = false;
  function settle() {
    if (settled) return;
    settled = true;
    if (!root.classList.contains("sd-veil-incoming")) return;
    var el = document.getElementById("sdVeil");
    if (!el) {
      root.classList.remove("sd-veil-incoming");
      return;
    }
    // From the class on <html> to the veil's own (no change on the screen), then the fade.
    el.classList.add("is-on");
    root.classList.remove("sd-veil-incoming");
    window.requestAnimationFrame(function () {
      window.requestAnimationFrame(function () {
        fadeOut(el);
      });
    });
  }

  // A download or another site, not a page of this app.
  function leavesApp(url) {
    if (url.origin !== window.location.origin) return true;
    return /\/(download|export)|[-_/]export\b|\.(pdf|csv|xlsx?|zip|json)$|[?&](download|format)=/i.test(url.pathname + url.search);
  }

  function samePageJump(url) {
    return url.pathname === window.location.pathname && url.search === window.location.search && Boolean(url.hash);
  }

  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if ((a.target && a.target !== "_self" && a.target !== "_top") || a.hasAttribute("download")) return;
    var url;
    try {
      url = new URL(a.getAttribute("href"), window.location.href);
    } catch (_) {
      return;
    }
    if (!/^https?:$/.test(url.protocol) || leavesApp(url) || samePageJump(url)) return;
    // After every other listener: a link the app shell opens itself was prevented, and stays in the page.
    window.setTimeout(function () {
      if (!e.defaultPrevented) leave();
    }, 0);
  });

  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!form || !form.getAttribute) return;
    var target = form.getAttribute("target");
    if (target && target !== "_self" && target !== "_top") return;
    var url;
    try {
      url = new URL(form.getAttribute("action") || window.location.href, window.location.href);
    } catch (_) {
      return;
    }
    if (leavesApp(url)) return;
    window.setTimeout(function () {
      if (!e.defaultPrevented) leave();
    }, 0);
  });

  // Any other way of going (a script setting location, Back, Forward, Reload), where the browser announces it.
  if (window.navigation && typeof window.navigation.addEventListener === "function") {
    window.navigation.addEventListener("navigate", function (e) {
      if (e.hashChange || e.downloadRequest || !e.destination || e.destination.sameDocument) return;
      var url;
      try {
        url = new URL(e.destination.url);
      } catch (_) {
        return;
      }
      if (!leavesApp(url)) leave();
    });
  }

  window.addEventListener("pageshow", function (e) {
    if (e.persisted) stay();
  });

  if (document.readyState === "complete") settle();
  else window.addEventListener("load", settle);
  window.setTimeout(settle, SETTLE_MAX);

  window.BPVeil = { begin: begin, end: end, leave: leave, stay: stay, settle: settle, SHOW_AFTER: SHOW_AFTER };
})();
