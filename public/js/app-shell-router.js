// ============================================================================
// Single-DOM Native App Shell Router — Bhajan Planner (Enterprise v6.0)
// Zero iframes. Instant 0ms cached tab switching, slide-over detail sheet,
// deterministic pixel-accurate scroll & history restoration, and persistent
// WebAudio Tanpura + Session Audio across every route transition.
// ============================================================================

(function () {
  "use strict";

  if ("scrollRestoration" in window.history) {
    window.history.scrollRestoration = "manual";
  }

  const ASSET_VERSION = "6.13";
  const TAB_KEYS = ["home", "bank", "singer", "plan", "hub"];
  const TAB_DEFAULTS = {
    home: "/",
    bank: "/master-bank",
    singer: "/submit-form",
    plan: "/plan-view",
    hub: "/singer/hub"
  };

  // The page's language (multilingual module): public/js/ui/i18n.js, loaded in <head> before any page script.
  const i18n = window.BPI18n || { t: (key) => key };

  // The app bar's title for each tab (redesign R1.2: it takes the organisation's place once a page scrolls).
  const TAB_LABELS = {
    home: i18n.t("common.tab.home"),
    bank: i18n.t("common.tab.bank"),
    singer: i18n.t("common.tab.singer"),
    plan: i18n.t("common.tab.plan"),
    hub: i18n.t("common.tab.hub")
  };
  const DETAILS = i18n.t("common.details");

  const GLOBAL_SHELL_SCRIPTS = new Set([
    "ui.js",
    "now-playing.js",
    "theme-init.js",
    "haptics.js",
    "script.js",
    "pwa.js",
    "notifications.js",
    "tanpura.js",
    "session-audio-player.js",
    "live-stream-player.js",
    "app-shell-router.js"
  ]);

  const loadedStylesheets = new Set();
  const loadedExternalScripts = new Set();

  // Seed already-present <link rel="stylesheet"> tags
  document.querySelectorAll('link[rel="stylesheet"]').forEach((link) => {
    const href = link.getAttribute("href");
    if (href) loadedStylesheets.add(cleanAssetPath(href));
  });

  // Per-tab persistent state
  const paneState = {};
  TAB_KEYS.forEach((k) => {
    paneState[k] = {
      loaded: false,
      stale: false,
      url: TAB_DEFAULTS[k],
      title: TAB_LABELS[k],
      scrollTop: 0
    };
  });

  let activeTab = "home";
  let detailOpen = false;
  // Whether a singer is signed in here: the app bar's avatar says so when the app opens (it leads to My Hub), then
  // every sign-in (onAuthChange), and the server when it answers with the sign-in page.
  let signedIn = Boolean(document.querySelector('#shellSingerPill[data-nav-tab="hub"]'));
  let currentDetailUrl = null;
  let currentDetailTitle = "";
  let historySeq = 1;
  // Increase with every tab switch and every details page opened (see their checks after each wait).
  let tabNavSeq = 0;
  let detailNavSeq = 0;
  let paneAbort = null;
  let detailAbort = null;
  let progressTimer = null;
  let reportCheckDone = false;
  let cachedReportUnread = false;

  // ── High-Performance In-Memory Fragment Cache ────────────────────────────
  const fragmentCache = new Map();
  const MAX_CACHE_SIZE = 36;
  const inFlightPrefetches = new Map();

  // ── Utility Helpers ──────────────────────────────────────────────────────
  function cleanAssetPath(href) {
    try {
      const u = new URL(href, window.location.origin);
      return u.pathname;
    } catch (_) {
      return String(href || "").split("?")[0];
    }
  }

  function normalizeInternalUrl(rawUrl) {
    try {
      const u = new URL(rawUrl || "/", window.location.origin);
      // /my-hub and /singer/hub render the same page: one URL, so the Hub tab is cached once.
      if (u.pathname === "/my-hub") u.pathname = "/singer/hub";
      u.searchParams.delete("_embed");
      u.searchParams.delete("embed");
      u.searchParams.delete("_fragment");
      const qs = u.searchParams.toString();
      return u.pathname + (qs ? "?" + qs : "") + (u.hash || "");
    } catch (_) {
      return rawUrl || "/";
    }
  }

  function stripHash(url) {
    const idx = url.indexOf("#");
    return idx >= 0 ? url.slice(0, idx) : url;
  }

  function extractPathname(url) {
    try {
      return new URL(url, window.location.origin).pathname;
    } catch (_) {
      return String(url || "/").split("?")[0].split("#")[0];
    }
  }

  function isBypassPath(pathname) {
    const p = pathname.toLowerCase();
    return (
      p === "/admin" ||
      p.startsWith("/admin/") ||
      p === "/admin-login" ||
      p.startsWith("/forgot-password") ||
      p === "/logout" ||
      p === "/singer/logout" ||
      p === "/plan-view/session.ics" ||
      p === "/plan-view/pdf" ||
      /\.(ics|pdf|csv|xlsx|xls|sqlite)$/i.test(p) ||
      p.startsWith("/api/") ||
      p.startsWith("/sheets/") ||
      p.startsWith("/audio/")
    );
  }

  function isDetailRoute(pathname) {
    const p = pathname.toLowerCase();
    return (
      p.startsWith("/bhajan/") ||
      p === "/database" ||
      p === "/bulletins" ||
      p.startsWith("/bulletins/") ||
      p === "/my-reports" ||
      p === "/my-activity" ||
      p === "/about" ||
      p === "/privacy" ||
      p === "/notification-settings" ||
      p === "/singer-dictionary"
    );
  }

  function mapPathToTab(pathname) {
    const p = (pathname || "/").toLowerCase();
    if (p === "/" || p === "") return "home";
    if (
      p.startsWith("/submit-form") ||
      p === "/singer-dictionary"
    ) {
      return "singer";
    }
    if (p.startsWith("/master-bank") || p.startsWith("/bhajan/")) {
      return "bank";
    }
    if (p.startsWith("/plan-view") || p === "/database") {
      return "plan";
    }
    if (
      p.startsWith("/my-hub") ||
      p.startsWith("/singer/") ||
      p === "/my-activity" ||
      p === "/about" ||
      p === "/privacy"
    ) {
      return "hub";
    }
    return "home";
  }

  function getCsrfToken() {
    return (
      window.csrfToken ||
      (document.querySelector('meta[name="csrf-token"]')
        ? document.querySelector('meta[name="csrf-token"]').getAttribute("content")
        : "")
    );
  }

  function setCsrfToken(token) {
    if (!token) return;
    window.csrfToken = token;
    const meta = document.querySelector('meta[name="csrf-token"]');
    if (meta) meta.setAttribute("content", token);
  }

  function getPaneEl(tabKey) {
    return document.getElementById("pane-" + tabKey);
  }

  // The sign-in page is an answer ("sign in first"), never a tab's own page.
  function isSignInPage(url) {
    return extractPathname(url || "/").toLowerCase() === "/singer/login";
  }

  // Someone signed in: a tab that shows the sign-in page is itself again, and loads its own page when it is next
  // shown. Its remembered address and the PIN pad on it both go: My Hub asked for the PIN at every tap after a sign-in
  // from a bhajan's page, for as long as the app stayed open (reported from an iPhone, 2026-12-26).
  function leaveSignInPages() {
    TAB_KEYS.forEach((k) => {
      const pane = getPaneEl(k);
      if (!isSignInPage(paneState[k].url) && !(pane && pane.querySelector(".sd-signin"))) return;
      Object.assign(paneState[k], { loaded: false, stale: false, url: TAB_DEFAULTS[k], title: TAB_LABELS[k], scrollTop: 0 });
      if (pane) pane.innerHTML = placeholderHtml(k);
    });
  }

  function getDetailSheetEl() {
    return document.getElementById("shellDetailSheet");
  }

  function getDetailBodyEl() {
    return document.getElementById("shellDetailBody");
  }

  // ── Top Progress Bar ─────────────────────────────────────────────────────
  function startProgress() {
    clearTimeout(progressTimer);
    const bar = document.getElementById("shellLoadBar");
    if (bar) {
      bar.classList.remove("is-done");
      bar.classList.add("is-loading");
    }
    progressTimer = setTimeout(finishProgress, 4000);
  }

  function finishProgress() {
    clearTimeout(progressTimer);
    const bar = document.getElementById("shellLoadBar");
    if (bar) {
      bar.classList.remove("is-loading");
      bar.classList.add("is-done");
      setTimeout(() => bar.classList.remove("is-done"), 240);
    }
  }

  // ── The loading veil (public/js/ui/veil.js) ─────────────────────────────
  // The launch screen's emblem and halo over the page area while a page comes, if the wait is long enough to notice,
  // fading into the page when it is in (the user, 2026-12-01). The app bar and the tab bar stay usable around it.
  function veilBegin(scopeEl) {
    return window.BPVeil && scopeEl ? window.BPVeil.begin(scopeEl) : null;
  }

  function veilEnd(token) {
    if (token && window.BPVeil) window.BPVeil.end(token);
  }

  // ── Stylesheet & External Script Loader ──────────────────────────────────
  function ensureStylesheet(hrefOrName) {
    if (!hrefOrName) return Promise.resolve();
    const fullHref = hrefOrName.startsWith("/") || hrefOrName.startsWith("http")
      ? hrefOrName
      : `/css/${hrefOrName}?v=${ASSET_VERSION}`;
    const cleanKey = cleanAssetPath(fullHref);

    if (loadedStylesheets.has(cleanKey)) {
      return Promise.resolve();
    }
    loadedStylesheets.add(cleanKey);

    return new Promise((resolve) => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = fullHref.includes("?") || fullHref.startsWith("http")
        ? fullHref
        : `${fullHref}?v=${ASSET_VERSION}`;

      const timer = setTimeout(resolve, 1200);
      link.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      link.onerror = () => {
        clearTimeout(timer);
        resolve();
      };
      insertPageStylesheet(link);
    });
  }

  // A page's stylesheet goes where a whole page load puts it: before Sandhya's sheets, which come last
  // (views/app-shell.ejs). Appended after them, the page's rules would beat Sandhya's, so a page would look
  // different reached in the app than after a reload (audit P5.2).
  function insertPageStylesheet(link) {
    const frame = document.querySelector('link[rel="stylesheet"][href*="/css/sandhya/tokens.css"]');
    if (frame && frame.parentNode) frame.parentNode.insertBefore(link, frame);
    else document.head.appendChild(link);
  }

  function ensureExternalScript(srcOrName) {
    if (!srcOrName) return Promise.resolve();
    const fullSrc = srcOrName.startsWith("/") || srcOrName.startsWith("http")
      ? srcOrName
      : `/js/${srcOrName}?v=${ASSET_VERSION}`;
    const cleanKey = cleanAssetPath(fullSrc);
    const baseName = cleanKey.split("/").pop();

    if (GLOBAL_SHELL_SCRIPTS.has(baseName) || loadedExternalScripts.has(cleanKey)) {
      return Promise.resolve();
    }
    loadedExternalScripts.add(cleanKey);

    return new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = fullSrc;
      const timer = setTimeout(resolve, 2000);
      s.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      s.onerror = () => {
        clearTimeout(timer);
        resolve();
      };
      document.body.appendChild(s);
    });
  }

  // ── UI State Synchronization (Zero-Jank Throttled Header & Capsule) ──────
  let scrollTicking = false;
  let lastScrolledElevation = null;

  function updateHeaderElevation() {
    const header = document.getElementById("shellTopHeader") || document.querySelector(".shell-top-header");
    if (!header) return;
    const activePane = document.querySelector(".shell-pane.active-pane");
    const paneScroll = activePane ? activePane.scrollTop : 0;
    const windowScroll = window.scrollY || document.documentElement.scrollTop || 0;
    const isScrolled = paneScroll > 8 || windowScroll > 8;

    if (isScrolled !== lastScrolledElevation) {
      lastScrolledElevation = isScrolled;
      header.classList.toggle("scrolled", isScrolled);
      header.classList.toggle("is-scrolled", isScrolled);
    }
  }

  function onThrottledScroll() {
    if (!scrollTicking) {
      scrollTicking = true;
      requestAnimationFrame(() => {
        updateHeaderElevation();
        scrollTicking = false;
      });
    }
  }

  // The tab bar, the Mark button and the rail say where the reader is (aria-current, which their style reads): the tab
  // stays marked under a detail page opened from it, as in a native tab bar; a rail entry with its own route (the
  // archives, the bulletins) is marked while that route shows, and then the tab is not.
  const NAV_INDICATORS = ".sd-tab[data-nav-tab], .sd-fab[data-nav-tab], .sd-rail__item[data-nav-tab], " +
    ".sd-rail__item[data-nav-route], .sd-shell-rail .sd-btn[data-nav-tab]";

  function syncNavIndicators(tabKey) {
    const currentPath = extractPathname(
      detailOpen && currentDetailUrl ? currentDetailUrl : paneState[tabKey]?.url || "/"
    );
    const items = Array.from(document.querySelectorAll(NAV_INDICATORS));
    const routeMatch = (el) => {
      const route = el.getAttribute("data-nav-route");
      return Boolean(route && (currentPath === route || currentPath.startsWith(route + "/")));
    };
    const onRoute = items.some((el) => routeMatch(el));
    items.forEach((el) => {
      const tab = el.getAttribute("data-nav-tab");
      const isMatch = el.hasAttribute("data-nav-route")
        ? routeMatch(el)
        : Boolean(tab && tab === tabKey && !(onRoute && el.classList.contains("sd-rail__item")));
      if (isMatch) el.setAttribute("aria-current", "page");
      else el.removeAttribute("aria-current");
    });
    updateHeaderElevation();
  }

  // Bind zero-lag throttled global listeners
  window.addEventListener("scroll", onThrottledScroll, { passive: true });
  // The panes scroll, not the window, and an element's scroll event does not bubble: the header shadow never
  // changed (audit P4.13).
  document.querySelectorAll(".shell-pane").forEach((pane) => {
    pane.addEventListener("scroll", onThrottledScroll, { passive: true });
  });
  window.addEventListener("hashchange", function () {
    syncNavIndicators(activeTab);
  });

  function syncContextualWidgets() {
    const effectiveUrl = detailOpen && currentDetailUrl
      ? currentDetailUrl
      : paneState[activeTab]?.url || TAB_DEFAULTS[activeTab];
    const pathname = extractPathname(effectiveUrl).toLowerCase();

    // Remove any duplicate Tanpura widget inadvertently rendered inside a pane or detail sheet
    const allWidgets = document.querySelectorAll("#tanpuraFloatingWidget");
    if (allWidgets.length > 1) {
      allWidgets.forEach((el) => {
        if (el.closest(".shell-pane, #shellDetailBody")) {
          el.remove();
        }
      });
    }

    // The now-playing bar: the tanpura waits there on pages about singing (public/js/ui/now-playing.js).
    if (window.BPNowPlaying && typeof window.BPNowPlaying.setContext === "function") {
      window.BPNowPlaying.setContext(pathname);
    }

    const headerTitle = document.getElementById("headerPageTitle");
    if (headerTitle) {
      headerTitle.textContent = TAB_LABELS[activeTab] || TAB_LABELS.home;
    }
  }

  function updateDocumentTitle(rawTitle) {
    if (!rawTitle) return;
    document.title = rawTitle;
  }

  function cleanDetailHeaderTitle(rawTitle) {
    if (!rawTitle) return DETAILS;
    return rawTitle.replace(/\s*\|\s*Bhajan Planner.*$/i, "").trim() || DETAILS;
  }

  function applyReportDots() {
    if (cachedReportUnread) {
      ["homeReportDot", "bankReportDot", "unreadReplyDot"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = "block";
      });
      return;
    }
    if (reportCheckDone) return;
    reportCheckDone = true;

    try {
      // Only a device that has sent a report can have a reply waiting, and once every ten
      // minutes is enough: the endpoint is rate-limited per IP, and a whole mandir on one Wi-Fi
      // shares that limit.
      const storedTickets = JSON.parse(localStorage.getItem("bp_my_report_tickets") || "[]");
      if (storedTickets.length === 0) return;
      const lastCheck = Number(sessionStorage.getItem("bp_report_check_at") || 0);
      if (Date.now() - lastCheck < 10 * 60 * 1000) {
        if (sessionStorage.getItem("bp_report_unread") === "1") {
          cachedReportUnread = true;
          ["homeReportDot", "bankReportDot", "unreadReplyDot"].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.style.display = "block";
          });
        }
        return;
      }
      sessionStorage.setItem("bp_report_check_at", String(Date.now()));
      const devId = localStorage.getItem("bp_device_id") || "";

      const p = [];
      p.push("tickets=" + encodeURIComponent(storedTickets.join(",")));
      if (devId) p.push("visitor_id=" + encodeURIComponent(devId));

      fetch("/api/reports/my-reports?" + p.join("&"))
        .then((r) => r.json())
        .then((data) => {
          sessionStorage.setItem("bp_report_unread", data && data.has_unread_reply ? "1" : "0");
          if (data && data.has_unread_reply) {
            cachedReportUnread = true;
            ["homeReportDot", "bankReportDot", "unreadReplyDot"].forEach((id) => {
              const el = document.getElementById(id);
              if (el) el.style.display = "block";
            });
          }
        })
        .catch(() => {});
    } catch (_) {}
  }

  // ── History Snapshot Management ──────────────────────────────────────────
  function getCurrentPaneScroll() {
    const pane = getPaneEl(activeTab);
    return pane ? pane.scrollTop : 0;
  }

  function getCurrentDetailScroll() {
    const body = getDetailBodyEl();
    return detailOpen && body ? body.scrollTop : 0;
  }

  // History like an app's (audit P4.5): every entry knows how far it is above the first one ("depth") and
  // which tab that first one is ("baseTab"). Leaving any tab but Home replaces the entry, so Back goes Home,
  // then out of the app; tapping Home goes back down to it instead of adding an entry.
  function historyDepth() {
    const st = window.history.state;
    return st && typeof st.depth === "number" ? st.depth : 0;
  }

  function historyBaseTab() {
    const st = window.history.state;
    return st && st.baseTab ? st.baseTab : activeTab;
  }

  function buildHistoryState(seqOverride, depthOverride) {
    const depth = typeof depthOverride === "number" ? depthOverride : historyDepth();
    return {
      __bpShell: true,
      seq: typeof seqOverride === "number" ? seqOverride : historySeq,
      depth,
      baseTab: depth === 0 ? activeTab : historyBaseTab(),
      tab: activeTab,
      tabUrl: paneState[activeTab]?.url || TAB_DEFAULTS[activeTab],
      detailUrl: detailOpen ? currentDetailUrl : null,
      paneScroll: paneState[activeTab]?.scrollTop || 0,
      detailScroll: getCurrentDetailScroll()
    };
  }

  function snapshotScrollToCurrentHistory() {
    const pane = getPaneEl(activeTab);
    if (pane && paneState[activeTab].loaded) {
      paneState[activeTab].scrollTop = pane.scrollTop;
    }
    const curState = window.history.state;
    const seq = curState && typeof curState.seq === "number" ? curState.seq : historySeq;
    const nextState = buildHistoryState(seq);
    const activeUrl = detailOpen && currentDetailUrl
      ? currentDetailUrl
      : paneState[activeTab]?.url || TAB_DEFAULTS[activeTab];
    try {
      window.history.replaceState(nextState, "", activeUrl);
    } catch (_) {}
    queueMicrotask(() => {
      if (typeof rememberEntry === "function") rememberEntry();
    });
  }

  function commitNavigationHistory(targetUrl, replace) {
    // (rememberEntry runs after the push / replace below)
    queueMicrotask(() => {
      if (typeof rememberEntry === "function") rememberEntry();
    });
    try {
      sessionStorage.setItem("bp_current_path", targetUrl);
      sessionStorage.setItem("bp_active_tab", activeTab);
    } catch (_) {}

    if (replace) {
      const seq =
        window.history.state && typeof window.history.state.seq === "number"
          ? window.history.state.seq
          : historySeq;
      try {
        window.history.replaceState(buildHistoryState(seq), "", targetUrl);
      } catch (_) {}
    } else {
      historySeq += 1;
      try {
        window.history.pushState(buildHistoryState(historySeq, historyDepth() + 1), "", targetUrl);
      } catch (_) {}
    }
  }

  // ── Updates (audit P4.5) ──────────────────────────────────────────────────
  // The build this shell page came from; the server sends its own with every answer.
  const BOOT_APP_VERSION = (document.querySelector('meta[name="bp-app-version"]') || {}).content || "";
  let updatePending = false;
  let updateToastShown = false;
  if ("serviceWorker" in navigator && navigator.serviceWorker.controller) {
    // A new service worker took over (a deploy): the next navigation loads the whole app again.
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      updatePending = true;
    });
  }

  // Live stream, a session recording, any audio element, or the tanpura: a reload would stop it.
  function audioPlaying() {
    try {
      if (window.LiveStreamPlayer && window.LiveStreamPlayer.getState().isPlaying) return true;
    } catch (_) {}
    try {
      if (window.BhajanTanpura && window.BhajanTanpura.getState().isPlaying) return true;
    } catch (_) {}
    // A session's recording plays from an audio element outside the page, which the check below missed
    // (release plan S4.9: an update reload stopped it mid-bhajan).
    try {
      if (window.SessionAudioPlayer && window.SessionAudioPlayer.getState().playing) return true;
    } catch (_) {}
    return Array.from(document.querySelectorAll("audio, video")).some((m) => !m.paused && !m.ended);
  }

  // Any answer from the server names its build (script.js passes each one on): another build means an update.
  function noteServerVersion(version) {
    if (BOOT_APP_VERSION && version && version !== BOOT_APP_VERSION) updatePending = true;
  }

  // With a new build waiting: open this address as a whole page (the new app), unless audio plays.
  function reloadForUpdate(url) {
    if (!updatePending) return false;
    if (audioPlaying()) {
      if (!updateToastShown) {
        updateToastShown = true;
        showShellToast(i18n.t("js.shell.updateReady"));
      }
      return false;
    }
    window.location.href = url;
    return true;
  }

  // ── Toast (a short message over the page, with an optional Retry) ──────────
  // One toast place for the whole app (public/js/ui/ui.js, redesign R1.4).
  function showShellToast(message, onRetry) {
    if (!window.BPUI || typeof window.BPUI.toast !== "function") return;
    window.BPUI.toast(message, typeof onRetry === "function" ? { action: { label: i18n.t("common.retry"), onClick: onRetry } } : { timeout: 4000 });
  }

  // ── Placeholders and the could-not-load card (redesign R1.4) ─────────────
  // A page-shaped placeholder while a tab's page loads, so the layout does not jump when it comes.
  function placeholderHtml(kind) {
    const sk = (cls) => `<div class="sd-skeleton ${cls}"></div>`;
    const rows = (n, cls) => Array.from({ length: n }, () => sk(cls)).join("");
    const chips = `<div class="sd-placeholder__chips">${rows(4, "sd-placeholder__chip")}</div>`;
    const parts = {
      home: sk("sd-placeholder__hero") + sk("sd-placeholder__card") + sk("sd-placeholder__line") + rows(2, "sd-placeholder__row"),
      bank: sk("sd-placeholder__title") + chips + rows(6, "sd-placeholder__row"),
      plan: sk("sd-placeholder__card") + rows(5, "sd-placeholder__row"),
      hub: sk("sd-placeholder__card") + sk("sd-placeholder__line") + rows(4, "sd-placeholder__row"),
      detail: sk("sd-placeholder__title") + sk("sd-placeholder__line") + sk("sd-placeholder__line sd-placeholder__line--short") + sk("sd-placeholder__card")
    };
    return `<div class="shell-skeleton-wrap sd-placeholder sd-chrome" aria-busy="true" aria-label="${i18n.t("common.loading")}">${parts[kind] || parts.detail}</div>`;
  }

  // In place of a page that could not be loaded, with Retry (data-action: no inline handler, R1.7).
  function offlineCardHtml(title, text) {
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    return `<div class="shell-offline-state sd-shell-offline sd-chrome"><div class="sd-card sd-empty">` +
      `<p class="sd-subheading">${esc(title)}</p><p class="sd-meta">${esc(text)}</p>` +
      `<button type="button" class="sd-btn sd-btn--primary sd-btn--sm" data-action="shell-refresh">${esc(i18n.t("common.retry"))}</button></div></div>`;
  }

  // A page shown from the copy kept on the phone (release plan S5): a line at its top says it is offline and from
  // when. The connection coming back loads the page again (lastLoadFailed).
  function showOfflineLine(container, stamp) {
    if (!container) return;
    const old = container.querySelector(":scope > .sd-offline-line");
    if (old) old.remove();
    const when = stamp && typeof i18n.date === "function" ? i18n.date(stamp, "weekdayShortDayMonth") : "";
    const time = when ? i18n.date(stamp, "time") : "";
    const line = document.createElement("p");
    line.className = "sd-offline-line";
    line.setAttribute("role", "status");
    line.dataset.testid = "offline-line";
    line.textContent = when ? i18n.t("js.shell.offlineAsOf", { time: time ? `${when}, ${time}` : when }) : i18n.t("js.shell.offline");
    container.prepend(line);
  }

  // Marking needs the server (the session's rules, what the others marked): offline it says so, instead of "could not
  // be loaded".
  function offlineMessageFor(url) {
    return /^\/submit-form(\?|$)/.test(String(url || "")) ? i18n.t("js.shell.offlineMark") : i18n.t("js.shell.offlineLong");
  }

  // The page cache only speeds up going back to a page: anything that may have changed what pages show
  // empties it (signing in or out, any form or change sent to the server; audit P4.2).
  // A page asked for before that and answered after it is not kept either (cacheEpoch): a page loaded ahead while the
  // PIN was typed is a visitor's.
  let cacheEpoch = 0;
  function invalidateFragmentCache() {
    cacheEpoch += 1;
    fragmentCache.clear();
    inFlightPrefetches.clear();
  }

  // A page load that has not answered after this is given up (audit P4.4: it waited for ever, with the
  // skeleton showing). Form submissions are not cut short: the server may still be saving them.
  const FRAGMENT_TIMEOUT_MS = 10000;
  // Set when a page could not be loaded (offline, too slow): the connection coming back refreshes.
  let lastLoadFailed = false;

  function fetchWithTimeout(reqUrl, opts, abortSignal) {
    if (opts.method !== "GET") return fetch(reqUrl, opts);
    const ctl = new AbortController();
    const forward = () => ctl.abort();
    if (abortSignal) {
      if (abortSignal.aborted) ctl.abort();
      else abortSignal.addEventListener("abort", forward, { once: true });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, FRAGMENT_TIMEOUT_MS);
    return fetch(reqUrl, Object.assign({}, opts, { signal: ctl.signal }))
      .catch((err) => {
        if (timedOut) {
          const slow = new Error("The page took too long to load.");
          slow.name = "TimeoutError";
          throw slow;
        }
        throw err;
      })
      .finally(() => {
        clearTimeout(timer);
        if (abortSignal) abortSignal.removeEventListener("abort", forward);
      });
  }

  // ── Fragment Fetch & DOM Mount Engine ────────────────────────────────────
  // mountOptions.bypassCache: a refresh (or a pane marked stale) asks the server, never the page cache.
  async function fetchAndMountFragment(url, container, abortSignal, fetchOptions, mountOptions) {
    const bypassCache = Boolean(mountOptions && mountOptions.bypassCache);
    const epoch = cacheEpoch;
    // The pane already shows a page: when no new one comes (offline, too slow, the app restarting), that
    // page stays and a toast says so, instead of an "Offline" card over it (audit P4.2, P4.4).
    const showsPage = Boolean(container && container.childElementCount > 0 &&
      !container.querySelector(".shell-skeleton-wrap") && !container.querySelector(".shell-offline-state"));
    const reqUrl = stripHash(url);
    const opts = Object.assign(
      {
        method: "GET",
        credentials: "same-origin",
        signal: abortSignal,
        headers: {
          "X-App-Shell": "1",
          Accept: "text/html"
        }
      },
      fetchOptions || {}
    );

    if (fetchOptions && fetchOptions.headers) {
      opts.headers = Object.assign(
        {
          "X-App-Shell": "1",
          Accept: "text/html"
        },
        fetchOptions.headers
      );
    }

    if (bypassCache) opts.cache = "no-store";

    const reqKey = stripHash(reqUrl);
    if (!bypassCache && !fetchOptions && opts.method === "GET" && inFlightPrefetches.has(reqKey)) {
      // The touch-start/hover prefetch of this page is still running: use it rather than asking
      // the server twice (at most 4 s, then fetch normally).
      await Promise.race([inFlightPrefetches.get(reqKey), new Promise((r) => setTimeout(r, 4000))]);
      if (abortSignal && abortSignal.aborted) throw new DOMException("Navigation aborted", "AbortError");
    }
    const cached = (!bypassCache && !fetchOptions && opts.method === "GET") ? fragmentCache.get(reqKey) : null;
    let html;
    // Kept in the page cache: a fresh, successful answer to a GET. Never an error page (audit P3.7), the
    // result of a POST, or what a redirect led to under the address asked for (a sign-in page cached as
    // "My Hub" kept sending a singer back to it after signing in; audit P4.2).
    let okAnswer = true;
    let fresh = false;
    let redirectedAway = false;
    let resolvedUrl = url;
    let fragmentRoot;
    let pageTitle = "Bhajan Planner";
    let pageCss = "";
    let csrfToken = "";
    // The copy kept on the phone, when the network failed (S5): when it was kept.
    let offlineCopyAt = "";

    if (cached && (Date.now() - (cached.timestamp || 0) < 300000)) {
      html = cached.html;
      resolvedUrl = cached.resolvedUrl || url;
      pageTitle = cached.pageTitle || "Bhajan Planner";
      pageCss = cached.pageCss || "";
      csrfToken = cached.csrfToken || "";
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, "text/html");
      fragmentRoot = doc.querySelector(".shell-fragment-root") || doc.body;
    } else {
      let res = null;
      let failure = null;
      try {
        res = await fetchWithTimeout(reqUrl, opts, abortSignal);
      } catch (err) {
        if (err && err.name === "AbortError" && abortSignal && abortSignal.aborted) throw err;
        failure = err;
      }
      const noPage = failure || res.status === 503;
      if (noPage || (!res.ok && showsPage && bypassCache)) {
        if (noPage) lastLoadFailed = true;
        const why = failure && failure.name === "TimeoutError"
          ? i18n.t("js.shell.slow")
          : noPage ? i18n.t("js.shell.offline") : i18n.t("js.shell.noRefresh");
        const retry = bypassCache ? () => refreshCurrent() : () => navigate(url);
        if (showsPage) {
          showShellToast(i18n.t("js.shell.keptPage", { why }), retry);
          return null;
        }
        // Nothing to keep: a copy of this page from earlier in this visit, however old, before the Offline card.
        const earlier = opts.method === "GET" ? fragmentCache.get(reqKey) : null;
        if (earlier && noPage) {
          showShellToast(i18n.t("js.shell.earlierPage", { why }), retry);
          return mountEarlierCopy(earlier, container, abortSignal);
        }
        if (failure) throw failure;
      }
      fresh = true;
      okAnswer = res.ok && opts.method === "GET";
      offlineCopyAt = res.headers.get("X-BP-Offline-Copy") || "";
      if (offlineCopyAt) {
        // Not a fresh answer: not kept in the page cache, and the page loads again when the connection is back.
        okAnswer = false;
        lastLoadFailed = true;
      }
      if (okAnswer) lastLoadFailed = false;

      if (res.status === 503) {
        let offlineMsg = offlineMessageFor(reqUrl);
        try {
          const data = await res.json();
          if (data && data.message) offlineMsg = data.message;
        } catch (_) {}
        container.innerHTML = offlineCardHtml(i18n.t("common.offline.title"), offlineMsg);
        return {
          resolvedUrl: url,
          pageTitle: i18n.t("js.shell.offlineTitle")
        };
      }

      const headerResolvedUrl = res.headers.get("X-Shell-Url");
      resolvedUrl = headerResolvedUrl || url;
      if (!headerResolvedUrl && res.url) {
        try {
          const parsedRes = new URL(res.url);
          if (parsedRes.origin === window.location.origin) {
            resolvedUrl = parsedRes.pathname + parsedRes.search;
          }
        } catch (_) {}
      }

      redirectedAway = Boolean(res.redirected) || extractPathname(resolvedUrl) !== extractPathname(reqUrl);

      // Another build answered: this page goes to the new app (not a form's answer, not under audio).
      const serverVersion = res.headers.get("X-App-Version");
      if (BOOT_APP_VERSION && serverVersion && serverVersion !== BOOT_APP_VERSION) {
        updatePending = true;
        if (opts.method === "GET" && reloadForUpdate(resolvedUrl)) return null;
      }

      // Preserve client hash if route didn't redirect elsewhere
      const hashIdx = url.indexOf("#");
      if (hashIdx >= 0 && extractPathname(resolvedUrl) === extractPathname(url) && !resolvedUrl.includes("#")) {
        resolvedUrl += url.slice(hashIdx);
      }

      html = await res.text();

      // If redirected to an Admin or standalone full-document route, navigate top-level cleanly
      if (isBypassPath(extractPathname(resolvedUrl))) {
        window.location.href = resolvedUrl;
        return null;
      }

      const parser = new DOMParser();
      const doc = parser.parseFromString(html, "text/html");
      fragmentRoot = doc.querySelector(".shell-fragment-root") || doc.body;

      pageTitle = fragmentRoot.getAttribute("data-page-title") || doc.title || "Bhajan Planner";
      pageCss = fragmentRoot.getAttribute("data-page-css") || "";
      csrfToken = fragmentRoot.getAttribute("data-csrf-token") || "";

      if (okAnswer && !redirectedAway && epoch === cacheEpoch) fragmentCache.set(reqKey, {
        html: fragmentRoot.innerHTML,
        pageTitle,
        pageCss,
        csrfToken,
        resolvedUrl,
        timestamp: Date.now()
      });
      if (fragmentCache.size > MAX_CACHE_SIZE) {
        const oldest = fragmentCache.keys().next().value;
        fragmentCache.delete(oldest);
      }
    }

    if (csrfToken) setCsrfToken(csrfToken);

    // Collect stylesheets (data-page-css + inline <link rel="stylesheet"> tags) and load before DOM swap
    const cssPromises = [];
    if (pageCss) {
      cssPromises.push(ensureStylesheet(pageCss));
    }

    fragmentRoot.querySelectorAll('link[rel="stylesheet"]').forEach((link) => {
      const href = link.getAttribute("href") || "";
      if (href) {
        cssPromises.push(ensureStylesheet(href));
      }
      link.remove();
    });

    fragmentRoot.querySelectorAll('link[rel="preconnect"]').forEach((link) => link.remove());
    // Strip any duplicate Tanpura widget from fragment HTML (shell maintains the global singleton)
    fragmentRoot.querySelectorAll("#tanpuraFloatingWidget").forEach((el) => el.remove());

    if (cssPromises.length > 0) {
      await Promise.all(cssPromises);
    }

    if (abortSignal && abortSignal.aborted) return null;

    // Swap in the parsed nodes themselves (setting innerHTML parsed the whole page a second time; audit P4.6).
    const mountedHtml = fragmentRoot.innerHTML;
    container.replaceChildren(...Array.from(fragmentRoot.childNodes).map((n) => document.adoptNode(n)));
    delete container.dataset.userEdited;

    await executeContainerScripts(container);

    // Run idempotent page enhancements
    if (typeof window.initPageEnhancements === "function") {
      try {
        window.initPageEnhancements(container, resolvedUrl);
      } catch (err) {
        console.error("[AppShell] initPageEnhancements error:", err);
      }
    }

    applyReportDots();
    if (offlineCopyAt) showOfflineLine(container, offlineCopyAt);

    const cleanResolvedUrl = normalizeInternalUrl(resolvedUrl);
    // (A page shown from the cache keeps its age: rewriting it here kept a page visited often for ever.)
    if (fresh && okAnswer && epoch === cacheEpoch) fragmentCache.set(stripHash(cleanResolvedUrl), {
      html: mountedHtml,
      pageTitle,
      pageCss,
      csrfToken,
      resolvedUrl: cleanResolvedUrl,
      timestamp: Date.now()
    });
    if (fragmentCache.size > MAX_CACHE_SIZE) {
      const oldest = fragmentCache.keys().next().value;
      fragmentCache.delete(oldest);
    }

    return {
      resolvedUrl: cleanResolvedUrl,
      pageTitle
    };
  }

  // Shows a page from the in-memory cache (offline, nothing newer to show).
  async function mountEarlierCopy(entry, container, abortSignal) {
    const doc = new DOMParser().parseFromString(entry.html, "text/html");
    const root = doc.body;
    if (entry.pageCss) await ensureStylesheet(entry.pageCss);
    if (abortSignal && abortSignal.aborted) return null;
    container.innerHTML = root.innerHTML;
    delete container.dataset.userEdited;
    await executeContainerScripts(container);
    if (typeof window.initPageEnhancements === "function") {
      try {
        window.initPageEnhancements(container, entry.resolvedUrl);
      } catch (err) {
        console.error("[AppShell] initPageEnhancements error:", err);
      }
    }
    return { resolvedUrl: entry.resolvedUrl, pageTitle: entry.pageTitle || "Bhajan Planner" };
  }

  async function executeContainerScripts(container) {
    if (!container) return;
    const scripts = Array.from(container.querySelectorAll("script"));
    for (const oldScript of scripts) {
      const type = (oldScript.getAttribute("type") || "").trim().toLowerCase();
      // Preserve JSON data payloads untouched
      if (type === "application/json" || type === "application/ld+json") {
        continue;
      }

      const src = oldScript.getAttribute("src");
      if (src) {
        oldScript.remove();
        await ensureExternalScript(src);
        continue;
      }

      if (oldScript.getAttribute("data-mounted") === "true") {
        continue;
      }

      const executableScript = document.createElement("script");
      Array.from(oldScript.attributes).forEach((attr) => {
        executableScript.setAttribute(attr.name, attr.value);
      });
      executableScript.setAttribute("data-mounted", "true");
      executableScript.textContent = oldScript.textContent;
      oldScript.parentNode.replaceChild(executableScript, oldScript);
    }
  }

  // ── Pane Activation & Detail Sheet Controls ──────────────────────────────
  function setActivePaneDom(tabKey) {
    TAB_KEYS.forEach((k) => {
      const el = getPaneEl(k);
      if (!el) return;
      const isActive = k === tabKey;
      el.classList.toggle("active-pane", isActive);
      el.setAttribute("aria-hidden", isActive ? "false" : "true");
    });
  }

  // Every open sheet or dialog closes: the player sheet, a page's own sheets (the old modals are gone: redesign R6.2).
  const OPEN_DIALOGS = ["sd-sheet", "sd-dialog", "sd-sing", "sd-reader"].map((c) => `dialog.${c}[open]`).join(", ");
  function dismissActiveModals() {
    document.querySelectorAll(OPEN_DIALOGS).forEach((d) => {
      if (window.BPUI) window.BPUI.closeSheet(d);
    });
  }

  // ── The detail sheet (redesign R1.3) ─────────────────────────────────────
  // Over the tab it belongs to: the page behind is inert while it shows, focus moves to its title and goes back to
  // what opened it. Swipe its grabber down, tap outside it, its close button or Escape: it closes (closeDetail).
  const SHEET_BEHIND = ["shellAppLayout", "sdDock"];
  let detailOpener = null;
  // The history depth of the tab page the sheet was opened over (null: opened directly, by a link from outside).
  let detailStartDepth = null;

  function setDetailTitle(text, loading) {
    const titleEl = document.getElementById("shellDetailTitle");
    if (!titleEl) return;
    titleEl.textContent = cleanDetailHeaderTitle(text || DETAILS);
    titleEl.classList.toggle("is-loading", Boolean(loading));
  }

  function openDetailSheetDom(initialTitle, loading) {
    dismissActiveModals();
    const sheet = getDetailSheetEl();
    if (!sheet) return;
    const wasOpen = detailOpen;
    detailOpen = true;
    sheet.classList.add("open");
    sheet.setAttribute("aria-hidden", "false");
    document.body.classList.add("detail-sheet-open");
    setDetailTitle(initialTitle, loading);
    if (!wasOpen) {
      const active = document.activeElement;
      detailOpener = active && active !== document.body && !sheet.contains(active) ? active : null;
      SHEET_BEHIND.forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.inert = true;
      });
      const titleEl = document.getElementById("shellDetailTitle");
      if (titleEl) requestAnimationFrame(() => titleEl.focus({ preventScroll: true }));
    }
  }

  function closeDetailSheetDom() {
    if (detailAbort) {
      detailAbort.abort();
      detailAbort = null;
    }
    const sheet = getDetailSheetEl();
    if (sheet) {
      sheet.classList.remove("open");
      sheet.setAttribute("aria-hidden", "true");
    }
    document.body.classList.remove("detail-sheet-open");
    SHEET_BEHIND.forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.inert = false;
    });
    const back = detailOpener;
    detailOpener = null;
    detailStartDepth = null;
    if (back && back.isConnected && typeof back.focus === "function") {
      try { back.focus({ preventScroll: true }); } catch (_) {}
    }
    detailOpen = false;
    currentDetailUrl = null;
    currentDetailTitle = "";
    syncNavIndicators(activeTab);
    syncContextualWidgets();
    // What plays in the sheet stops with it (a bhajan's recording, public/js/bhajan-page.js).
    window.dispatchEvent(new CustomEvent("bp:detailclose"));
  }

  // Close: back to the tab page under the sheet, however many detail pages were opened in it (Back goes one step).
  function closeDetail() {
    if (!detailOpen) return;
    const steps = detailStartDepth === null ? 0 : historyDepth() - detailStartDepth;
    if (steps > 0) {
      window.history.go(-steps);
      return;
    }
    // Opened directly (a shared link, a notification): the tab's page takes this entry.
    closeDetailSheetDom();
    const url = paneState[activeTab].url || TAB_DEFAULTS[activeTab];
    if (paneState[activeTab].loaded) commitNavigationHistory(url, true);
    else switchTabInternal(activeTab, url, { replace: true, silentHaptic: true });
  }

  function renderDetailSkeleton() {
    const body = getDetailBodyEl();
    if (!body) return;
    body.innerHTML = placeholderHtml("detail");
  }

  function scrollHashOrTop(container, url, explicitScrollTop) {
    if (!container) return;
    if (typeof explicitScrollTop === "number" && explicitScrollTop > 0) {
      container.scrollTop = explicitScrollTop;
      requestAnimationFrame(() => {
        container.scrollTop = explicitScrollTop;
      });
      return;
    }
    const hashIdx = url.indexOf("#");
    if (hashIdx >= 0) {
      const hashId = url.slice(hashIdx + 1);
      if (hashId && !hashId.startsWith("tab-")) {
        const target = container.querySelector("#" + CSS.escape(hashId));
        if (target) {
          target.scrollIntoView({ block: "start" });
          return;
        }
      }
    }
    container.scrollTop = 0;
  }

  // ── Core Navigation API ──────────────────────────────────────────────────
  async function loadDetailRoute(url, options) {
    const opts = options || {};
    const normUrl = normalizeInternalUrl(url);
    // A newer navigation started while this one waited: this one changes nothing more (audit P4.7).
    const navToken = ++detailNavSeq;

    if (!opts.fromPopState) {
      snapshotScrollToCurrentHistory();
    }

    if (detailAbort) detailAbort.abort();
    detailAbort = new AbortController();

    const body = getDetailBodyEl();
    if (!body) return;

    const reqKey = stripHash(normUrl);
    const cached = fragmentCache.get(reqKey);
    const alreadyShowingSame =
      detailOpen &&
      currentDetailUrl &&
      stripHash(currentDetailUrl) === reqKey &&
      !opts.forceReload;

    // Opened over a tab page (not by Back or Forward, not in place of it): closing goes back down to that page.
    if (!detailOpen) detailStartDepth = opts.fromPopState || opts.replace ? null : historyDepth();

    // Fast Path: Instant 0ms memory render if cached
    if (cached && !opts.forceReload && !alreadyShowingSame) {
      openDetailSheetDom(cached.pageTitle || DETAILS);
      body.innerHTML = cached.html;
      delete body.dataset.interacted;
      if (cached.pageCss) ensureStylesheet(cached.pageCss);
      if (cached.csrfToken) setCsrfToken(cached.csrfToken);
      await executeContainerScripts(body);
      if (navToken !== detailNavSeq) return;

      currentDetailUrl = cached.resolvedUrl || normUrl;
      currentDetailTitle = cached.pageTitle || DETAILS;

      setDetailTitle(currentDetailTitle, false);
      updateDocumentTitle(currentDetailTitle);

      scrollHashOrTop(body, currentDetailUrl, opts.restoreScroll);
      syncNavIndicators(activeTab);
      syncContextualWidgets();

      if (typeof window.initPageEnhancements === "function") {
        try { window.initPageEnhancements(body, currentDetailUrl); } catch (_) {}
      }
      applyReportDots();

      if (!opts.fromPopState) {
        commitNavigationHistory(currentDetailUrl, Boolean(opts.replace));
      }

      // Stale-while-revalidate: if cache older than 60s, silently refresh in background
      if (Date.now() - cached.timestamp > 60000) {
        revalidateDetailRoute(normUrl, body, cached.html);
      }
      return;
    }

    currentDetailUrl = normUrl;
    if (!alreadyShowingSame) {
      currentDetailTitle = opts.title || i18n.t("common.loading");
    }
    // The title says what is coming (the link's own words) while it loads.
    openDetailSheetDom(alreadyShowingSame ? currentDetailTitle : opts.title || i18n.t("common.loading"), !alreadyShowingSame);
    syncNavIndicators(activeTab);

    if (!alreadyShowingSame) {
      renderDetailSkeleton();
      startProgress();
      const veil = veilBegin(getDetailSheetEl());
      try {
        const result = await fetchAndMountFragment(normUrl, body, detailAbort.signal, undefined, {
          bypassCache: Boolean(opts.forceReload)
        });
        finishProgress();
        if (!result || navToken !== detailNavSeq) return;
        delete body.dataset.interacted;

        // If server redirected detail URL to a tab route (e.g. /my-activity -> /singer/login)
        const resolvedPath = extractPathname(result.resolvedUrl);
        if (!isDetailRoute(resolvedPath)) {
          closeDetailSheetDom();
          const redirectedTab = mapPathToTab(resolvedPath);
          activeTab = redirectedTab;
          setActivePaneDom(redirectedTab);
          const pane = getPaneEl(redirectedTab);
          if (pane) {
            // The page itself moves (its scripts already ran: a copy of its HTML had dead forms; audit P4.7).
            pane.replaceChildren(...Array.from(body.childNodes));
            if (typeof window.initPageEnhancements === "function") {
              try {
                window.initPageEnhancements(pane, result.resolvedUrl);
              } catch (err) {
                console.error("[AppShell] initPageEnhancements error:", err);
              }
            }
            pane.scrollTop = 0;
          }
          paneState[redirectedTab].loaded = true;
          paneState[redirectedTab].stale = false;
          paneState[redirectedTab].url = result.resolvedUrl;
          if (isSignInPage(result.resolvedUrl)) signedIn = false;
          paneState[redirectedTab].title = result.pageTitle;
          paneState[redirectedTab].scrollTop = 0;
          updateDocumentTitle(result.pageTitle);
          syncNavIndicators(redirectedTab);
          syncContextualWidgets();
          if (!opts.fromPopState) {
            commitNavigationHistory(result.resolvedUrl, Boolean(opts.replace));
          }
          return;
        }

        currentDetailUrl = result.resolvedUrl;
        currentDetailTitle = result.pageTitle;
        setDetailTitle(result.pageTitle, false);
        updateDocumentTitle(result.pageTitle);
      } catch (err) {
        finishProgress();
        if (err && err.name === "AbortError") return;
        console.error("[AppShell] Detail fetch error:", err);
        setDetailTitle(i18n.t("js.shell.couldNotLoad"), false);
        body.innerHTML = offlineCardHtml(i18n.t("js.shell.notLoaded"), i18n.t("common.checkConnection"));
      } finally {
        veilEnd(veil);
      }
    }

    scrollHashOrTop(body, currentDetailUrl || normUrl, opts.restoreScroll);
    syncNavIndicators(activeTab);
    syncContextualWidgets();

    if (!opts.fromPopState) {
      commitNavigationHistory(currentDetailUrl || normUrl, Boolean(opts.replace));
    }
  }

  async function switchTabInternal(tabKey, targetUrl, options) {
    const opts = options || {};
    if (tabKey === "admin") {
      window.location.href = targetUrl || "/admin";
      return;
    }
    if (!TAB_KEYS.includes(tabKey)) tabKey = "home";

    // Back to the sign-in page of before (it stays in the history): signed in now, so the tab's own page.
    if (signedIn && opts.fromPopState && targetUrl && isSignInPage(targetUrl)) targetUrl = TAB_DEFAULTS[tabKey];

    // Native behavior: tapping already-active tab when no new URL & no detail sheet open
    if (
      tabKey === activeTab &&
      !detailOpen &&
      !targetUrl &&
      !opts.forceReload &&
      !opts.fromPopState &&
      paneState[tabKey].loaded &&
      !paneState[tabKey].stale
    ) {
      const pane = getPaneEl(tabKey);
      if (pane && pane.scrollTop > 80) {
        pane.scrollTo({ top: 0, behavior: "smooth" });
        paneState[tabKey].scrollTop = 0;
        snapshotScrollToCurrentHistory();
        return;
      }
      if (stripHash(paneState[tabKey].url) !== TAB_DEFAULTS[tabKey]) {
        targetUrl = TAB_DEFAULTS[tabKey];
      } else {
        return;
      }
    }

    if (!opts.fromPopState) {
      snapshotScrollToCurrentHistory();
    }

    // A new build is waiting: this tab opens as a whole page of the new app (unless audio plays).
    if (!opts.fromPopState && !opts.fetchOptions && reloadForUpdate(targetUrl || paneState[tabKey].url || TAB_DEFAULTS[tabKey])) {
      return;
    }

    // Home from another tab: back down the history to the Home it started from (popstate shows it).
    const previousTab = activeTab;
    if (
      !opts.fromPopState &&
      !opts.fetchOptions &&
      tabKey === "home" &&
      previousTab !== "home" &&
      historyBaseTab() === "home" &&
      historyDepth() > 0 &&
      (!targetUrl || stripHash(normalizeInternalUrl(targetUrl)) === TAB_DEFAULTS.home)
    ) {
      window.history.go(-historyDepth());
      return;
    }
    // Leaving a tab other than Home: this entry is replaced, so Back does not walk through every tab.
    if (!opts.fromPopState && previousTab !== tabKey && previousTab !== "home" && !opts.fetchOptions) {
      opts.replace = true;
    }

    if (window.haptics && typeof window.haptics.light === "function" && !opts.silentHaptic) {
      window.haptics.light();
    }

    dismissActiveModals();
    if (detailOpen) {
      closeDetailSheetDom();
    }

    const showTab = () => {
      activeTab = tabKey;
      setActivePaneDom(tabKey);
      syncNavIndicators(tabKey);
      syncContextualWidgets();
      // Pages that run something while they show (Home's countdown) pause and resume on it.
      if (previousTab !== tabKey) window.dispatchEvent(new CustomEvent("bp:tabchange", { detail: { tab: tabKey, from: previousTab } }));
    };
    // Another tab cross-fades in (View Transitions, redesign R1.4), unless motion is reduced or the browser cannot.
    const reduceMotion = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    if (previousTab !== tabKey && !reduceMotion && typeof document.startViewTransition === "function" &&
      document.visibilityState === "visible") {
      try {
        await document.startViewTransition(showTab).updateCallbackDone;
      } catch (_) {
        if (activeTab !== tabKey) showTab();
      }
    } else {
      showTab();
    }

    const desiredUrl = normalizeInternalUrl(
      targetUrl || paneState[tabKey].url || TAB_DEFAULTS[tabKey]
    );
    const pane = getPaneEl(tabKey);
    if (!pane) return;

    const canReuseCachedDom =
      paneState[tabKey].loaded &&
      !paneState[tabKey].stale &&
      !opts.forceReload &&
      !opts.fetchOptions &&
      stripHash(paneState[tabKey].url) === stripHash(desiredUrl);

    if (canReuseCachedDom) {
      paneState[tabKey].url = desiredUrl;
      const targetScroll =
        typeof opts.restoreScroll === "number" ? opts.restoreScroll : paneState[tabKey].scrollTop;
      pane.scrollTop = targetScroll;
      requestAnimationFrame(() => {
        pane.scrollTop = targetScroll;
      });

      // Notify hash-aware views (e.g., Singer Hub #tab-reports) if hash changed
      if (desiredUrl.includes("#")) {
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      }

      updateDocumentTitle(paneState[tabKey].title);
      syncNavIndicators(tabKey);
      syncContextualWidgets();

      if (!opts.fromPopState) {
        commitNavigationHistory(desiredUrl, Boolean(opts.replace));
      }
      return;
    }

    if (paneAbort) paneAbort.abort();
    paneAbort = new AbortController();
    const navToken = ++tabNavSeq;
    // A refresh, or a pane marked stale (signed in, a bhajan marked ...), asks the server (audit P4.2).
    const bypassCache = Boolean(opts.forceReload || paneState[tabKey].stale);

    if (!paneState[tabKey].loaded) {
      pane.innerHTML = placeholderHtml(tabKey);
    }

    startProgress();
    const veil = veilBegin(document.getElementById("shellViewport"));
    try {
      const result = await fetchAndMountFragment(
        desiredUrl,
        pane,
        paneAbort.signal,
        opts.fetchOptions,
        { bypassCache }
      );
      finishProgress();
      if (!result) return;

      paneState[tabKey].loaded = true;
      paneState[tabKey].stale = false;
      paneState[tabKey].url = result.resolvedUrl;
      paneState[tabKey].title = result.pageTitle;
      if (isSignInPage(result.resolvedUrl)) signedIn = false;
      // (A newer tab switch started meanwhile: this pane keeps its page, but the title, the tab bar and the
      // history are the newer one's; audit P4.7.)
      if (navToken !== tabNavSeq) return;

      const targetScroll = typeof opts.restoreScroll === "number" ? opts.restoreScroll : 0;
      scrollHashOrTop(pane, result.resolvedUrl, targetScroll);
      paneState[tabKey].scrollTop = pane.scrollTop;

      updateDocumentTitle(result.pageTitle);
      syncNavIndicators(tabKey);
      syncContextualWidgets();

      if (!opts.fromPopState) {
        commitNavigationHistory(result.resolvedUrl, Boolean(opts.replace));
      }
    } catch (err) {
      finishProgress();
      if (err && err.name === "AbortError") return;
      console.error("[AppShell] Pane fetch error:", err);
      if (paneState[tabKey].loaded) {
        showShellToast(i18n.t("js.shell.noServer"), () => refreshCurrent());
      } else {
        pane.innerHTML = offlineCardHtml(i18n.t("js.shell.notLoaded"), i18n.t("common.checkConnection"));
      }
    } finally {
      veilEnd(veil);
    }
  }

  // ── Speculative Prewarming & Detail Revalidation ─────────────────────────
  // The reader touched, scrolled or typed in the details since they opened: a fresher copy is kept for next
  // time instead of replacing the page under them (it lost the scroll, a font size, typed text; audit P4.7).
  document.addEventListener(
    "pointerdown",
    (e) => {
      const b = e.target && e.target.closest ? e.target.closest("#shellDetailBody") : null;
      if (b) b.dataset.interacted = "1";
    },
    { capture: true, passive: true }
  );
  document.addEventListener(
    "keydown",
    (e) => {
      const b = e.target && e.target.closest ? e.target.closest("#shellDetailBody") : null;
      if (b) b.dataset.interacted = "1";
    },
    true
  );
  document.addEventListener(
    "scroll",
    (e) => {
      if (e.target && e.target.id === "shellDetailBody") e.target.dataset.interacted = "1";
    },
    { capture: true, passive: true }
  );

  function revalidateDetailRoute(url, body, shownHtml) {
    const reqKey = stripHash(url);
    const navToken = detailNavSeq;
    const epoch = cacheEpoch;
    fetch(reqKey, {
      method: "GET",
      credentials: "same-origin",
      headers: { "X-App-Shell": "1", Accept: "text/html", "X-Purpose": "prefetch" }
    })
      .then(async (res) => {
        if (!res.ok) return;
        const html = await res.text();
        if (epoch !== cacheEpoch) return; // asked for before a sign-in or a change: out of date already
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, "text/html");
        const fragmentRoot = doc.querySelector(".shell-fragment-root") || doc.body;
        if (!fragmentRoot) return;
        fragmentRoot.querySelectorAll("#tanpuraFloatingWidget").forEach((el) => el.remove());

        const pageTitle = fragmentRoot.getAttribute("data-page-title") || doc.title || "Bhajan Planner";
        const pageCss = fragmentRoot.getAttribute("data-page-css") || "";
        const csrfToken = fragmentRoot.getAttribute("data-csrf-token") || "";

        fragmentCache.set(reqKey, {
          html: fragmentRoot.innerHTML,
          pageTitle,
          pageCss,
          csrfToken,
          resolvedUrl: url,
          timestamp: Date.now()
        });

        const freshHtml = fragmentRoot.innerHTML;
        if (freshHtml === shownHtml) return; // nothing changed: the page stays exactly as it is
        if (body.dataset.interacted === "1" || navToken !== detailNavSeq) return; // kept for next time
        if (detailOpen && currentDetailUrl && stripHash(currentDetailUrl) === reqKey) {
          body.innerHTML = freshHtml;
          if (pageCss) ensureStylesheet(pageCss);
          if (csrfToken) setCsrfToken(csrfToken);
          await executeContainerScripts(body);
          syncContextualWidgets();
          if (typeof window.initPageEnhancements === "function") {
            try { window.initPageEnhancements(body, reqKey); } catch (_) {}
          }
        }
      })
      .catch(() => {});
  }

  function prefetchRoute(rawUrl, opts = {}) {
    if (!rawUrl) return;
    const normUrl = normalizeInternalUrl(rawUrl);
    const pathname = extractPathname(normUrl);
    if (isBypassPath(pathname)) return;

    const targetTab = mapPathToTab(pathname);
    if (!opts.fromPrefetchTab && !isDetailRoute(pathname) && targetTab && !paneState[targetTab].loaded) {
      prefetchTab(targetTab);
      return;
    }

    const reqKey = stripHash(normUrl);
    if (fragmentCache.has(reqKey) || inFlightPrefetches.has(reqKey)) return;

    // X-Purpose: prefetch, so the activity log does not count it as a visit (audit P4.6).
    const epoch = cacheEpoch;
    const prefetch = fetch(reqKey, {
      method: "GET",
      credentials: "same-origin",
      headers: { "X-App-Shell": "1", Accept: "text/html", "X-Purpose": "prefetch" }
    })
      .then(async (res) => {
        if (!res.ok) return;
        const html = await res.text();
        if (epoch !== cacheEpoch) return; // asked for before a sign-in or a change: out of date already
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, "text/html");
        const fragmentRoot = doc.querySelector(".shell-fragment-root") || doc.body;
        if (!fragmentRoot) return;
        fragmentRoot.querySelectorAll("#tanpuraFloatingWidget").forEach((el) => el.remove());

        const pageTitle = fragmentRoot.getAttribute("data-page-title") || doc.title || "Bhajan Planner";
        const pageCss = fragmentRoot.getAttribute("data-page-css") || "";
        const csrfToken = fragmentRoot.getAttribute("data-csrf-token") || "";

        // (No stylesheet on a prefetch: it loads when the page opens, if it ever does.)

        fragmentCache.set(reqKey, {
          html: fragmentRoot.innerHTML,
          pageTitle,
          pageCss,
          csrfToken,
          resolvedUrl: normUrl,
          timestamp: Date.now()
        });

        if (fragmentCache.size > MAX_CACHE_SIZE) {
          const oldest = fragmentCache.keys().next().value;
          fragmentCache.delete(oldest);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (inFlightPrefetches.get(reqKey) === prefetch) inFlightPrefetches.delete(reqKey);
      });
    inFlightPrefetches.set(reqKey, prefetch);
  }

  function prefetchTab(tabKey) {
    if (!TAB_KEYS.includes(tabKey) || paneState[tabKey].loaded) return;
    const defaultUrl = TAB_DEFAULTS[tabKey];
    if (defaultUrl) {
      prefetchRoute(defaultUrl, { fromPrefetchTab: true });
    }
  }

  function scheduleIdlePrewarm() {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn && (conn.saveData || conn.effectiveType === "2g" || conn.effectiveType === "3g" || conn.effectiveType === "slow-2g")) {
      return;
    }

    const PREWARM_NEXT_MAP = {
      home: "plan",
      bank: "plan",
      singer: "plan",
      plan: "home",
      hub: "singer"
    };

    const nextTab = PREWARM_NEXT_MAP[activeTab] || TAB_KEYS.find((k) => k !== activeTab && !paneState[k].loaded);
    if (!nextTab || paneState[nextTab].loaded) return;

    function warmNext() {
      if (paneState[nextTab].loaded) return;
      prefetchTab(nextTab);
    }

    if ("requestIdleCallback" in window) {
      window.requestIdleCallback(warmNext, { timeout: 4000 });
    } else {
      setTimeout(warmNext, 4000);
    }
  }

  function bindNavIntent() {
    const onIntent = (e) => {
      const target = e.target && e.target.closest ? e.target.closest("a, button[data-tab], button[data-route]") : null;
      if (!target) return;

      const tab = target.getAttribute("data-nav-tab") || target.getAttribute("data-tab");
      if (tab && TAB_KEYS.includes(tab) && !paneState[tab].loaded) {
        prefetchTab(tab);
        return;
      }

      const route = target.getAttribute("data-route") || target.getAttribute("href");
      if (route && typeof route === "string" && route.startsWith("/") && !route.startsWith("//")) {
        prefetchRoute(route);
      }
    };

    // A press is a near-certain tap; a mouse resting 100 ms on a link probably one too. (Every hover and
    // touchstart prefetched before: audit P4.6.)
    document.addEventListener("pointerdown", onIntent, { passive: true, capture: true });
    let hoverTimer = null;
    document.addEventListener(
      "pointerover",
      (e) => {
        if (e.pointerType !== "mouse") return;
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => onIntent(e), 100);
      },
      { passive: true, capture: true }
    );
    document.addEventListener("pointerout", () => clearTimeout(hoverTimer), { passive: true, capture: true });
  }

  async function navigate(rawUrl, options) {
    dismissActiveModals();
    const opts = options || {};
    if (!rawUrl) return;

    const normUrl = normalizeInternalUrl(rawUrl);
    const pathname = extractPathname(normUrl);

    if (isBypassPath(pathname)) {
      // A whole page (the admin side, a sign-in): the veil over the screen if it takes a moment.
      if (window.BPVeil) window.BPVeil.leave();
      window.location.href = normUrl;
      return;
    }
    if (reloadForUpdate(normUrl)) return;

    // Special redirect resolver (/session-link) — fetch via shell and route according to resolved X-Shell-Url
    if (pathname.toLowerCase() === "/session-link") {
      startProgress();
      try {
        const probe = await fetch(stripHash(normUrl), {
          method: "GET",
          credentials: "same-origin",
          headers: { "X-App-Shell": "1", Accept: "text/html" }
        });
        finishProgress();
        const resolved =
          probe.headers.get("X-Shell-Url") ||
          (probe.url ? new URL(probe.url).pathname + new URL(probe.url).search : "/database");
        return navigate(resolved, opts);
      } catch (_) {
        finishProgress();
        return navigate("/database", opts);
      }
    }

    if (isDetailRoute(pathname)) {
      return loadDetailRoute(normUrl, opts);
    }

    const targetTab = mapPathToTab(pathname);
    return switchTabInternal(targetTab, normUrl, opts);
  }

  function back(fallbackUrl) {
    const curState = window.history.state;
    const seq = curState && typeof curState.seq === "number" ? curState.seq : historySeq;

    if (seq > 1) {
      window.history.back();
      return;
    }

    // Deep-linked entry (seq === 1): stay inside the app instead of exiting PWA
    const fallback = fallbackUrl || TAB_DEFAULTS[activeTab] || "/";
    if (detailOpen) {
      closeDetailSheetDom();
      const targetTab = mapPathToTab(extractPathname(fallback));
      switchTabInternal(targetTab, fallback, { replace: true });
    } else {
      navigate(fallback, { replace: true });
    }
  }

  function markStale(tabs) {
    const list = Array.isArray(tabs) ? tabs : TAB_KEYS;
    list.forEach((k) => {
      if (paneState[k]) paneState[k].stale = true;
    });
  }

  // Something typed in the showing page (a form half filled): it is not refreshed under the user.
  function activeViewIsEdited() {
    const view = detailOpen ? getDetailBodyEl() : getPaneEl(activeTab);
    return Boolean(view && view.dataset.userEdited === "1");
  }

  document.addEventListener(
    "input",
    (e) => {
      const view = e.target && e.target.closest && e.target.closest(".shell-pane, #shellDetailBody");
      if (view) view.dataset.userEdited = "1";
    },
    true
  );

  // Back online after a page could not be loaded: load it now (audit P4.4).
  window.addEventListener("online", () => {
    if (lastLoadFailed && !activeViewIsEdited()) refreshCurrent();
  });

  // Back in the app after more than 3 minutes away (another app, the phone locked): the page may be old.
  const REVALIDATE_AFTER_HIDDEN_MS = 3 * 60 * 1000;
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      return;
    }
    if (hiddenAt && Date.now() - hiddenAt > REVALIDATE_AFTER_HIDDEN_MS && !activeViewIsEdited()) {
      hiddenAt = 0;
      refreshCurrent();
    }
  });

  // Pull down at the top of a page to refresh it, in the installed app (a browser has its own).
  function isStandaloneApp() {
    return Boolean((window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true);
  }

  function bindPullToRefresh() {
    const PULL_PX = 70;
    let startY = null;
    // The frame's indicator (views/app-shell.ejs #sdPtr: a refresh icon in a circle).
    const indicator = document.getElementById("sdPtr");
    const view = () => (detailOpen ? getDetailBodyEl() : getPaneEl(activeTab));
    const hide = () => {
      if (indicator) indicator.classList.remove("is-pulling", "is-ready");
    };
    document.addEventListener(
      "touchstart",
      (e) => {
        startY = null;
        if (!isStandaloneApp() || e.touches.length !== 1) return;
        const v = view();
        if (!v || v.scrollTop > 0 || !v.contains(e.target)) return;
        startY = e.touches[0].clientY;
      },
      { passive: true }
    );
    document.addEventListener(
      "touchmove",
      (e) => {
        if (startY === null) return;
        const dy = e.touches[0].clientY - startY;
        if (dy < 12 || !indicator) return;
        indicator.classList.add("is-pulling");
        indicator.classList.toggle("is-ready", dy >= PULL_PX);
      },
      { passive: true }
    );
    document.addEventListener(
      "touchend",
      () => {
        if (startY === null) return;
        startY = null;
        const ready = Boolean(indicator && indicator.classList.contains("is-ready"));
        hide();
        if (ready) refreshCurrent();
      },
      { passive: true }
    );
  }
  bindPullToRefresh();

  function refreshCurrent() {
    if (detailOpen && currentDetailUrl) {
      return loadDetailRoute(currentDetailUrl, {
        forceReload: true,
        replace: true,
        restoreScroll: getCurrentDetailScroll()
      });
    }
    return switchTabInternal(activeTab, paneState[activeTab].url || TAB_DEFAULTS[activeTab], {
      forceReload: true,
      replace: true,
      restoreScroll: getCurrentPaneScroll(),
      silentHaptic: true
    });
  }

  function onAuthChange(singer) {
    try {
      if (singer && singer.id) {
        localStorage.setItem("bp_singer_id", String(singer.id));
        localStorage.setItem("bp_singer_name", singer.name || "");
        localStorage.setItem("bp_singer_gender", singer.gender || "");
        localStorage.setItem("bp_singer_login_time", String(Date.now()));
        localStorage.setItem("bj_singer_id", String(singer.id));
        localStorage.setItem("bj_singer_name", singer.name || "");
      } else {
        localStorage.removeItem("bp_singer_id");
        localStorage.removeItem("bp_singer_name");
        localStorage.removeItem("bp_singer_gender");
        localStorage.removeItem("bj_singer_id");
        localStorage.removeItem("bj_singer_name");
      }
    } catch (_) {}

    // The app bar's avatar: the singer's initial and My Hub, or the sign-in icon.
    const avatar = document.getElementById("shellSingerPill");
    if (avatar) {
      const signedIn = Boolean(singer && singer.name);
      avatar.setAttribute("href", signedIn ? "/singer/hub" : "/singer/login");
      avatar.setAttribute("aria-label", signedIn ? i18n.t("common.avatar.hub", { name: singer.name }) : i18n.t("common.signIn"));
      if (signedIn) avatar.setAttribute("data-nav-tab", "hub");
      else avatar.removeAttribute("data-nav-tab");
      const mark = document.getElementById("shellSingerPillInitial");
      if (mark && signedIn) {
        const initial = document.createElement("span");
        initial.className = "sd-avatar sd-tone-other";
        initial.id = "shellSingerPillInitial";
        initial.setAttribute("aria-hidden", "true");
        initial.textContent = singer.name.trim().charAt(0).toUpperCase();
        mark.replaceWith(initial);
      } else if (mark && !signedIn && mark.classList.contains("sd-avatar")) {
        // (The icon's markup comes from the server's sprite helper; until the next page load, a neutral mark.)
        mark.textContent = "?";
      }
    }

    // Mark personalized panes stale so next switch reflects new identity & bookmarks
    signedIn = Boolean(singer && singer.id);
    markStale(["home", "bank", "singer", "hub"]);
    invalidateFragmentCache();
    if (signedIn) leaveSignInPages();
  }

  // The old sidebar drawer is gone (redesign R1: the rail on desktop, the dock on phones). Pages that still call
  // these get nothing done and no error.
  function toggleShellSidebar() {}
  function closeShellSidebar() {}

  // ── Global Link & Shell UI Event Delegation ──────────────────────────────
  document.addEventListener("touchend", (e) => {
    const audioCloseBtn = e.target && e.target.closest ? e.target.closest(".audio-close-bar-btn") : null;
    if (audioCloseBtn) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (window.SessionAudioPlayer && typeof window.SessionAudioPlayer.close === "function") {
        window.SessionAudioPlayer.close();
      } else if (typeof window.closeSessionAudioPlayer === "function") {
        window.closeSessionAudioPlayer();
      } else {
        const bar = document.getElementById("stickySessionAudioBar");
        if (bar) {
          bar.classList.remove("is-visible");
          bar.style.setProperty("display", "none", "important");
          bar.style.setProperty("visibility", "hidden", "important");
        }
      }
    }
  }, { passive: false });

  document.addEventListener("click", (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

    // 0. Sticky audio player close button
    const audioCloseBtn = e.target && e.target.closest ? e.target.closest(".audio-close-bar-btn") : null;
    if (audioCloseBtn) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (window.SessionAudioPlayer && typeof window.SessionAudioPlayer.close === "function") {
        window.SessionAudioPlayer.close();
      } else if (typeof window.closeSessionAudioPlayer === "function") {
        window.closeSessionAudioPlayer();
      } else {
        const bar = document.getElementById("stickySessionAudioBar");
        if (bar) {
          bar.classList.remove("is-visible");
          bar.style.setProperty("display", "none", "important");
          bar.style.setProperty("visibility", "hidden", "important");
        }
      }
      return;
    }

    if (e.defaultPrevented) return;

    // 1. A tab (the tab bar, the Mark button, the rail, the brand, the avatar): the tab keeps its own page stack,
    //    as in a native tab bar (a second tap on the active tab goes to its root: switchTabInternal); data-nav-url
    //    names a page instead (the brand: always the home page itself).
    const navTab = e.target && e.target.closest ? e.target.closest("[data-nav-tab]") : null;
    if (navTab) {
      e.preventDefault();
      e.stopImmediatePropagation();
      switchTabInternal(navTab.getAttribute("data-nav-tab"), navTab.getAttribute("data-nav-url") || null, {});
      return;
    }

    // 2. A rail entry with its own page (the archives, the bulletins, a report).
    const navRoute = e.target && e.target.closest ? e.target.closest("[data-nav-route]") : null;
    if (navRoute) {
      e.preventDefault();
      e.stopImmediatePropagation();
      navigate(navRoute.getAttribute("href") || navRoute.getAttribute("data-nav-route"), { title: linkTitle(navRoute) });
      return;
    }

    // 3. The detail sheet's back button: one step back.
    const detailBack = e.target && e.target.closest ? e.target.closest("#shellDetailBackBtn, .shell-detail-back-btn") : null;
    if (detailBack) {
      e.preventDefault();
      e.stopImmediatePropagation();
      back();
      return;
    }

    const anchor = e.target && e.target.closest ? e.target.closest("a") : null;
    if (!anchor) return;
    if (anchor.hasAttribute("download") || anchor.hasAttribute("data-no-shell")) return;
    const targetAttr = anchor.getAttribute("target");
    if (targetAttr && targetAttr !== "_self") return;

    const rawHref = anchor.getAttribute("href") || "";
    if (
      !rawHref ||
      rawHref.startsWith("#") ||
      rawHref.startsWith("javascript:") ||
      rawHref.startsWith("mailto:") ||
      rawHref.startsWith("tel:") ||
      rawHref.startsWith("whatsapp:")
    ) {
      return;
    }

    let dest;
    try {
      dest = new URL(anchor.href, window.location.origin);
    } catch (_) {
      return;
    }
    if (dest.origin !== window.location.origin) return;

    if (isBypassPath(dest.pathname)) {
      return; // allow normal top-level browser navigation
    }

    dismissActiveModals();
    e.preventDefault();
    navigate(dest.pathname + dest.search + dest.hash, { title: linkTitle(anchor) });
  });

  // What a link says, for the detail sheet's title while its page loads: its label or short text, else nothing
  // (the sheet then says "Loading…").
  function linkTitle(el) {
    const label = (el.getAttribute("data-title") || el.getAttribute("aria-label") || el.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    return label.length > 1 && label.length <= 60 ? label : "";
  }

  document.addEventListener("submit", (e) => {
    if (e.defaultPrevented) return;
    const form = e.target;
    if (!form || form.tagName !== "FORM") return;
    if (form.hasAttribute("data-no-shell")) return;
    if (form.getAttribute("target") && form.getAttribute("target") !== "_self") return;
    if ((form.getAttribute("enctype") || "").toLowerCase() === "multipart/form-data") return;

    const rawAction = form.getAttribute("action") || window.location.pathname;
    let dest;
    try {
      dest = new URL(rawAction, window.location.origin);
    } catch (_) {
      return;
    }
    if (dest.origin !== window.location.origin) return;
    if (isBypassPath(dest.pathname)) return;

    const method = (form.getAttribute("method") || "GET").toUpperCase();

    if (method === "GET") {
      e.preventDefault();
      const fd = new FormData(form);
      const params = new URLSearchParams();
      for (const [k, v] of fd.entries()) {
        if (typeof v === "string") params.append(k, v);
      }
      const qs = params.toString();
      navigate(dest.pathname + (qs ? "?" + qs : ""));
      return;
    }

    // Intercept Mark Bhajan POST (/submit-form) seamlessly inside #pane-singer
    if (method === "POST" && dest.pathname.toLowerCase() === "/submit-form") {
      e.preventDefault();
      const fd = new FormData(form);
      const bodyParams = new URLSearchParams();
      for (const [k, v] of fd.entries()) {
        if (typeof v === "string") bodyParams.append(k, v);
      }

      const submitBtn = form.querySelector('button[type="submit"], input[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
      }

      markStale(["home", "plan", "hub"]);
      invalidateFragmentCache();

      Promise.resolve(
        switchTabInternal("singer", dest.pathname, {
          forceReload: true,
          silentHaptic: true,
          fetchOptions: {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "X-CSRF-Token": getCsrfToken()
            },
            body: bodyParams.toString()
          }
        })
      ).then(() => {
        // Still the same form on the page: nothing came back (no connection). Say so, and let it be sent
        // again (audit P4.2: the button stayed disabled and nothing happened).
        if (form.isConnected) {
          if (submitBtn) submitBtn.disabled = false;
          delete form.dataset.submitting;
          showShellToast(i18n.t("js.shell.formFailed"));
        }
      });
    }
  });

  // ── Browser History Popstate Handler ─────────────────────────────────────
  // A dialog, sheet or panel open: Back closes it and the page stays (it used to close it and also leave
  // the page). The entry Back took away is put back.
  const OVERLAY_SELECTOR = "#audioMarkersModal.is-open, " + OPEN_DIALOGS;
  let lastEntry = { state: window.history.state, url: window.location.href };
  function rememberEntry() {
    lastEntry = { state: window.history.state, url: window.location.href };
  }

  function closeOverlays() {
    dismissActiveModals();
    try {
      if (typeof window.closeNotifPanel === "function") window.closeNotifPanel();
    } catch (_) {}
    try {
      if (window.SessionAudioPlayer && typeof window.SessionAudioPlayer.closeMarkersMenu === "function") {
        window.SessionAudioPlayer.closeMarkersMenu();
      }
    } catch (_) {}
    document.querySelectorAll(".tanpura-popover.open").forEach((el) => el.classList.remove("open"));
  }

  window.addEventListener("popstate", (e) => {
    if (document.querySelector(OVERLAY_SELECTOR)) {
      closeOverlays();
      try {
        window.history.pushState(lastEntry.state, "", lastEntry.url);
      } catch (_) {}
      return;
    }
    dismissActiveModals();
    const state = e.state;
    rememberEntry();
    const browserUrl = window.location.pathname + window.location.search + window.location.hash;

    if (state && state.__bpShell) {
      historySeq = typeof state.seq === "number" ? state.seq : 1;

      if (state.detailUrl) {
        if (state.tab && state.tab !== activeTab) {
          activeTab = state.tab;
          setActivePaneDom(activeTab);
        }
        loadDetailRoute(state.detailUrl, {
          fromPopState: true,
          restoreScroll: state.detailScroll || 0
        });
        return;
      }

      if (detailOpen) {
        closeDetailSheetDom();
      }

      const targetTab = state.tab || mapPathToTab(window.location.pathname);
      const targetTabUrl = state.tabUrl || browserUrl || TAB_DEFAULTS[targetTab];
      switchTabInternal(targetTab, targetTabUrl, {
        fromPopState: true,
        restoreScroll: typeof state.paneScroll === "number" ? state.paneScroll : 0,
        silentHaptic: true
      });
      return;
    }

    // Fallback if browser popped to an untagged history entry
    const path = window.location.pathname;
    if (isDetailRoute(path)) {
      loadDetailRoute(browserUrl, { fromPopState: true });
    } else {
      if (detailOpen) closeDetailSheetDom();
      switchTabInternal(mapPathToTab(path), browserUrl, {
        fromPopState: true,
        silentHaptic: true
      });
    }
  });

  // Escape closes the detail sheet when no modal, panel or dialog is open on top of it (a dialog closes itself).
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!detailOpen) return;
    const openModal = document.querySelector(
      ".modal.show, .lyrics-modal-backdrop.active, .notif-panel.open, .tanpura-popover.open, dialog[open], " +
        "#audioMarkersModal.is-open"
    );
    if (openModal) return;
    e.preventDefault();
    closeDetail();
  });

  // The frame's actions (public/js/ui/ui.js data-action: no inline handlers, redesign R1.7).
  if (window.BPUI && typeof window.BPUI.on === "function") {
    window.BPUI.on("detail-close", () => closeDetail());
    window.BPUI.on("shell-refresh", () => refreshCurrent());
  }

  // Keep pane scroll snapshots fresh during passive scrolling
  let scrollSaveTimer = null;
  document.addEventListener(
    "scroll",
    (e) => {
      const t = e.target;
      if (!t || !t.classList) return;
      if (t.classList.contains("shell-pane") && t.classList.contains("active-pane")) {
        paneState[activeTab].scrollTop = t.scrollTop;
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = setTimeout(snapshotScrollToCurrentHistory, 250);
      } else if (t.id === "shellDetailBody" && detailOpen) {
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = setTimeout(snapshotScrollToCurrentHistory, 250);
      }
    },
    { capture: true, passive: true }
  );

  // Service Worker Push Notification Click Message
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data && e.data.type === "BP_NAVIGATE" && e.data.url) {
        navigate(e.data.url);
      }
    });
  }

  // (The theme: public/js/ui/theme-init.js, in <head>; redesign R0.5.)

  // ── Public Global API (including backward-compatible helpers) ────────────
  window.switchTab = function (tabKey, targetUrl, skipHistory) {
    if (targetUrl && isDetailRoute(extractPathname(targetUrl))) {
      return loadDetailRoute(targetUrl, { replace: Boolean(skipHistory) });
    }
    return switchTabInternal(tabKey, targetUrl, { replace: Boolean(skipHistory) });
  };

  // For today's pages that still call them. A tab keeps its own page stack, like a native tab bar (a second tap on
  // the active tab goes to its root: switchTabInternal).
  window.handleNavClick = function (tabKey, targetUrl, evt) {
    if (evt && evt.preventDefault) evt.preventDefault();
    return switchTabInternal(tabKey, null, {});
  };

  window.handleDeepLink = function (routePath, tabKey, evt) {
    if (evt && evt.preventDefault) evt.preventDefault();
    if (routePath && isDetailRoute(extractPathname(routePath))) {
      return loadDetailRoute(routePath, {});
    }
    return switchTabInternal(tabKey || mapPathToTab(routePath), routePath, {});
  };

  window.toggleShellSidebar = toggleShellSidebar;
  window.closeShellSidebar = closeShellSidebar;

  window.AppShell = {
    navigate,
    switchTab: window.switchTab,
    back,
    closeDetail,
    refreshCurrent,
    markStale,
    invalidateCache: invalidateFragmentCache,
    toast: showShellToast,
    noteServerVersion,
    onAuthChange,
    syncContextualWidgets,
    prefetchTab,
    prefetchRoute,
    dismissActiveModals,
    isActive: true,
    getState: () => ({
      activeTab,
      detailOpen,
      currentDetailUrl,
      paneUrl: paneState[activeTab]?.url
    })
  };

  // ── Boot Initial Route ───────────────────────────────────────────────────
  // Moves a server-rendered detail page from the parent tab's pane into the detail sheet, as if it
  // had been opened inside the app. Returns false when there is no sheet to move it into.
  function mountSsrDetail(pane, url) {
    const body = getDetailBodyEl();
    const sheet = getDetailSheetEl();
    if (!pane || !body || !sheet) return false;
    const fragRoot = pane.querySelector(".shell-fragment-root");
    const pageTitle = (fragRoot && fragRoot.getAttribute("data-page-title")) || document.title || DETAILS;
    const csrfToken = fragRoot && fragRoot.getAttribute("data-csrf-token");
    if (csrfToken) setCsrfToken(csrfToken);

    const source = fragRoot || pane;
    const nodes = document.createDocumentFragment();
    while (source.firstChild) nodes.appendChild(source.firstChild);
    pane.innerHTML = "";
    body.innerHTML = "";
    body.appendChild(nodes);

    // Already in place at page load: no slide-in.
    sheet.style.transition = "none";
    openDetailSheetDom(pageTitle);
    void sheet.offsetWidth;
    requestAnimationFrame(() => {
      sheet.style.transition = "";
    });

    currentDetailUrl = url;
    currentDetailTitle = pageTitle;
    detailStartDepth = null; // a page opened from outside: closing it shows its tab in its place
    setDetailTitle(pageTitle, false);
    updateDocumentTitle(pageTitle);
    scrollHashOrTop(body, url);
    if (typeof window.initPageEnhancements === "function") {
      try {
        window.initPageEnhancements(body, url);
      } catch (e) {
        console.warn("[AppShell] initPageEnhancements SSR detail error:", e);
      }
    }
    applyReportDots();
    syncNavIndicators(activeTab);
    syncContextualWidgets();
    commitNavigationHistory(url, true);
    return true;
  }

  // Once the app is open and online, the service worker loads ahead what one reaches for offline (S5): Home, the plan,
  // the Songbook, My Hub, one's bhajans; an admin's too (not the /admin pages); not when the phone saves data. Asked of
  // the active worker, which on the app's first opening may not control the page yet.
  function keepPagesForOffline() {
    if (navigator.onLine === false) return;
    if (navigator.connection && navigator.connection.saveData) return;
    const ask = () =>
      navigator.serviceWorker &&
      navigator.serviceWorker.ready.then((registration) => registration.active && registration.active.postMessage({ type: "BP_KEEP_OFFLINE" }), () => {});
    setTimeout(() => {
      if ("requestIdleCallback" in window) window.requestIdleCallback(ask, { timeout: 5000 });
      else ask();
    }, 8000);
  }

  function boot() {
    const bootCfg = window.__SHELL_BOOT__ || {};
    const initialRoute = normalizeInternalUrl(
      bootCfg.initialRoute || window.location.pathname + window.location.search + window.location.hash
    );
    const initPath = extractPathname(initialRoute);
    const bootTab = TAB_KEYS.includes(bootCfg.initialTab)
      ? bootCfg.initialTab
      : mapPathToTab(initPath);

    activeTab = bootTab;
    const bootIsDetail = isDetailRoute(initPath);
    setActivePaneDom(activeTab);
    syncNavIndicators(activeTab);

    // Check if initial pane has Server-Side Rendered (SSR) HTML
    const activePane = getPaneEl(activeTab);
    const hasSsrContent = Boolean(
      activePane &&
        (activePane.querySelector(".shell-fragment-root") ||
          activePane.querySelector(".dashboard-page, .zen-unified-deck") ||
          activePane.children.length > 0)
    );

    // A cold load of a detail route (/bhajan/42 from a shared link, a notification or a refresh): the
    // server rendered the page into the parent tab's pane, but it belongs in the detail sheet. Move it
    // there (no second request); the pane loads its own tab page while idle (warmFn below). Before,
    // the sheet opened empty on top of it and took every tap meant for the page.
    const bootDetailMounted = bootIsDetail && hasSsrContent && mountSsrDetail(activePane, initialRoute);

    if (hasSsrContent && !bootDetailMounted) {
      paneState[activeTab].loaded = true;
      paneState[activeTab].stale = false;
      paneState[activeTab].url = initialRoute;
      paneState[activeTab].title = document.title;

      const fragRoot = activePane.querySelector(".shell-fragment-root");
      if (fragRoot) {
        const pageTitle = fragRoot.getAttribute("data-page-title");
        if (pageTitle) updateDocumentTitle(pageTitle);
        const csrfToken = fragRoot.getAttribute("data-csrf-token");
        if (csrfToken) setCsrfToken(csrfToken);
      }

      if (typeof window.initPageEnhancements === "function") {
        try {
          window.initPageEnhancements(activePane);
        } catch (e) {
          console.warn("[AppShell] initPageEnhancements SSR error:", e);
        }
      }
      applyReportDots();
      syncContextualWidgets();
    }

    if (bootIsDetail) {
      // Deep-linked directly onto a detail view (e.g. /bhajan/42 or /database): the sheet shows it
      // (moved above, or fetched now), and the parent tab warms up on idle so Back is instant.
      if (!bootDetailMounted) loadDetailRoute(initialRoute, { replace: true });
      const warmFn = () => {
        if (!paneState[activeTab].loaded) {
          const pane = getPaneEl(activeTab);
          if (pane) {
            fetchAndMountFragment(TAB_DEFAULTS[activeTab], pane, null)
              .then((res) => {
                if (res) {
                  paneState[activeTab].loaded = true;
                  paneState[activeTab].url = res.resolvedUrl;
                  paneState[activeTab].title = res.pageTitle;
                }
              })
              .catch(() => {});
          }
        }
      };
      if ("requestIdleCallback" in window) {
        window.requestIdleCallback(warmFn, { timeout: 1500 });
      } else {
        setTimeout(warmFn, 600);
      }
    } else if (!hasSsrContent) {
      switchTabInternal(activeTab, initialRoute, {
        replace: true,
        silentHaptic: true
      });
    } else {
      commitNavigationHistory(initialRoute, true);
    }

    // Schedule background idle pre-warming of remaining tabs for instant 0ms switching
    scheduleIdlePrewarm();
    // Bind touchstart / hover intent preloading for instant responsiveness
    bindNavIntent();

    // Opened with no signal from the copy kept on the phone (S5): said at the top; the page asked for (when the
    // worker gave Home in its place) is shown from its own kept copy.
    const offlineMeta = document.querySelector('meta[name="bp-offline-copy"]');
    const offlineGoto = document.querySelector('meta[name="bp-offline-goto"]');
    if (offlineMeta) {
      lastLoadFailed = true;
      if (hasSsrContent && !bootDetailMounted) showOfflineLine(activePane, offlineMeta.getAttribute("content") || "");
    }
    keepPagesForOffline();

    if (offlineGoto && /^\/[A-Za-z0-9/_.?=&%-]*$/.test(offlineGoto.getAttribute("content") || "")) {
      navigate(offlineGoto.getAttribute("content"), { replace: true });
    } else if (window.__pendingNavRoute) {
      const p = window.__pendingNavRoute;
      window.__pendingNavRoute = null;
      window.handleDeepLink(p.route, p.tab);
    } else if (window.__pendingNavTab) {
      const t = window.__pendingNavTab;
      window.__pendingNavTab = null;
      window.handleNavClick(t);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
