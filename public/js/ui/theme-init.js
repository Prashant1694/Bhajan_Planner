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
  var MODES = { day: true, night: true, auto: true };
  // The browser bar colour per mode: the page's own background, so the phone's status bar runs into the app bar;
  // the same values as --sd-theme-color in public/css/sandhya/tokens.css.
  var THEME_COLOR = { light: "#f7f3fe", dark: "#0b0c1d" };
  // Today's pages' theme toggles (hidden where switching is not allowed: public/css/legacy-bridge.css).
  var OLD_TOGGLES = "#topbarThemeToggle, #themeToggle, #themeToggleBtn, .theme-toggle, .admin-theme-toggle-btn, .floating-theme-toggle";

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
      }
    };

    // Today's pages call these (the admin top bar's toggle, Home). Where switching is not allowed they change
    // nothing, and the old toggles are hidden (public/css/legacy-bridge.css reads data-theme-switch).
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
    // Today's toggle buttons, also those in pages mounted later (shown only where switching is allowed).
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

  return { sunTimes: sunTimes, isNight: isNight, nextChange: nextChange, resolve: resolve, boot: boot, THEME_COLOR: THEME_COLOR };
});
