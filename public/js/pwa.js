// ============================================================
// PWA Install Handler — Bhajan Planner
// Registers the service worker, intercepts the install prompt,
// shows our own install prompt, handles iOS separately
// ============================================================

(function () {
  "use strict";

  // ── Service Worker Registration ─────────────────────────────
  const pwaVariant = document.querySelector('meta[name="bp-pwa-variant"]')?.content;
  const isDevPwa = pwaVariant === "development";
  const appDisplayName = isDevPwa ? "Bhajan Planner DEV" : "Bhajan Planner";
  const serviceWorkerUrl = isDevPwa ? "/sw.js?variant=dev" : "/sw.js";

  // The page's language (multilingual module: public/js/ui/i18n.js, loaded in <head>).
  const i18n = window.BPI18n || { t: (key) => key, rich: (key) => key };

  let swRegistrationPromise = null;

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return Promise.resolve(null);
    if (!swRegistrationPromise) {
      swRegistrationPromise = navigator.serviceWorker
        .register(serviceWorkerUrl, { updateViaCache: "none" })
        .then((reg) => {
          setInterval(() => reg.update(), 60 * 60 * 1000);
          return reg;
        })
        .catch((err) => {
          console.error("[PWA] SW registration failed:", err);
          return null;
        });
    }
    return swRegistrationPromise;
  }

  // The page registers its worker after it has loaded, so the worker's install and precache
  // downloads never compete with the page's own requests. Push code that needs the worker sooner
  // goes through BPWaitForServiceWorker, which registers at once.
  function registerWhenLoaded() {
    if (document.readyState === "complete") registerServiceWorker();
    else window.addEventListener("load", registerServiceWorker, { once: true });
  }

  window.BPWaitForServiceWorker = function (timeoutMs) {
    if (!("serviceWorker" in navigator)) {
      return Promise.reject(new Error("Service Worker not supported"));
    }
    registerServiceWorker();
    const waitMs = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : 8000;
    return Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Service Worker ready timed out")), waitMs)
      )
    ]);
  };

  // ── Already on this device? ─────────────────────────────────
  // The installed app and the browser share this note, and the browser then stops offering the app (ui/theme-init.js
  // reads it before the first paint; shell.css hides the offers).
  function noteInstalled(on) {
    try {
      if (on) localStorage.setItem("bp_app_installed", "1");
      else localStorage.removeItem("bp_app_installed");
    } catch (_) {}
    document.documentElement.toggleAttribute("data-app-installed", on);
  }

  function isStandalone() {
    return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  }

  // ── Guard: the installed app never offers itself ────────────
  if (isStandalone()) {
    noteInstalled(true);
    registerWhenLoaded();
    return;
  }

  registerWhenLoaded();

  // ── Constants ───────────────────────────────────────────────
  const DISMISS_KEY = "pwa-install-dismissed";
  const DISMISS_DAYS = 7;

  // The browser's own install question, kept until someone taps Install.
  let deferredPrompt = null;

  // ── Helpers ─────────────────────────────────────────────────
  function wasDismissedRecently() {
    const ts = localStorage.getItem(DISMISS_KEY);
    if (!ts) return false;
    const daysSince = (Date.now() - parseInt(ts, 10)) / (1000 * 60 * 60 * 24);
    return daysSince < DISMISS_DAYS;
  }

  function rememberDismissal() {
    try {
      localStorage.setItem(DISMISS_KEY, Date.now().toString());
    } catch (_) {}
  }

  function isIOS() {
    // An iPad says it is a Mac.
    const iPad = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
    return (/iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream) || iPad;
  }

  // ── The card ────────────────────────────────────────────────
  // In the app shell it is a sheet (<dialog>, views/partials/shell-prompts.ejs); on the other pages it is the old
  // overlay (views/layouts/main.ejs). Both keep the same ids.
  let closingInCode = false;

  function promptEl() {
    return document.getElementById("pwaInstallOverlay");
  }

  function isSheet(el) {
    return !!el && el.tagName === "DIALOG";
  }

  // The button where the browser can install from it, the steps to follow where it cannot (yet).
  function fillCard() {
    const ios = isIOS();
    const iosEl = document.getElementById("pwaIosInstructions");
    const manualEl = document.getElementById("pwaManualInstructions");
    const manualText = document.getElementById("pwaManualInstructionsText");
    const installBtn = document.getElementById("pwaBtnInstall");
    const canAsk = Boolean(deferredPrompt) && !ios;
    if (iosEl) iosEl.hidden = !ios;
    if (manualEl) manualEl.hidden = ios || canAsk;
    if (installBtn) installBtn.style.display = canAsk ? "" : "none";
    const isInsecure =
      !window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1";
    if (isInsecure && manualText) {
      manualText.innerHTML = i18n.rich("js.pwa.cannotInstall");
    }
  }

  function openCard() {
    const el = promptEl();
    if (!el) return;
    fillCard();
    if (!isSheet(el)) {
      el.classList.add("show");
      return;
    }
    if (el.open) return;
    if (window.BPUI && typeof window.BPUI.openSheet === "function") window.BPUI.openSheet(el);
    else if (typeof el.showModal === "function") el.showModal();
  }

  function hideBanner() {
    const overlay = promptEl();
    if (!overlay) return;
    if (!isSheet(overlay)) {
      overlay.classList.remove("show");
      return;
    }
    if (!overlay.open) return;
    closingInCode = true;
    if (window.BPUI && typeof window.BPUI.closeSheet === "function") window.BPUI.closeSheet(overlay);
    else overlay.close();
  }

  // ── The app offers itself ───────────────────────────────────
  // On a phone or tablet the card opens by itself on the first visit, right after the language and before "What is
  // new" (prompts.js asks wantsTurn). "Not now" keeps it away for a week. A computer has the option in the rail.
  function wantsTurn() {
    return (
      window.matchMedia("(pointer: coarse)").matches &&
      Boolean(promptEl()) &&
      !wasDismissedRecently() &&
      !document.documentElement.hasAttribute("data-app-installed")
    );
  }

  window.BPInstall = { wantsTurn };

  let offerTimer = null;

  function offer() {
    clearTimeout(offerTimer);
    if (!wantsTurn()) return;
    // Longer where the browser may still get ready to install.
    const delay = deferredPrompt || isIOS() ? 600 : 2500;
    offerTimer = setTimeout(() => {
      if (!wantsTurn()) return;
      const language = document.getElementById("langPromptOverlay");
      if (language && language.open) {
        language.addEventListener("close", offer, { once: true });
        return;
      }
      // Only on Home, and never over another sheet (ui/prompts.js).
      if (window.BPInterstitial && window.BPInterstitial.claim("install")) openCard();
    }, delay);
  }

  // ── Install, from any button ────────────────────────────────
  async function askBrowser() {
    const question = deferredPrompt;
    if (!question || isIOS()) return false;
    deferredPrompt = null;
    try {
      question.prompt();
      const choice = await question.userChoice;
      if (choice && choice.outcome === "dismissed") rememberDismissal();
    } catch (_) {
      return false; // it would not ask: the card tells how
    }
    hideBanner();
    return true;
  }

  // Home's strip and the rail (data-action="install-app"), and the card's own button.
  window.triggerPwaInstall = function () {
    if (isStandalone()) {
      const note = i18n.t("js.pwa.already", { app: appDisplayName });
      if (window.BPUI && typeof window.BPUI.toast === "function") window.BPUI.toast(note);
      else alert(note);
      return;
    }
    askBrowser().then((asked) => {
      if (!asked) openCard();
    });
  };

  // ── The browser is ready to install (Chrome, Edge, Samsung Internet) ──
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    noteInstalled(false); // not on this device (any more)
    const card = promptEl();
    if (card && (card.open || card.classList.contains("show"))) fillCard();
    else offer();
  });

  if (document.readyState === "complete") offer();
  else window.addEventListener("load", offer, { once: true });

  // ── Wire up the buttons on DOM ready ────────────────────────
  document.addEventListener("DOMContentLoaded", () => {
    const installBtn = document.getElementById("pwaBtnInstall");
    const dismissBtn = document.getElementById("pwaBtnDismiss");
    const closeBtn = document.getElementById("pwaBannerClose");

    if (window.BPUI && typeof window.BPUI.on === "function") {
      window.BPUI.on("install-app", () => window.triggerPwaInstall());
    }

    installBtn?.addEventListener("click", () => window.triggerPwaInstall());

    function dismiss() {
      rememberDismissal();
      hideBanner();
    }
    dismissBtn?.addEventListener("click", dismiss);
    closeBtn?.addEventListener("click", dismiss);

    const overlay = promptEl();
    if (isSheet(overlay)) {
      // Closed by the grabber, Escape or a tap outside: the same as "Not now".
      overlay.addEventListener("close", () => {
        if (closingInCode) closingInCode = false;
        else rememberDismissal();
      });
    } else {
      overlay?.addEventListener("click", (e) => {
        if (e.target === overlay) dismiss();
      });
    }
  });

  // ── Track successful install ────────────────────────────────
  window.addEventListener("appinstalled", () => {
    noteInstalled(true);
    hideBanner();
    deferredPrompt = null;
  });
})();
