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

  // ── Guard: don't show install banner if already installed as standalone ──
  if (
    window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true
  ) {
    registerWhenLoaded();
    window.BPWirePwaButtons = function () {
      const btn = document.getElementById("footerPwaInstallBtn");
      if (!btn) return;
      btn.innerHTML =
        '<span style="display:inline-flex; align-items:center; gap:5px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> Installed on Device</span>';
      btn.classList.add("installed");
      btn.disabled = true;
    };
    return;
  }

  registerWhenLoaded();

  // ── Constants ───────────────────────────────────────────────
  const DISMISS_KEY = "pwa-install-dismissed";
  const DISMISS_DAYS = 7;
  const BANNER_DELAY = 2500;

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
    return /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  }

  // ── The prompt ──────────────────────────────────────────────
  // In the app shell it is a sheet (<dialog>, views/partials/shell-prompts.ejs); on the other pages it is the old
  // overlay (views/layouts/main.ejs). Both keep the same ids.
  let closingInCode = false;

  function promptEl() {
    return document.getElementById("pwaInstallOverlay");
  }

  function isSheet(el) {
    return !!el && el.tagName === "DIALOG";
  }

  function openPrompt(el) {
    if (!isSheet(el)) {
      el.classList.add("show");
      return;
    }
    if (window.BPUI && typeof window.BPUI.openSheet === "function") window.BPUI.openSheet(el);
    else if (!el.open && typeof el.showModal === "function") el.showModal();
  }

  // How to add it by hand, where the browser cannot install it from a button.
  function showManualHow() {
    const manualEl = document.getElementById("pwaManualInstructions");
    const manualText = document.getElementById("pwaManualInstructionsText");
    if (!manualEl) return;
    manualEl.style.display = "block";
    const isInsecure =
      !window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1";
    if (isInsecure && manualText) {
      manualText.innerHTML =
        "Your browser cannot install the app from this address. Open its menu (&vellip;) and choose <strong>Add to Home screen</strong>.";
    }
  }

  // A full-screen install prompt must never cover the live studio console in the middle of a session.
  function isInstallPromptSuppressed() {
    return /^\/admin\/live-stream(\/|$)/.test(window.location.pathname || "");
  }

  // auto: shown by the app on its own (not after a tap on an install button). It then takes the
  // session's one prompt (BPInterstitial: public/js/ui/prompts.js in the app shell) and is never shown on a desktop.
  function showBanner(customDelay, auto) {
    const overlay = promptEl();
    if (!overlay || isInstallPromptSuppressed()) return;
    if (auto && !(window.matchMedia && window.matchMedia("(pointer: coarse)").matches)) return;

    if (isIOS()) {
      const iosEl = document.getElementById("pwaIosInstructions");
      const installBtn = document.getElementById("pwaBtnInstall");
      if (iosEl) iosEl.style.display = "block";
      if (installBtn) installBtn.style.display = "none";
    } else if (!deferredPrompt) {
      showManualHow();
    }

    const delay = typeof customDelay === "number" ? customDelay : BANNER_DELAY;
    setTimeout(() => {
      if (isInstallPromptSuppressed()) return;
      if (auto && (!window.BPInterstitial || !window.BPInterstitial.claim("install"))) return;
      openPrompt(overlay);
    }, delay);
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

  // ── Global trigger for manual install buttons (e.g. footer) ─
  window.triggerPwaInstall = function () {
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true;

    if (isStandalone) {
      const note = `${appDisplayName} is already on this device.`;
      if (window.BPUI && typeof window.BPUI.toast === "function") window.BPUI.toast(note);
      else alert(note);
      return;
    }

    if (deferredPrompt) {
      deferredPrompt.prompt();
      deferredPrompt.userChoice.then((choice) => {
        deferredPrompt = null;
        if (choice && choice.outcome === "dismissed") rememberDismissal();
        hideBanner();
      });
    } else {
      showBanner(0);
      if (!isIOS()) showManualHow();
    }
  };

  // ── Wire up footer install button if present (idempotent across dynamic mounts) ──
  function wireFooterInstallBtn() {
    const btn = document.getElementById("footerPwaInstallBtn");
    if (!btn) return;

    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true;

    if (isStandalone) {
      btn.innerHTML =
        '<span style="display:inline-flex; align-items:center; gap:5px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> Installed on Device</span>';
      btn.classList.add("installed");
      btn.disabled = true;
      return;
    }

    if (btn.dataset.pwaBound === "1") return;
    btn.dataset.pwaBound = "1";

    if (isIOS()) {
      btn.innerHTML =
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg> Install on iPhone / iPad';
    } else {
      btn.innerHTML =
        `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Install ${appDisplayName} App`;
    }

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      window.triggerPwaInstall();
    });
  }

  window.BPWirePwaButtons = wireFooterInstallBtn;

  // ── Intercept Chrome / Edge install prompt ──────────────────
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;

    if (!wasDismissedRecently()) {
      showBanner(undefined, true);
    }
  });

  // ── Wire up banner buttons on DOM ready ─────────────────────
  document.addEventListener("DOMContentLoaded", () => {
    const installBtn = document.getElementById("pwaBtnInstall");
    const dismissBtn = document.getElementById("pwaBtnDismiss");
    const closeBtn = document.getElementById("pwaBannerClose");

    wireFooterInstallBtn();

    installBtn?.addEventListener("click", async () => {
      if (!deferredPrompt) {
        showBanner(0);
        showManualHow();
        return;
      }
      deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      deferredPrompt = null;
      if (choice && choice.outcome === "dismissed") rememberDismissal();
      hideBanner();
    });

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

    if (isIOS() && !wasDismissedRecently()) {
      setTimeout(() => showBanner(undefined, true), 4000);
    }
  });

  // ── Track successful install ────────────────────────────────
  window.addEventListener("appinstalled", () => {
    hideBanner();
    deferredPrompt = null;
    const btn = document.getElementById("footerPwaInstallBtn");
    if (btn) {
      btn.innerHTML =
        '<span style="display:inline-flex; align-items:center; gap:5px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> Installed on Device</span>';
      btn.disabled = true;
    }
  });
})();
