/* The What's New prompt and the one-prompt-per-session rule (views/partials/whats-new-modal.ejs): its inline script
   moved to a file as it was (redesign R6.1: no inline script anywhere). */
// One prompt per browser session (What's New, the notification prompt or the install prompt), and
// only on the home page someone opened themselves: never over a shared link (e.g. /plan-view),
// never on admin or sign-in pages. pwa.js and notifications.js ask before showing theirs.
window.BPInterstitial = window.BPInterstitial || (function () {
  var KEY = "bp_interstitial_shown";
  return {
    claim: function (name) {
      try {
        if ((window.location.pathname || "/") !== "/") return false;
        var shown = sessionStorage.getItem(KEY);
        if (shown && shown !== name) return false;
        sessionStorage.setItem(KEY, name);
        return true;
      } catch (_) {
        return false;
      }
    }
  };
})();

(function() {
  const path = window.location.pathname || "/";
  if (/^\/(admin|forgot-password|singer\/login)/.test(path)) {
    return;
  }

  const POPUP_STORAGE_KEY = "bp_update_popup_2026_10_03";

  // Check if user already saw today's update popup
  try {
    if (localStorage.getItem(POPUP_STORAGE_KEY) === "true") {
      return;
    }
  } catch (_) {
    return;
  }

  function dismissPopup(callback) {
    try {
      localStorage.setItem(POPUP_STORAGE_KEY, "true");
    } catch (_) {}

    const overlay = document.getElementById("whatsNewOverlay");
    const card = document.getElementById("whatsNewCard");
    if (!overlay || !card) {
      if (callback) callback();
      return;
    }

    overlay.style.opacity = "0";
    card.style.transform = "scale(0.92) translateY(15px)";
    setTimeout(function() {
      overlay.style.display = "none";
      try {
        window.dispatchEvent(new CustomEvent("bp:whatsnew-dismissed"));
      } catch (_) {}
      if (callback) callback();
    }, 280);
  }

  function openPopup() {
    const overlay = document.getElementById("whatsNewOverlay");
    const card = document.getElementById("whatsNewCard");
    if (!overlay || !card) return;
    if (!window.BPInterstitial.claim("whats-new")) return;

    overlay.style.display = "flex";
    setTimeout(function() {
      overlay.style.opacity = "1";
      card.style.transform = "scale(1) translateY(0)";
    }, 20);
  }

  function initWhatsNew() {
    setTimeout(openPopup, 500);

    const closeBtn = document.getElementById("whatsNewCloseBtn");
    const dismissBtn = document.getElementById("whatsNewDismissBtn");
    const hubBtn = document.getElementById("whatsNewHubBtn");
    const overlay = document.getElementById("whatsNewOverlay");

    if (closeBtn) closeBtn.addEventListener("click", function() { dismissPopup(); });
    if (dismissBtn) dismissBtn.addEventListener("click", function() { dismissPopup(); });

    if (hubBtn) {
      hubBtn.addEventListener("click", function(e) {
        e.preventDefault();
        const targetUrl = hubBtn.getAttribute("href");
        dismissPopup(function() {
          if (window.AppShell && typeof window.AppShell.switchTab === "function") {
            window.AppShell.switchTab("hub");
          } else {
            window.location.href = targetUrl;
          }
        });
      });
    }

    if (overlay) {
      overlay.addEventListener("click", function(e) {
        if (e.target === overlay) {
          dismissPopup();
        }
      });
    }

    document.addEventListener("keydown", function(e) {
      if (e.key === "Escape" && overlay && overlay.style.display === "flex") {
        dismissPopup();
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initWhatsNew);
  } else {
    initWhatsNew();
  }
})();
