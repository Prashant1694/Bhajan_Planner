/* Sandhya theme (redesign R0.5): Day by day and Night by night, decided before the first paint.
   - Auto: Night from sunset to sunrise in Gandhinagar (23.22 N, 72.65 E), computed here with the NOAA solar formula:
     no network call, no location permission. A page left open changes at the next sunrise or sunset.
   - Production always uses Auto. Only a page carrying <meta name="bp-theme-switch" content="1"> (the development
     site) lets a tester pick Day or Night; any page accepts ?theme=day|night|auto for that browser tab's session, for
     automated tests and screenshots.
   - data-theme keeps the values "light" and "dark", so pages not yet rebuilt switch together with the new ones.
   Loaded as a plain script in <head>, before the style sheets apply; no inline script (strict policy, R6). */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    api.boot(root);
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var LAT = 23.22;
  var LON = 72.65;
  var RAD = Math.PI / 180;
  var DAY_MS = 86400000;
  var CHOICE_KEY = "bp-theme-choice"; // a tester's pick, development site only
  var SESSION_KEY = "bp-theme-session"; // ?theme= for this tab
  var TEXT_KEY = "bp-text-size"; // larger text on this phone (release plan S7c)
  var TEXT_SIZES = { normal: true, large: true, larger: true };
  var MODES = { day: true, night: true, auto: true };
  // The browser bar colour per mode: the page's own background, so the phone's status bar runs into the app bar;
  // the same values as --sd-theme-color in public/css/sandhya/tokens.css.
  var THEME_COLOR = { light: "#f7f3fe", dark: "#0b0c1d" };
  // The studio's theme button, the last of the old toggles (hidden where switching is not allowed:
  // public/css/live-stream-studio.css; the others went with the old sheets in redesign R6.2).
  var OLD_TOGGLES = ".admin-theme-toggle-btn";

  // Sunrise and sunset, as UTC milliseconds, for Gandhinagar on the UTC calendar day of `date`.
  function sunTimes(date) {
    var y = date.getUTCFullYear();
    var m = date.getUTCMonth();
    var d = date.getUTCDate();
    var midnight = Date.UTC(y, m, d);
    var dayOfYear = Math.round((midnight - Date.UTC(y, 0, 0)) / DAY_MS);
    var g = ((2 * Math.PI) / 365) * (dayOfYear - 1);
    var eqTime =
      229.18 *
      (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
    var decl =
      0.006918 -
      0.399912 * Math.cos(g) +
      0.070257 * Math.sin(g) -
      0.006758 * Math.cos(2 * g) +
      0.000907 * Math.sin(2 * g) -
      0.002697 * Math.cos(3 * g) +
      0.00148 * Math.sin(3 * g);
    var hourAngle =
      Math.acos(Math.cos(90.833 * RAD) / (Math.cos(LAT * RAD) * Math.cos(decl)) - Math.tan(LAT * RAD) * Math.tan(decl)) / RAD;
    return {
      rise: midnight + (720 - 4 * (LON + hourAngle) - eqTime) * 60000,
      set: midnight + (720 - 4 * (LON - hourAngle) - eqTime) * 60000
    };
  }

  function isNight(now) {
    var t = sunTimes(new Date(now));
    return now < t.rise || now >= t.set;
  }

  // The next moment Auto changes mode.
  function nextChange(now) {
    var t = sunTimes(new Date(now));
    if (now < t.rise) return t.rise;
    if (now < t.set) return t.set;
    return sunTimes(new Date(now + DAY_MS)).rise;
  }

  // The loading veil (public/js/ui/veil.js, public/css/sandhya/veil.css): the page just left was showing it while
  // this one came (a mark for the tab's session), so this one opens with it on and fades it into itself. A mark older
  // than a few seconds is not this page's (a page that never came) and is dropped; either way it is used once.
  var VEIL_KEY = "bp_veil";
  var VEIL_FRESH_MS = 15000;
  function veilIncoming(storage, now) {
    try {
      var raw = storage && storage.getItem(VEIL_KEY);
      if (!raw) return false;
      storage.removeItem(VEIL_KEY);
      var at = JSON.parse(raw).at;
      return typeof at === "number" && now - at >= 0 && now - at < VEIL_FRESH_MS;
    } catch (_) {
      return false;
    }
  }

  // What a page shows: a tab's ?theme= first, then a tester's pick where switching is allowed, otherwise Auto.
  function resolve(options) {
    var mode = "auto";
    if (options.session && MODES[options.session]) {
      mode = options.session;
    } else if (options.switchOn && options.choice && MODES[options.choice]) {
      mode = options.choice;
    }
    var night = mode === "night" || (mode === "auto" && isNight(options.now));
    return { mode: mode, theme: night ? "dark" : "light" };
  }

  function boot(win) {
    var doc = win.document;
    var html = doc.documentElement;
    var timer = null;

    function read(store, key) {
      try {
        return win[store].getItem(key);
      } catch (_) {
        return null;
      }
    }
    function write(store, key, value) {
      try {
        if (value === null) win[store].removeItem(key);
        else win[store].setItem(key, value);
      } catch (_) {
        // storage blocked: the mode still applies for this page
      }
    }

    // The veil, before the first paint (views/partials/veil.ejs is the page's first element).
    var session = null;
    try {
      session = win.sessionStorage;
    } catch (_) {}
    if (veilIncoming(session, Date.now())) html.classList.add("sd-veil-incoming");

    // The static pages (launch.html, offline.html) carry their words in every language: the one this device chose
    // (cookie bp_lang, multilingual module) shows, before the first paint (base.css / veil.css hide the others).
    if (html.hasAttribute && html.hasAttribute("data-lang-from-cookie")) {
      var chosen = /(?:^|;\s*)bp_lang=(en|hi|gu)(?:;|$)/.exec(doc.cookie || "");
      if (chosen) html.setAttribute("lang", chosen[1]);
    }

    // Larger text (release plan S7c): this phone's choice (My Hub, or the bell's sheet for a visitor), before the
    // first paint. tokens.css makes the type sizes larger for data-text-size="large" and "larger".
    function textSize() {
      var v = read("localStorage", TEXT_KEY);
      return TEXT_SIZES[v] ? v : "normal";
    }
    function paintText() {
      var v = textSize();
      html.setAttribute("data-text-size", v);
      return v;
    }
    paintText();

    // The app is on this device (public/js/pwa.js): shell.css hides the ways to install it.
    if (read("localStorage", "bp_app_installed") === "1") html.setAttribute("data-app-installed", "");

    var meta = doc.querySelector('meta[name="bp-theme-switch"]');
    var switchOn = Boolean(meta && meta.getAttribute("content") === "1");
    var asked = /[?&]theme=(day|night|auto)\b/.exec(win.location.search || "");
    if (asked) write("sessionStorage", SESSION_KEY, asked[1]);

    function current() {
      return resolve({
        now: Date.now(),
        session: read("sessionStorage", SESSION_KEY),
        choice: read("localStorage", CHOICE_KEY),
        switchOn: switchOn
      });
    }

    var last = null;

    // <html> and <body> (today's style sheets read body.dark too), the old class, and the colour of the browser's
    // own controls (scroll bars, date pickers).
    function paint(theme) {
      var els = [html, doc.body];
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (!el) continue;
        el.setAttribute("data-theme", theme);
        if (theme === "dark") el.classList.add("dark");
        else el.classList.remove("dark");
      }
      if (html.style) html.style.colorScheme = theme;
    }

    function apply() {
      var r = current();
      paint(r.theme);
      html.setAttribute("data-theme-mode", r.mode);
      var bar = doc.querySelector('meta[name="theme-color"]');
      if (bar) bar.setAttribute("content", THEME_COLOR[r.theme]);
      win.clearTimeout(timer);
      if (r.mode === "auto") {
        var wait = nextChange(Date.now()) - Date.now() + 1000;
        timer = win.setTimeout(apply, Math.max(1000, Math.min(wait, 2147483000)));
      }
      if (typeof win.CustomEvent === "function" && win.dispatchEvent) {
        win.dispatchEvent(new win.CustomEvent("bp:themechange", { detail: r }));
        // The studio's canvases listen for the old name.
        if (r.theme !== last) win.dispatchEvent(new win.CustomEvent("themechange", { detail: { isDark: r.theme === "dark" } }));
      }
      last = r.theme;
      return r;
    }

    win.BPTheme = {
      switchOn: switchOn,
      current: current,
      // A tester's pick (development site only); production stays on Auto.
      set: function (mode) {
        if (switchOn && MODES[mode]) {
          write("localStorage", CHOICE_KEY, mode === "auto" ? null : mode);
          write("sessionStorage", SESSION_KEY, null);
        }
        return apply();
      },
      textSize: textSize,
      setTextSize: function (size) {
        write("localStorage", TEXT_KEY, TEXT_SIZES[size] && size !== "normal" ? size : null);
        return paintText();
      }
    };

    // The studio's theme button calls these (through the click handler below). Where switching is not allowed they
    // change nothing, and the button is hidden (public/css/live-stream-studio.css reads data-theme-switch).
    win.applyTheme = function (isDark, opts) {
      if (switchOn && opts && opts.remember) return win.BPTheme.set(isDark ? "night" : "day");
      return apply();
    };
    var lastToggle = 0;
    win.toggleTheme = function (e) {
      if (e && e.preventDefault) e.preventDefault();
      // One click can reach two handlers (an onclick attribute and a listener): it toggles once.
      var now = Date.now();
      if (now - lastToggle < 250) return current();
      lastToggle = now;
      if (!switchOn) return apply();
      return win.BPTheme.set(current().theme === "dark" ? "day" : "night");
    };
    html.setAttribute("data-theme-switch", switchOn ? "on" : "off");
    // The studio's theme button (shown only where switching is allowed).
    if (doc.addEventListener) {
      doc.addEventListener("click", function (e) {
        var t = e.target && e.target.closest ? e.target.closest(OLD_TOGGLES) : null;
        if (t && !t.hasAttribute("onclick")) win.toggleTheme(e);
      });
    }

    apply();
    if (doc.addEventListener) {
      doc.addEventListener("visibilitychange", function () {
        if (doc.visibilityState === "visible") apply();
      });
      // <body> did not exist yet when this ran in <head>.
      doc.addEventListener("DOMContentLoaded", function () {
        paint(current().theme);
      });
    }
  }

  return {
    sunTimes: sunTimes,
    isNight: isNight,
    nextChange: nextChange,
    resolve: resolve,
    veilIncoming: veilIncoming,
    boot: boot,
    THEME_COLOR: THEME_COLOR
  };
});
