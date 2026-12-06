// ============================================================
// Notification Center Client — Bhajan Planner
// Handles notification bell, panel, push subscription,
// one-time first-visit permission prompt, and device identity
// ============================================================

(function () {
  "use strict";

  // Words: the page's language (window.BPI18n, js.notif.*); a message the server sends is shown as it comes.
  const tr = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);
  const trCount = (key, n) => tr(key, { count: n, n: window.BPI18n ? window.BPI18n.number(n) : String(n) });
  // A phrase put into HTML is escaped first.
  const escapeAttr = (text) =>
    String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // ── Safe UUID generator (supports non-secure HTTP / LAN IP contexts) ──
  function generateUUID() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function getCsrfToken() {
    return (
      window.csrfToken ||
      (document.querySelector('meta[name="csrf-token"]')
        ? document.querySelector('meta[name="csrf-token"]').getAttribute("content")
        : "")
    );
  }

  // ── Device ID management ─────────────────────────────────
  // A new device counts the past week's notifications as unread, not the 60 days the bell keeps (release plan
  // S2.11: a new phone showed every one as unread). bp_device_since is set with the id; a device that had its id
  // before it has none and counts as it did.
  const NEW_DEVICE_UNREAD_DAYS = 7;
  function getDeviceId() {
    let id = localStorage.getItem("bp_device_id");
    if (!id) {
      id = "dev_" + generateUUID();
      localStorage.setItem("bp_device_id", id);
      localStorage.setItem("bp_device_since", new Date(Date.now() - NEW_DEVICE_UNREAD_DAYS * 86400000).toISOString());
    }
    return id;
  }

  const deviceId = getDeviceId();
  window.BP_DEVICE_ID = deviceId;
  function sinceParam() {
    try {
      const since = localStorage.getItem("bp_device_since");
      return since ? `&since=${encodeURIComponent(since)}` : "";
    } catch (_) {
      return "";
    }
  }

  // "Disable notifications" on this device is a choice that stays: while the browser's permission stayed
  // granted, the next page load subscribed again (audit P6.7). Only an explicit "Enable" clears it.
  const OPT_OUT_KEY = "bp_push_opted_out";
  function isOptedOut() {
    try {
      return localStorage.getItem(OPT_OUT_KEY) === "1";
    } catch {
      return false;
    }
  }
  function setOptedOut(optedOut) {
    try {
      if (optedOut) localStorage.setItem(OPT_OUT_KEY, "1");
      else localStorage.removeItem(OPT_OUT_KEY);
    } catch {
      // storage unavailable: nothing to remember
    }
  }

  // ── Web Push helpers (preserves transient user activation & avoids stale key errors) ──
  let cachedVapidPublicKey = null;
  let vapidPrefetchPromise = null;

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i++) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  function arraysEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function getVapidPublicKey() {
    if (!cachedVapidPublicKey) {
      try {
        cachedVapidPublicKey = sessionStorage.getItem("bp_vapid_public_key") || null;
      } catch (_) {}
    }
    if (cachedVapidPublicKey) return Promise.resolve(cachedVapidPublicKey);
    if (!vapidPrefetchPromise) {
      vapidPrefetchPromise = fetch("/api/notifications/vapid-key")
        .then((r) => (r.ok ? r.json() : { publicKey: "" }))
        .then((data) => {
          cachedVapidPublicKey = data && data.publicKey ? String(data.publicKey).trim() : "";
          try {
            if (cachedVapidPublicKey) sessionStorage.setItem("bp_vapid_public_key", cachedVapidPublicKey);
          } catch (_) {}
          return cachedVapidPublicKey;
        })
        .catch(() => "");
    }
    return vapidPrefetchPromise;
  }

  // Start-up work waits until the page has loaded and the browser is idle, so it never competes
  // with the page's own requests.
  function whenIdle(fn) {
    const run = () =>
      "requestIdleCallback" in window ? window.requestIdleCallback(() => fn(), { timeout: 3000 }) : setTimeout(fn, 1200);
    if (document.readyState === "complete") run();
    else window.addEventListener("load", run, { once: true });
  }

  // The key is needed inside the "Enable notifications" tap (waiting for the network there can
  // cost the tap its permission to subscribe on iOS), so it is fetched ahead of time: only where
  // push can work, after the page has loaded, and once per browser session.
  whenIdle(() => {
    const info = getPushSupportInfo();
    if (info.supported && info.permission !== "denied") getVapidPublicKey();
  });

  function getPushSupportInfo() {
    const ua = navigator.userAgent || "";
    const isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
    const isStandalone =
      Boolean(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
      window.navigator.standalone === true;
    const isLocalhost =
      location.hostname === "localhost" ||
      location.hostname === "127.0.0.1" ||
      location.hostname === "[::1]";
    const hasApis =
      "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
    const permission = "Notification" in window ? Notification.permission : "unsupported";
    return {
      supported: hasApis && (window.isSecureContext || isLocalhost),
      hasApis,
      isSecureContext: Boolean(window.isSecureContext || isLocalhost),
      isIOS,
      isStandalone,
      needsIosInstall: isIOS && !isStandalone,
      permission
    };
  }

  async function subscribeDevice(options) {
    const opts = options || {};
    const requestPermission = opts.requestPermission !== false;
    // A subscribe that may ask for permission is the person's own tap on "Enable": it ends an opt-out.
    if (requestPermission) setOptedOut(false);
    const info = getPushSupportInfo();

    if (!info.isSecureContext) {
      return {
        ok: false,
        reason: "insecure_context",
        message: tr("js.notif.insecure")
      };
    }
    if (info.needsIosInstall) {
      return {
        ok: false,
        reason: "ios_install_required",
        message: tr("js.notif.iosFirst")
      };
    }
    if (!info.hasApis) {
      return {
        ok: false,
        reason: "unsupported",
        message: tr("js.notif.unsupported")
      };
    }

    // Request permission synchronously before any network await so mobile browsers preserve user gesture
    let perm = Notification.permission;
    if (requestPermission && perm === "default") {
      try {
        perm = await Notification.requestPermission();
      } catch (_) {
        perm = Notification.permission;
      }
    }

    if (perm === "denied") {
      return {
        ok: false,
        reason: "permission_denied",
        message: tr("js.notif.denied")
      };
    }
    if (perm !== "granted") {
      return {
        ok: false,
        reason: "permission_dismissed",
        message: tr("js.notif.dismissed")
      };
    }

    const publicKey = await getVapidPublicKey();
    if (!publicKey) {
      return {
        ok: false,
        reason: "vapid_missing",
        message: tr("js.notif.vapid")
      };
    }

    let reg;
    try {
      reg = window.BPWaitForServiceWorker
        ? await window.BPWaitForServiceWorker(8000)
        : await navigator.serviceWorker.ready;
    } catch (swErr) {
      return {
        ok: false,
        reason: "sw_unavailable",
        message: tr("js.notif.starting"),
        error: swErr
      };
    }

    const targetKeyBytes = urlBase64ToUint8Array(publicKey);

    try {
      const existingSub = await reg.pushManager.getSubscription();
      if (existingSub) {
        const existingKeyBuf = existingSub.options && existingSub.options.applicationServerKey;
        const existingBytes = existingKeyBuf ? new Uint8Array(existingKeyBuf) : null;
        if (existingBytes && arraysEqual(existingBytes, targetKeyBytes)) {
          return { ok: true, subscription: existingSub.toJSON() };
        }
        await existingSub.unsubscribe().catch(() => {});
      }

      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: targetKeyBytes
      });
      return { ok: true, subscription: sub.toJSON() };
    } catch (subErr) {
      if (subErr && subErr.name === "InvalidStateError") {
        try {
          const staleSub = await reg.pushManager.getSubscription();
          if (staleSub) await staleSub.unsubscribe();
          const retrySub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: targetKeyBytes
          });
          return { ok: true, subscription: retrySub.toJSON() };
        } catch (retryErr) {
          console.warn("[Push] subscribe failed:", retryErr);
          return {
            ok: false,
            reason: "subscribe_failed",
            message: tr("js.notif.failed"),
            error: retryErr
          };
        }
      }
      // The browser's own words are for developers: the console has them, the person gets plain ones.
      console.warn("[Push] subscribe failed:", subErr);
      return {
        ok: false,
        reason: "subscribe_failed",
        message: tr("js.notif.failed"),
        error: subErr
      };
    }
  }

  async function syncPushSubscriptionToServer(subscription) {
    const res = await fetch("/api/notifications/subscribe", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": getCsrfToken()
      },
      body: JSON.stringify({
        device_id: deviceId,
        subscription: subscription || null,
        // The address this browser had before: proves it is the same browser when it changed (P2.12).
        previous_endpoint: (() => {
          try {
            return localStorage.getItem("bp_last_push_endpoint") || "";
          } catch (_) {
            return "";
          }
        })()
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success && subscription && subscription.endpoint) {
      try {
        localStorage.setItem("bp_last_push_endpoint", subscription.endpoint);
      } catch (_) {}
    }
    return { ok: res.ok && Boolean(data.success), status: res.status, data };
  }

  async function enableNativePushOneTap() {
    const subRes = await subscribeDevice({ requestPermission: true });
    if (!subRes.ok) return subRes;
    const syncRes = await syncPushSubscriptionToServer(subRes.subscription);
    if (!syncRes.ok) {
      return {
        ok: false,
        reason: syncRes.status === 401 ? "auth_required" : "sync_failed",
        message: (syncRes.data && syncRes.data.error) || tr("js.notif.failed")
      };
    }
    return { ok: true, subscription: subRes.subscription, data: syncRes.data };
  }

  async function autoSyncIfGranted() {
    if (isOptedOut()) return;
    const info = getPushSupportInfo();
    if (!info.supported || info.permission !== "granted") return;
    try {
      const statusRes = await fetch(
        `/api/notifications/subscription-status?device_id=${encodeURIComponent(deviceId)}`,
        { credentials: "same-origin" }
      );
      if (!statusRes.ok) return;
      const status = await statusRes.json();
      if (!status.vapidConfigured || (!status.subscribed && !status.hasSessionSinger)) return;

      const reg = window.BPWaitForServiceWorker
        ? await window.BPWaitForServiceWorker(8000)
        : await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      const lastEndpoint = localStorage.getItem("bp_last_push_endpoint") || "";

      if (!status.hasNativePush || !existing || existing.endpoint !== lastEndpoint) {
        const subRes = await subscribeDevice({ requestPermission: false });
        if (subRes.ok && subRes.subscription) {
          await syncPushSubscriptionToServer(subRes.subscription);
        }
      }
    } catch (_) {}
  }

  window.BPPush = {
    getDeviceId,
    getVapidPublicKey,
    getSupportInfo: getPushSupportInfo,
    subscribeDevice,
    syncToServer: syncPushSubscriptionToServer,
    enableNativePushOneTap,
    autoSyncIfGranted,
    isOptedOut,
    setOptedOut
  };

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (!event.data) return;
      if (event.data.type === "BP_PUSH_RECEIVED") {
        if (typeof updateUnreadCount === "function") updateUnreadCount();
        if (panel && panel.classList.contains("open") && typeof loadNotifications === "function") {
          loadNotifications();
        }
      } else if (event.data.type === "BP_PUSH_SUBSCRIPTION_CHANGED" && event.data.subscription) {
        syncPushSubscriptionToServer(event.data.subscription).catch(() => {});
      } else if (event.data.type === "BP_NOTIF_OPENED" && Number.isInteger(event.data.id) && event.data.id > 0) {
        // The push was opened (public/sw.js): it is read (release plan S2.11).
        if (typeof window._notifMarkRead === "function") window._notifMarkRead(event.data.id);
      }
    });
  }

  // ── DOM elements (supports both App Shell header bell and standalone floating bell) ──
  const bellButtons = [
    document.getElementById("shellNotifBtn"),
    document.getElementById("notifBellBtn")
  ].filter(Boolean);
  const badges = [
    document.getElementById("shellNotifBadge"),
    document.getElementById("notifBadge")
  ].filter(Boolean);
  const bellBtn = bellButtons[0];
  const panel = document.getElementById("notifPanel");
  const panelBody = document.getElementById("notifPanelBody");
  const overlay = document.getElementById("notifOverlay");
  const closeBtn = document.getElementById("notifCloseBtn");
  const markAllBtn = document.getElementById("notifMarkAllRead");

  if (!bellBtn || !panel) return; // Admin pages don't have the user notification bell

  // In the app shell the panel is a sheet (<dialog>, views/partials/notification-bell.ejs); on the other pages it is
  // the old panel. Both keep the same ids.
  const isSheet = panel.tagName === "DIALOG";

  // Prevent double-binding if script runs more than once
  if (bellBtn.dataset.notifBound === "1") return;
  bellButtons.forEach((b) => {
    b.dataset.notifBound = "1";
  });

  function setBadgeCount(count) {
    // The bell's name says the number its badge shows ("Notifications, 2 new"), so what is seen is what is read.
    const shown = count > 99 ? "99+" : String(count);
    bellButtons.forEach((b) => b.setAttribute("aria-label", count > 0 ? tr("js.notif.bellNew", { n: shown }) : tr("common.notifications")));
    badges.forEach((b) => {
      if (count > 0) {
        b.textContent = shown;
        b.classList.add("has-unread");
        b.hidden = false;
        b.style.display = "flex";
      } else {
        b.textContent = "";
        b.classList.remove("has-unread");
        b.hidden = true;
        b.style.display = "none";
      }
    });
  }

  // ── Unread count polling ─────────────────────────────────
  function updateUnreadCount() {
    if (document.hidden) return;
    fetch(`/api/notifications/unread-count?device_id=${encodeURIComponent(deviceId)}${sinceParam()}`)
      .then((r) => r.json())
      .then((data) => {
        setBadgeCount(data.count || 0);
      })
      .catch(() => {});
  }

  // First count once the page is idle, then every minute while visible, and on coming back.
  whenIdle(updateUnreadCount);
  setInterval(updateUnreadCount, 60000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) updateUnreadCount();
  });

  // ── Time formatting ──────────────────────────────────────
  function timeAgo(dateStr) {
    const now = new Date();
    const date = new Date(dateStr);
    const diffMs = now - date;
    const diffMin = Math.floor(diffMs / 60000);
    const diffHr = Math.floor(diffMs / 3600000);
    const diffDay = Math.floor(diffMs / 86400000);

    if (diffMin < 1) return tr("js.notif.justNow");
    if (diffMin < 60) return trCount("js.notif.minutes", diffMin);
    if (diffHr < 24) return trCount("js.notif.hours", diffHr);
    if (diffDay < 7) return diffDay === 1 ? tr("js.notif.yesterday") : trCount("js.notif.days", diffDay);
    return window.BPI18n ? window.BPI18n.date(date, "dayMonthShort") : date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  }

  // ── The sheet's icons ────────────────────────────────────
  // From the icon sprite (services/icons.js), as the views draw them; a notification's type picks one.
  const NOTIF_ICONS = {
    deadline_reminder: "clock",
    schedule_published: "plan",
    session_audio_published: "headphones",
    partner_bhajan: "users",
    bulletin_published: "megaphone",
    custom: "megaphone"
  };

  function spriteIcon(name, size) {
    const use = document.querySelector('use[href*="icons.svg"]');
    const sprite = use ? use.getAttribute("href").split("#")[0] : "/images/icons.svg?v=9";
    return (
      `<svg class="sd-icon" width="${size}" height="${size}" aria-hidden="true" focusable="false" fill="none" ` +
      `stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><use href="${sprite}#${name}"></use></svg>`
    );
  }

  // An empty or failed list in the sheet (fixed words only).
  function sheetNote(iconName, title, text) {
    return (
      `<div class="sd-empty"><span class="sd-empty__icon">${spriteIcon(iconName, 24)}</span>` +
      `<p class="sd-subheading">${title}</p><p class="sd-meta">${text}</p></div>`
    );
  }

  // One notification as a row of the sheet's list. Built with DOM calls: a stored link or text never becomes markup.
  function sheetRow(n) {
    const row = document.createElement("li");
    row.className = "sd-row sd-notif";
    const main = document.createElement("div");
    main.className = "sd-row__main";
    const icon = document.createElement("span");
    icon.className = "sd-notif__icon";
    icon.innerHTML = spriteIcon(NOTIF_ICONS[n.type] || "bell", 20); // a fixed name from the list above
    const path = sameSitePath(n.link);
    const body = document.createElement(path ? "a" : "div");
    body.className = path ? "sd-row__body sd-row__link" : "sd-row__body";
    if (path) body.setAttribute("href", path);
    body.dataset.id = String(n.id);
    [
      ["sd-notif__title", n.title],
      ["sd-notif__text", n.body],
      ["sd-row__meta", timeAgo(n.createdAt)]
    ].forEach(([className, text]) => {
      if (!text) return;
      const line = document.createElement("span");
      line.className = className;
      line.textContent = text;
      body.appendChild(line);
    });
    main.append(icon, body);
    row.appendChild(main);
    return row;
  }

  // ── Type icons ───────────────────────────────────────────
  function getTypeIcon(type) {
    switch (type) {
      case "deadline_reminder":
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>';
      case "schedule_published":
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
      case "session_audio_published":
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
      case "partner_bhajan":
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>';
      case "bulletin_published":
      case "custom":
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
      case "test":
      default:
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
    }
  }

  // ── Mark all as read silently ────────────────────────────
  function markAllAsReadSilently() {
    setBadgeCount(0);

    fetch("/api/notifications/mark-all-read", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": getCsrfToken()
      },
      body: JSON.stringify({ device_id: deviceId })
    })
      .then(() => {
        updateUnreadCount();
      })
      .catch(() => {});
  }

  // ── Load notifications ───────────────────────────────────
  function loadNotifications() {
    if (isSheet) {
      panelBody.setAttribute("aria-busy", "true");
      panelBody.innerHTML =
        `<div class="sd-notif-sheet__loading" aria-label="${escapeAttr(tr("js.notif.loading"))}">` +
        '<div class="sd-skeleton sd-placeholder__row"></div>'.repeat(3) +
        "</div>";
    } else {
      panelBody.innerHTML = '<div class="notif-loading">' + escapeAttr(tr("js.notif.loading")) + "</div>";
    }

    fetch(`/api/notifications?device_id=${encodeURIComponent(deviceId)}${sinceParam()}`)
      .then((r) => r.json())
      .then((data) => {
        const notifications = data.notifications || [];

        if (isSheet) {
          panelBody.setAttribute("aria-busy", "false");
          if (notifications.length === 0) {
            panelBody.innerHTML = sheetNote("bell", escapeAttr(tr("js.notif.nothing")), escapeAttr(tr("js.notif.nothingText")));
            return;
          }
          const list = document.createElement("ul");
          list.className = "sd-list sd-notif-list";
          list.setAttribute("role", "list");
          notifications.forEach((n) => list.appendChild(sheetRow(n)));
          panelBody.textContent = "";
          panelBody.appendChild(list);
          return;
        }

        if (notifications.length === 0) {
          panelBody.innerHTML = `
            <div class="notif-empty">
              <div class="notif-empty-icon" style="display:flex; justify-content:center; margin-bottom:8px;">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
              </div>
              <div class="notif-empty-text">No notifications yet.<br>You're all caught up!</div>
            </div>
          `;
          return;
        }

        // Built with DOM calls: a stored link or text never becomes markup (audit P2.2).
        const list = document.createDocumentFragment();
        notifications.forEach((n) => {
          const item = document.createElement("a");
          item.className = "notif-item";
          item.setAttribute("href", sameSitePath(n.link) || "#");
          item.dataset.id = String(n.id);
          const icon = document.createElement("div");
          icon.className = "notif-item-icon";
          icon.innerHTML = getTypeIcon(n.type); // fixed SVG markup for each type
          const content = document.createElement("div");
          content.className = "notif-item-content";
          [
            ["notif-item-title", n.title],
            ["notif-item-body", n.body],
            ["notif-item-time", timeAgo(n.createdAt)]
          ].forEach(([className, text]) => {
            const line = document.createElement("div");
            line.className = className;
            line.textContent = text || "";
            content.appendChild(line);
          });
          item.append(icon, content);
          list.appendChild(item);
        });
        panelBody.textContent = "";
        panelBody.appendChild(list);
      })
      .catch(() => {
        if (isSheet) {
          panelBody.setAttribute("aria-busy", "false");
          panelBody.innerHTML = sheetNote("alert", escapeAttr(tr("js.notif.loadFailed")), escapeAttr(tr("js.notif.checkConnection")));
          return;
        }
        panelBody.innerHTML = '<div class="notif-loading">' + escapeAttr(tr("js.notif.loadFailed")) + "</div>";
      });
  }

  // A path on this site, or null ("javascript:", "//elsewhere", "/\\elsewhere" are not).
  function sameSitePath(link) {
    if (typeof link !== "string" || !link.startsWith("/") || link.startsWith("//") || /[\\\s]/.test(link)) return null;
    try {
      const url = new URL(link, window.location.origin);
      return url.origin === window.location.origin ? url.pathname + url.search + url.hash : null;
    } catch (_) {
      return null;
    }
  }


  // ── Mark notification as read ────────────────────────────
  window._notifMarkRead = function (notificationId) {
    fetch("/api/notifications/mark-read", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": getCsrfToken()
      },
      body: JSON.stringify({ notification_id: notificationId, device_id: deviceId })
    })
      .then(() => {
        const item = document.querySelector(`.notif-item[data-id="${notificationId}"]`);
        if (item) {
          item.classList.remove("unread");
          const dot = item.querySelector(".notif-unread-dot");
          if (dot) dot.remove();
        }
        updateUnreadCount();
      })
      .catch(() => {});
  };

  // A page opened from a push carries the notification's id as bp_read (public/sw.js): it is read, and the
  // address loses the id.
  (function markOpenedPushRead() {
    try {
      const url = new URL(window.location.href);
      const id = Number(url.searchParams.get("bp_read"));
      if (!url.searchParams.has("bp_read")) return;
      url.searchParams.delete("bp_read");
      history.replaceState(history.state, "", url.pathname + url.search + url.hash);
      if (Number.isInteger(id) && id > 0) window._notifMarkRead(id);
    } catch (_) {}
  })();

  const pushBanner = document.getElementById("notifPushBanner");
  const pushBannerText = document.getElementById("notifPushBannerText");
  const pushBannerBtn = document.getElementById("notifPushBannerBtn");

  async function refreshPushBanner() {
    if (!pushBanner || !pushBannerText || !pushBannerBtn) return;
    const info = getPushSupportInfo();
    if (!info.isSecureContext) {
      pushBanner.classList.remove("show");
      return;
    }
    if (info.needsIosInstall) {
      pushBannerText.textContent = tr("js.notif.iosBanner");
      pushBannerBtn.textContent = tr("js.notif.how");
      pushBannerBtn.disabled = false;
      pushBannerBtn.onclick = () => {
        closePanel();
        if (window.AppShell && typeof window.AppShell.navigate === "function") {
          window.AppShell.navigate("/notification-settings");
        } else {
          window.location.href = "/notification-settings";
        }
      };
      pushBanner.classList.add("show");
      return;
    }
    if (!info.hasApis) {
      pushBanner.classList.remove("show");
      return;
    }
    if (info.permission === "denied") {
      pushBannerText.textContent = tr("js.notif.offInBrowser");
      pushBannerBtn.textContent = tr("js.notif.settings");
      pushBannerBtn.disabled = false;
      pushBannerBtn.onclick = () => {
        closePanel();
        if (window.AppShell && typeof window.AppShell.navigate === "function") {
          window.AppShell.navigate("/notification-settings");
        } else {
          window.location.href = "/notification-settings";
        }
      };
      pushBanner.classList.add("show");
      return;
    }

    try {
      const res = await fetch(
        `/api/notifications/subscription-status?device_id=${encodeURIComponent(deviceId)}`,
        { credentials: "same-origin" }
      );
      const status = await res.json();
      if (!status.vapidConfigured) {
        pushBanner.classList.remove("show");
        return;
      }
      const needsNativePush = !status.hasNativePush || info.permission !== "granted";
      if (!needsNativePush) {
        pushBanner.classList.remove("show");
        return;
      }

      if (status.subscribed || status.hasSessionSinger) {
        pushBannerText.textContent = tr("js.notif.pushAsk");
        pushBannerBtn.textContent = tr("js.notif.turnOn");
        pushBannerBtn.disabled = false;
        pushBannerBtn.onclick = async () => {
          pushBannerBtn.disabled = true;
          pushBannerBtn.textContent = tr("js.notif.turningOn");
          const out = await enableNativePushOneTap();
          if (out.ok) {
            pushBannerText.textContent = tr("js.notif.pushDone");
            pushBannerBtn.textContent = tr("js.notif.on");
            setTimeout(() => pushBanner.classList.remove("show"), 1600);
          } else {
            pushBannerBtn.disabled = false;
            pushBannerBtn.textContent = tr("js.notif.tryAgain");
            pushBannerText.textContent = out.message || tr("js.notif.notOn");
          }
        };
      } else {
        pushBannerText.textContent = tr("js.notif.pushSetUp");
        pushBannerBtn.textContent = tr("js.notif.setUp");
        pushBannerBtn.disabled = false;
        pushBannerBtn.onclick = () => {
          closePanel();
          if (window.AppShell && typeof window.AppShell.navigate === "function") {
            window.AppShell.navigate("/notification-settings");
          } else {
            window.location.href = "/notification-settings";
          }
        };
      }
      pushBanner.classList.add("show");
    } catch (_) {
      pushBanner.classList.remove("show");
    }
  }

  // ── Panel open/close ─────────────────────────────────────
  function isPanelOpen() {
    return isSheet ? panel.open : panel.classList.contains("open");
  }

  // from: what opened it (the bell), where the focus goes back to when the sheet closes.
  function openPanel(from) {
    if (isSheet) {
      if (window.BPUI && typeof window.BPUI.openSheet === "function") window.BPUI.openSheet(panel, from);
      else if (!panel.open && typeof panel.showModal === "function") panel.showModal();
    } else {
      panel.classList.add("open");
      if (overlay) overlay.classList.add("show");
    }
    markAllAsReadSilently();
    loadNotifications();
    refreshPushBanner();
  }

  function closePanel() {
    if (isSheet) {
      if (!panel.open) return;
      if (window.BPUI && typeof window.BPUI.closeSheet === "function") window.BPUI.closeSheet(panel);
      else panel.close();
      return;
    }
    panel.classList.remove("open");
    if (overlay) overlay.classList.remove("show");
  }

  function handleBellToggle(e) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (isPanelOpen()) {
      closePanel();
    } else {
      openPanel(e && e.currentTarget);
    }
  }

  bellButtons.forEach((b) => b.addEventListener("click", handleBellToggle));
  // The sheet's close button is a data-action (BPUI closes it); the old panel's is bound here.
  if (closeBtn && !isSheet) closeBtn.addEventListener("click", closePanel);
  if (overlay) overlay.addEventListener("click", closePanel);
  // A link in the panel (a notification, the settings, the reports) closes it first; the router then opens the page.
  panel.addEventListener("click", (e) => {
    if (e.target.closest(".notif-settings-link, a[href]")) closePanel();
  });
  window.openNotifPanel = openPanel;
  window.closeNotifPanel = closePanel;

  if (markAllBtn) {
    markAllBtn.style.display = "none";
    markAllBtn.addEventListener("click", () => {
      markAllAsReadSilently();
      document.querySelectorAll(".notif-item.unread").forEach((el) => {
        el.classList.remove("unread");
        const dot = el.querySelector(".notif-unread-dot");
        if (dot) dot.remove();
      });
    });
  }

  // ============================================================
  // ONE-TIME FIRST-VISIT PERMISSION PROMPT
  // ============================================================
  function initFirstVisitPrompt() {
    const curPath = window.location.pathname || "/";
    if (/^\/(admin|forgot-password|singer\/login)/.test(curPath)) return;

    const PROMPT_KEY = "bp_notif_prompt_shown";
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.has("reset_notif")) {
      localStorage.removeItem(PROMPT_KEY);
      localStorage.removeItem("bp_device_id");
    }
    const alreadyHandled = localStorage.getItem(PROMPT_KEY);
    if (alreadyHandled) return;

    // Never stack two blocking modals on top of fresh first-time visitors
    const whatsNewSeen = localStorage.getItem("bp_whats_new_2026_12_new_look") === "true";
    if (!whatsNewSeen) return;

    const promptOverlay = document.getElementById("notifPromptOverlay");
    const singerSelect = document.getElementById("notifPromptSingerSelect");
    const enableBtn = document.getElementById("notifPromptEnableBtn");
    const dismissBtn = document.getElementById("notifPromptDismissBtn");

    const pinSection = document.getElementById("notifPromptPinSection");
    const pinInput = document.getElementById("notifPromptPinInput");
    const pinLabel = document.getElementById("notifPromptPinLabel");
    const pinNotice = document.getElementById("notifPromptPinNotice");
    const pinDesc = document.getElementById("notifPromptPinDesc");
    const pinReminder = document.getElementById("notifPromptPinReminder");
    const pinHelp = document.getElementById("notifPromptPinHelp");
    const pinError = document.getElementById("notifPromptPinError");
    const pinToggleBtn = document.getElementById("notifPromptPinToggleBtn");

    if (!promptOverlay || !singerSelect || !enableBtn || !dismissBtn) return;

    const ENABLE_LABEL = tr("js.rem.enable");
    // In the app shell the prompt is a sheet (<dialog>, views/partials/shell-prompts.ejs); on the other pages it is
    // the old overlay (partials/notification-bell.ejs). Both keep the same ids.
    const isSheet = promptOverlay.tagName === "DIALOG";
    let closingInCode = false;

    function openPrompt() {
      if (isSheet) {
        if (window.BPUI && typeof window.BPUI.openSheet === "function") window.BPUI.openSheet(promptOverlay);
        else if (!promptOverlay.open && typeof promptOverlay.showModal === "function") promptOverlay.showModal();
        return;
      }
      promptOverlay.style.display = "flex";
      setTimeout(() => promptOverlay.classList.add("show"), 10);
    }

    function closePrompt() {
      if (isSheet) {
        if (!promptOverlay.open) return;
        closingInCode = true;
        if (window.BPUI && typeof window.BPUI.closeSheet === "function") window.BPUI.closeSheet(promptOverlay);
        else promptOverlay.close();
        return;
      }
      promptOverlay.classList.remove("show");
      setTimeout(() => (promptOverlay.style.display = "none"), 300);
    }

    if (isSheet) {
      // Closed by the grabber, Escape or a tap outside: the same as "Not now".
      promptOverlay.addEventListener("close", () => {
        if (closingInCode) closingInCode = false;
        else localStorage.setItem(PROMPT_KEY, "dismissed");
      });
    }

    function showPinError(show) {
      if (!pinError) return;
      pinError.hidden = !show;
      pinError.style.display = show ? "block" : "none";
    }

    if (pinToggleBtn && pinInput) {
      pinToggleBtn.addEventListener("click", () => {
        const hidden = pinInput.type === "password";
        pinInput.type = hidden ? "text" : "password";
        // The sheet's button says what it does; the old one is an eye icon.
        if (isSheet) pinToggleBtn.textContent = hidden ? tr("common.hide") : tr("common.show");
      });
    }

    fetch(`/api/notifications/subscription-status?device_id=${encodeURIComponent(deviceId)}`)
      .then((r) => r.json())
      .then((data) => {
        if (data && data.subscribed && data.hasNativePush) {
          localStorage.setItem(PROMPT_KEY, "enabled");
          return;
        }

        fetch("/api/singers")
          .then((r) => r.json())
          .then((singers) => {
            const list = Array.isArray(singers) ? singers : singers.singers || [];
            if (list.length === 0) return;

            list.sort((a, b) => a.name.localeCompare(b.name));
            singerSelect.innerHTML = '<option value="">' + escapeAttr(tr("common.chooseName")) + "</option>";
            list.forEach((s) => {
              const opt = document.createElement("option");
              opt.value = s.id;
              opt.textContent = s.name;
              singerSelect.appendChild(opt);
            });

            // Pre-select if singer is already known locally
            const savedSingerId = localStorage.getItem("bp_singer_id") || localStorage.getItem("bj_singer_id");
            if (savedSingerId && singerSelect.querySelector(`option[value="${savedSingerId}"]`)) {
              singerSelect.value = savedSingerId;
              singerSelect.dispatchEvent(new Event("change"));
            }

            setTimeout(() => {
              // One prompt per session, home page only (BPInterstitial: public/js/ui/prompts.js in the app shell).
              if (!window.BPInterstitial || !window.BPInterstitial.claim("notifications")) return;
              openPrompt();
            }, 1500);
          })
          .catch(() => {});
      })
      .catch(() => {});

    // A link to the sign-in page (where a first PIN is created) also closes the prompt.
    promptOverlay.addEventListener("click", (e) => {
      if (e.target && e.target.closest && e.target.closest('a[href^="/singer/login"]')) closePrompt();
    });

    singerSelect.addEventListener("change", () => {
      const singerId = singerSelect.value;
      if (pinError) {
        showPinError(false);
        pinError.textContent = "";
      }
      if (pinInput) {
        pinInput.value = "";
        pinInput.classList.remove("is-invalid");
      }

      if (!singerId) {
        if (pinSection) pinSection.style.display = "none";
        enableBtn.disabled = true;
        return;
      }

      // Whether a name has a PIN is not public (audit P2.6), so this always asks for the PIN.
      // A first PIN is created on the sign-in page with a setup code from a coordinator.
      const option = singerSelect.options[singerSelect.selectedIndex];
      const name = option ? option.textContent : "";
      if (pinSection) pinSection.style.display = "block";
      if (pinNotice) pinNotice.classList.add("existing");
      if (pinLabel) pinLabel.textContent = tr("js.notif.pinFor", { name });
      if (pinDesc) pinDesc.textContent = tr("js.notif.pinForText", { name });
      if (pinReminder && window.BPI18n) {
        // The phrase with its link (escaped by the translator; the link is the app's own sign-in page).
        pinReminder.innerHTML = window.BPI18n.rich("js.notif.pinHelp", {}, { signin: "/singer/login" });
      }
      if (pinHelp) pinHelp.textContent = tr("js.notif.fourNumbers");
      enableBtn.disabled = !pinInput || pinInput.value.length !== 4;
    });

    if (pinInput) {
      pinInput.addEventListener("input", () => {
        pinInput.value = pinInput.value.replace(/\D/g, "").slice(0, 4);
        showPinError(false);
        pinInput.classList.remove("is-invalid");
        pinInput.removeAttribute("aria-invalid");
        enableBtn.disabled = !singerSelect.value || pinInput.value.length !== 4;
      });
    }

    function markPinInvalid() {
      if (!pinInput) return;
      pinInput.classList.add("is-invalid");
      pinInput.setAttribute("aria-invalid", "true");
    }

    dismissBtn.addEventListener("click", () => {
      localStorage.setItem(PROMPT_KEY, "dismissed");
      closePrompt();
    });

    enableBtn.addEventListener("click", async () => {
      const singerId = singerSelect.value;
      const pin = pinInput ? pinInput.value.trim() : "";
      if (!singerId || pin.length !== 4) return;

      enableBtn.disabled = true;
      enableBtn.textContent = tr("js.notif.checkingPin");

      // Request OS notification permission immediately inside click gesture BEFORE any network awaits
      let subscription = null;
      try {
        const pushRes = await subscribeDevice({ requestPermission: true });
        if (pushRes && pushRes.ok && pushRes.subscription) {
          subscription = pushRes.subscription;
        }
      } catch (e) {
        console.warn("[Push] Browser push setup note:", e);
      }

      try {
        // Step 1: Authenticate / create first-login PIN via Singer Hub login API
        const loginRes = await fetch("/api/singer/login", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": getCsrfToken()
          },
          body: JSON.stringify({
            singer_id: parseInt(singerId, 10),
            pin: pin
          })
        });
        const loginData = await loginRes.json();

        if (!loginRes.ok || !loginData.success) {
          enableBtn.disabled = false;
          enableBtn.textContent = ENABLE_LABEL;
          if (pinError) {
            if (loginData.needsSetupCode) {
              // No PIN yet: it is created on the sign-in page with a coordinator's setup code.
              pinError.innerHTML = window.BPI18n ? window.BPI18n.rich("js.rem.noPin", {}, { signin: "/singer/login" }) : "";
            } else {
              pinError.textContent = loginData.error || tr("js.notif.pinWrong");
            }
            showPinError(true);
          }
          markPinInvalid();
          return;
        }

        if (loginData.singer) {
          try {
            localStorage.setItem("bp_singer_id", String(loginData.singer.id));
            localStorage.setItem("bp_singer_name", loginData.singer.name || "");
            localStorage.setItem("bj_singer_id", String(loginData.singer.id));
            localStorage.setItem("bj_singer_name", loginData.singer.name || "");
            if (window.AppShell && typeof window.AppShell.onAuthChange === "function") {
              window.AppShell.onAuthChange(loginData.singer);
            }
          } catch (_) {}
        }

        // Step 2: Register push / in-app subscription for the now-authenticated singer session
        const subResult = await syncPushSubscriptionToServer(subscription);
        const data = subResult.data || {};
        if (subResult.ok) {
          localStorage.setItem(PROMPT_KEY, "enabled");
          closePrompt();
          updateUnreadCount();
        } else {
          enableBtn.disabled = false;
          enableBtn.textContent = ENABLE_LABEL;
          if (pinError) {
            pinError.textContent = data.error || tr("js.rem.onFailed");
            showPinError(true);
          }
          markPinInvalid();
        }
      } catch {
        enableBtn.disabled = false;
        enableBtn.textContent = ENABLE_LABEL;
        if (pinError) {
          pinError.textContent = tr("js.notif.noServer");
          showPinError(true);
        }
      }
    });
  }

  window.addEventListener("bp:whatsnew-dismissed", initFirstVisitPrompt);
  initFirstVisitPrompt();
  // Keeping the push subscription in step needs one check per browser session, not per page.
  whenIdle(() => {
    try {
      if (sessionStorage.getItem("bp_push_synced") === "1") return;
      sessionStorage.setItem("bp_push_synced", "1");
    } catch (_) {}
    autoSyncIfGranted();
  });
})();
