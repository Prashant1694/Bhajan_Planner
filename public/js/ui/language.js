/* The language switch and the first-visit language prompt (multilingual module L1).

   - Every switch (views/partials/language-switch.ejs) works as a plain form; here a tap on a language switches at
     once: the choice is saved (POST /api/language: this device's cookie, and the account of a signed-in singer),
     then the page opens again in the new language under the loading veil. If it cannot be saved, the switch goes
     back to the language the page is in and a short message says so.
   - The language prompt (views/partials/shell-prompts.ejs, #langPromptOverlay): once on each device that has never
     chosen, on Home, as the session's one prompt (BPInterstitial). Its title is in all three languages. Closing it
     in any way counts as answered; the switch in My Hub and on the sign-in page stays.
   window.BPLanguage.switchTo(lang) for other scripts. */
(function () {
  "use strict";

  var ASKED_KEY = "bp_language_asked";
  var COOKIE = "bp_lang";

  function current() {
    return (window.BPI18n && window.BPI18n.lang) || document.documentElement.lang || "en";
  }

  function t(key) {
    return window.BPI18n ? window.BPI18n.t(key) : key;
  }

  function csrfToken() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function remember() {
    try {
      window.localStorage.setItem(ASKED_KEY, "1");
    } catch (_) {
      /* storage blocked: the prompt may ask again another day */
    }
  }

  function asked() {
    if (document.cookie.split(/;\s*/).some(function (c) { return c.indexOf(COOKIE + "=") === 0; })) return true;
    try {
      return window.localStorage.getItem(ASKED_KEY) === "1";
    } catch (_) {
      return true;
    }
  }

  // Every switch on the page shows the page's language again (after a switch that failed).
  function resetSwitches() {
    var lang = current();
    document.querySelectorAll('[data-language-switch] input[name="lang"]').forEach(function (input) {
      input.checked = input.value === lang;
    });
  }

  var busy = false;

  // The choice, saved: this device's cookie, and the account of a signed-in singer.
  function save(lang) {
    return fetch("/api/language", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
      body: JSON.stringify({ lang: lang })
    }).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return true;
    });
  }

  function switchTo(lang) {
    remember();
    if (!lang || lang === current() || busy) return Promise.resolve(false);
    busy = true;
    if (window.BPVeil && typeof window.BPVeil.leave === "function") window.BPVeil.leave();
    return save(lang)
      .then(function () {
        window.location.reload();
        return true;
      })
      .catch(function () {
        busy = false;
        if (window.BPVeil && typeof window.BPVeil.stay === "function") window.BPVeil.stay();
        resetSwitches();
        if (window.BPUI && typeof window.BPUI.toast === "function") window.BPUI.toast(t("common.language.failed"));
        return false;
      });
  }

  document.addEventListener("change", function (event) {
    var input = event.target;
    if (!input || input.name !== "lang" || !input.closest || !input.closest("[data-language-switch]")) return;
    switchTo(input.value);
  });

  // The prompt's buttons and a switch's own button, if a browser sends the form before the script could act.
  document.addEventListener("submit", function (event) {
    var form = event.target;
    if (!form || !form.matches || !form.matches("[data-language-switch], [data-language-choose]")) return;
    var chosen = event.submitter && event.submitter.name === "lang" ? event.submitter.value : null;
    if (!chosen) {
      var checked = form.querySelector('input[name="lang"]:checked');
      chosen = checked ? checked.value : null;
    }
    event.preventDefault();
    var sheet = form.closest("dialog");
    if (chosen === current() || !chosen) {
      remember();
      if (sheet && window.BPUI) window.BPUI.closeSheet(sheet);
      // The language the page is already in (the phone's own, say): kept as the choice, no reload needed.
      if (chosen) save(chosen).catch(function () {});
      return;
    }
    switchTo(chosen);
  });

  function initPrompt() {
    var sheet = document.getElementById("langPromptOverlay");
    if (!sheet || sheet.tagName !== "DIALOG" || !window.BPUI || !window.BPInterstitial || asked()) return;
    sheet.addEventListener("close", remember);
    window.setTimeout(function () {
      if (asked() || !window.BPInterstitial.claim("language")) return;
      window.BPUI.openSheet(sheet);
    }, 300);
  }

  function init() {
    initPrompt();
  }

  // From here on a tap switches, so the switches' own buttons go (the CSS hides them on a marked page).
  document.documentElement.setAttribute("data-lang-js", "");

  window.BPLanguage = { switchTo: switchTo };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
