// ============================================================
// Service Worker — Bhajan Planner PWA
// Single-DOM App Shell aware:
// - Versioned CSS & JS (?v=): served from the cache at once; a copy older than an hour is
//   refreshed in the background, so a missed version bump heals itself
// - Unversioned CSS & JS: network-first with cache fallback
// - Cache-first for images, the self-hosted fonts and the tanpura samples
// - Page navigations use navigation preload; App Shell fragments go to the network (never an
//   HTML offline page inside a fragment)
// ============================================================

// Query-string variant separates development and production app-shell caches.
const IS_DEVELOPMENT_PWA = new URL(self.location.href).searchParams.get("variant") === "dev";
const APP_ICON = IS_DEVELOPMENT_PWA
  ? "/images/icons/dev/icon-192x192.png"
  : "/images/icons/icon-192x192.png";
const APP_ICON_512 = IS_DEVELOPMENT_PWA
  ? "/images/icons/dev/icon-512x512.png"
  : "/images/icons/icon-512x512.png";
const APP_ICON_MASKABLE = IS_DEVELOPMENT_PWA
  ? "/images/icons/dev/icon-maskable-512x512.png"
  : "/images/icons/icon-maskable-512x512.png";
const CACHE_VERSION = "v6.112";
const CACHE_NAME = `bhajan-planner-${IS_DEVELOPMENT_PWA ? "dev-" : ""}${CACHE_VERSION}`;

const PRECACHE_URLS = [
  "/offline.html",
  // The installed app's first screen (redesign R7.4): shown from here at once while the app's page loads.
  "/launch.html",
  "/css/sandhya/veil.css?v=2",
  "/js/ui/veil.js?v=2",
  "/js/launch.js?v=3",
  "/api/master-bhajans/catalog.json",
  // The app's frame and pages (Sandhya, redesign R1-R6): its fonts, styles, icons and behaviour.
  "/fonts/plus-jakarta-sans-v12-latin.woff2",
  "/fonts/cormorant-garamond-v21-latin.woff2",
  "/css/sandhya/fonts.css?v=2",
  "/css/sandhya/tokens.css?v=8",
  "/css/sandhya/base.css?v=6",
  "/css/sandhya/components.css?v=8",
  "/css/sandhya/shell.css?v=8",
  "/css/sandhya/pages/singer.css?v=23",
  "/css/print.css?v=3",
  "/images/icons.svg?v=9",
  "/images/deities/ganesha.webp?v=1",
  "/images/deities/sarvadharma.webp?v=1",
  "/images/deities/guru.webp?v=1",
  "/images/deities/sai.webp?v=1",
  "/images/deities/shiva.webp?v=1",
  "/images/deities/narayana.webp?v=1",
  "/images/deities/krishna.webp?v=1",
  "/images/deities/hanuman.webp?v=1",
  "/images/deities/rama.webp?v=1",
  "/images/deities/devi-full.webp?v=1",
  "/js/ui/theme-init.js?v=5",
  // The phrases code (multilingual module); each language's phrases (/i18n/<lang>.js?v=) are cached when first used.
  "/js/ui/i18n.js?v=4",
  "/js/ui/ui.js?v=4",
  "/js/ui/now-playing.js?v=4",
  "/js/ui/prompts.js?v=3",
  "/js/ui/language.js?v=1",
  "/css/sandhya/pages/diwali.css?v=2",
  "/css/pwa.css?v=6.7",
  "/css/tanpura.css?v=6.7",
  "/css/session-audio.css?v=6.6",
  "/js/native-ui.js?v=6.11",
  "/js/haptics.js?v=6.6",
  "/js/app-shell-router.js?v=6.28",
  "/js/script.js?v=6.26",
  "/js/mark.js?v=6",
  "/js/songbook.js?v=11",
  "/js/bhajan-page.js?v=6",
  "/js/hub.js?v=2",
  "/js/reminders.js?v=2",
  "/js/archives.js?v=2",
  "/js/my-reports.js?v=2",
  "/js/home.js?v=1",
  "/js/plan-view.js?v=2",
  "/js/singer-login.js?v=2",
  "/js/ui/shell-boot.js?v=1",
  "/js/pwa.js?v=6.12",
  "/js/notifications.js?v=6.23",
  "/js/diwali.js?v=8",
  "/js/tanpura.js?v=6.12",
  "/js/ui/tanpura-player.js?v=3",
  "/js/session-audio-player.js?v=6.9",
  "/images/logo_birthday.png",
  "/images/logo.png",
  APP_ICON,
  APP_ICON_512,
  APP_ICON_MASKABLE
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(new Request(url, { cache: "no-cache" }))))
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      // Navigation preload: the page request starts while the worker is still waking up.
      .then(() =>
        self.registration.navigationPreload
          ? self.registration.navigationPreload.enable().catch(() => {})
          : null
      )
      .then(() => self.clients.claim())
  );
});

// A versioned asset in the cache older than this is refreshed in the background (the cached
// copy is still served at once).
const REVALIDATE_AFTER_MS = 60 * 60 * 1000;

async function cacheWithTime(cache, request, response) {
  const body = await response.blob();
  const headers = new Headers(response.headers);
  headers.set("X-SW-Cached-At", String(Date.now()));
  await cache.put(
    request,
    new Response(body, { status: response.status, statusText: response.statusText, headers })
  );
}

function refreshAsset(cache, request) {
  return fetch(request, { cache: "no-cache" })
    .then((response) =>
      response.ok && response.status === 200 ? cacheWithTime(cache, request, response) : null
    )
    .catch(() => null);
}

function offlineAsset(request) {
  return new Response("/* Offline / asset unavailable */", {
    status: 200,
    headers: {
      "Content-Type": request.destination === "style" ? "text/css" : "application/javascript"
    }
  });
}

// The navigation's network response: the preloaded one when the browser started it.
async function navigationResponse(event) {
  const preloaded = await event.preloadResponse;
  return preloaded || fetch(event.request);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  if (url.origin !== self.location.origin) return;

  // Never intercept infinite live audio stream or SSE endpoints
  if (url.pathname.startsWith("/api/live-stream/")) return;

  // 2. App Shell Fragment Requests (X-App-Shell: 1): network-first, clean 503 on offline
  if (request.headers.get("X-App-Shell") === "1") {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(JSON.stringify({ offline: true, error: "Network offline" }), {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" }
          })
      )
    );
    return;
  }

  // 3. The tanpura's loops and the keyboard's piano notes: cache-first, for instant (and offline) playing in the Mandir.
  // (A new folder for the tanpura, 2026-12-02: the old files under /audio/tanpura/ are not served from a cache again.)
  if (url.pathname.startsWith("/audio/tanpura2/") || url.pathname.startsWith("/audio/piano/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(request, { ignoreSearch: true }).then(
          (cached) =>
            cached ||
            fetch(request).then((response) => {
              if (response.ok && response.status === 200) {
                cache.put(request, response.clone());
              }
              return response;
            })
        )
      )
    );
    return;
  }

  // 3B. Offline-Ready Public Devotional Read JSON Endpoints (Catalog & Lyrics): stale-while-revalidate
  const isOfflineDevotionalEndpoint =
    url.pathname === "/api/master-bhajans/catalog.json" ||
    /^\/api\/bhajan\/\d+\/lyrics$/.test(url.pathname);

  if (isOfflineDevotionalEndpoint && request.headers.get("X-App-Shell") !== "1") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        // The Songbook's catalog URL names its version (?v=): that answer never changes, so once cached it is
        // not fetched again, and a new version replaces the older ones (audit P4.6).
        const versionedCatalog = url.pathname === "/api/master-bhajans/catalog.json" && Boolean(url.search);
        if (cached && versionedCatalog) return cached;
        const networkPromise = fetch(request)
          .then((response) => {
            if (response && response.ok && response.status === 200) {
              cache.put(request, response.clone());
              if (versionedCatalog) {
                cache.keys().then((keys) => {
                  for (const key of keys) {
                    const keyUrl = new URL(key.url);
                    if (keyUrl.pathname === url.pathname && keyUrl.search && keyUrl.search !== url.search) {
                      cache.delete(key);
                    }
                  }
                });
              }
            }
            return response;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkPromise);
          return cached;
        }
        const netResp = await networkPromise;
        if (netResp) return netResp;
        return new Response("", { status: 503, statusText: "Offline" });
      })
    );
    return;
  }

  // 3C. Offline-Ready Devotional Pages (/plan-view, /master-bank): network-first with safe unauthenticated fallback
  const isOfflineDevotionalPage =
    url.pathname === "/plan-view" || url.pathname === "/master-bank";

  if (isOfflineDevotionalPage && request.headers.get("X-App-Shell") !== "1") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const response = await navigationResponse(event);
          // A signed-in singer's or an admin's page is marked X-BP-Personal by the server and is never kept for
          // offline use (redesign R0.8). The markers in the HTML are checked as well: the shell's start-up data
          // ("hasSinger":true, R6.1) and the older markers.
          if (response && response.ok && response.status === 200 && response.headers.get("X-BP-Personal") !== "1") {
            const inspectClone = response.clone();
            const cacheClone = response.clone();
            event.waitUntil(
              inspectClone
                .text()
                .then((html) => {
                  if (
                    !html.includes('"hasAdmin":true') &&
                    !html.includes('"hasSinger":true') &&
                    !html.includes("hasAdmin: true") &&
                    !html.includes("hasSinger: true") &&
                    !html.includes("IS_ADMIN_MASTER_BANK = true") &&
                    !html.includes('data-bank-root data-admin="1"')
                  ) {
                    return cache.put(request, cacheClone);
                  }
                  return null;
                })
                .catch(() => {})
            );
          }
          return response;
        } catch (_) {
          const cached = await cache.match(request);
          if (cached) return cached;
          if (request.mode === "navigate") {
            const fallback = await cache.match("/offline.html");
            if (fallback) return fallback;
          }
          return new Response("", { status: 503, statusText: "Offline" });
        }
      })
    );
    return;
  }

  // 3b. The installed app's first screen (redesign R7.4; manifest start_url): from the cache at once, so its loader
  // shows while the app's page comes over the network. It holds nothing personal.
  if (request.mode === "navigate" && url.pathname === "/launch.html") {
    event.respondWith(caches.match("/launch.html").then((hit) => hit || fetch(request)));
    // (The navigation's preload, unused here, is let go of quietly.)
    if (event.preloadResponse) event.waitUntil(event.preloadResponse.catch(() => {}));
    return;
  }

  // 3c. Opening the app on Home (R7.4, as installed apps open "/" until their start page is updated, which a phone
  // can take days to do): the launch screen first, at once, then Home itself. The launch screen marks its hand-off
  // with a cookie of a few seconds (bp_launch), so its own request for Home goes to the network: never a loop. Only
  // where the service worker can read cookies (Chrome, Edge, Samsung Internet); elsewhere Home loads as before.
  if (request.mode === "navigate" && url.pathname === "/" && self.cookieStore) {
    event.respondWith(
      (async () => {
        let handedOff = true;
        try {
          // bp_launch_off: the browser checks (tests/e2e), which act on Home as soon as it opens.
          handedOff = Boolean((await self.cookieStore.get("bp_launch")) || (await self.cookieStore.get("bp_launch_off")));
          if (handedOff) await self.cookieStore.delete("bp_launch").catch(() => {});
        } catch (_) {
          handedOff = true;
        }
        if (!handedOff) {
          const screen = await caches.match("/launch.html");
          if (screen) {
            if (event.preloadResponse) event.waitUntil(event.preloadResponse.catch(() => {}));
            return screen;
          }
        }
        return navigationResponse(event);
      })().catch(async () => {
        const fallback = await caches.match("/offline.html");
        return fallback || new Response("", { status: 503, statusText: "Offline" });
      })
    );
    return;
  }

  // 4. Document Navigation: network-first (navigation preload) with an offline fallback. Pages are
  // never served from the cache: they carry the CSRF token and the signed-in state.
  if (request.mode === "navigate") {
    event.respondWith(
      navigationResponse(event).catch(async () => {
        try {
          const cachedFallback = await caches.match("/offline.html");
          if (cachedFallback) return cachedFallback;
        } catch (_) {}
        return new Response(
          // (Only when the offline page itself was not kept: the same words, in English, Hindi and Gujarati, one under
          // the other; no handler; the link reloads.)
          '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline · Bhajan Planner</title><style>body{font-family:system-ui,sans-serif;text-align:center;padding:56px 20px;background:#f7f3fe;color:#24163f;}h1{font-size:1.4em;}a{display:inline-block;padding:12px 24px;border-radius:999px;background:#5b2ea6;color:#fff;font-weight:700;text-decoration:none;margin-top:20px;}</style></head><body><h1>You are offline</h1><p>This page needs the internet. Check the connection, then try again.</p><h1 lang="hi">आप ऑफ़लाइन हैं</h1><p lang="hi">इस पेज के लिए इंटरनेट चाहिए। कनेक्शन देखें, फिर से कोशिश करें।</p><h1 lang="gu">આપ ઑફલાઇન છો</h1><p lang="gu">આ પેજ માટે ઇન્ટરનેટ જોઈએ. કનેક્શન તપાસો, પછી ફરી પ્રયાસ કરો.</p><a href="">Try again · फिर से कोशिश करें · ફરી પ્રયાસ કરો</a></body></html>',
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" }
          }
        );
      })
    );
    return;
  }

  // 5A. Versioned CSS & Scripts (?v=): cache-first; a copy older than an hour is refreshed in the
  // background. A page load no longer waits for one revalidation per stylesheet and script.
  if ((request.destination === "style" || request.destination === "script") && url.searchParams.has("v")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) {
          const cachedAt = Number(cached.headers.get("X-SW-Cached-At") || 0);
          if (Date.now() - cachedAt > REVALIDATE_AFTER_MS) event.waitUntil(refreshAsset(cache, request));
          return cached;
        }
        try {
          const response = await fetch(request, { cache: "no-cache" });
          if (response.ok && response.status === 200) {
            event.waitUntil(cacheWithTime(cache, request, response.clone()));
          }
          return response;
        } catch (_) {
          const fallback = await cache.match(request, { ignoreSearch: true });
          return fallback || offlineAsset(request);
        }
      })
    );
    return;
  }

  // 5B. Unversioned CSS & Scripts: network-first with cache fallback
  if (request.destination === "style" || request.destination === "script") {
    event.respondWith(
      fetch(request, { cache: "no-cache" })
        .then((response) => {
          if (response.ok && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          const cached = await cache.match(request);
          if (cached) return cached;
          const fallback = await cache.match(request, { ignoreSearch: true });
          if (fallback) return fallback;
          return new Response("/* Offline / asset unavailable */", {
            status: 200,
            headers: {
              "Content-Type":
                request.destination === "style" ? "text/css" : "application/javascript"
            }
          });
        })
    );
    return;
  }

  // 6. Static Images & Fonts: Cache-first
  if (request.destination === "image" || request.destination === "font") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        return fetch(request)
          .then((response) => {
            if (response.ok && response.status === 200) {
              cache.put(request, response.clone());
            }
            return response;
          })
          .catch(() => cache.match(request, { ignoreSearch: true }));
      })
    );
    return;
  }

  // 7. APIs & other GETs: network-first (never serve cached private/admin responses)
  const isPrivatePath =
    url.pathname.startsWith("/api/singer/") ||
    url.pathname.startsWith("/api/admin/") ||
    url.pathname === "/admin" ||
    url.pathname.startsWith("/admin/");

  event.respondWith(
    fetch(request).catch(async () => {
      if (!isPrivatePath) {
        try {
          const cached = await caches.match(request);
          if (cached) return cached;
        } catch (_) {}
      }
      return new Response("", { status: 408, statusText: "Network timeout or offline" });
    })
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.action === "skipWaiting") {
    self.skipWaiting();
  }
  if (event.data && event.data.action === "clearCache") {
    caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))));
  }
});

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

self.addEventListener("push", (event) => {
  let data = { title: "Bhajan Planner", body: "You have a new notification", url: "/" };

  if (event.data) {
    try {
      data = Object.assign(data, event.data.json());
    } catch (_) {
      try {
        const textBody = event.data.text();
        if (textBody) data.body = textBody;
      } catch (e) {
        console.warn("[SW] Push data parse error:", e);
      }
    }
  }

  const options = {
    body: data.body || "",
    icon: data.icon || APP_ICON,
    badge: data.badge || APP_ICON,
    data: { url: data.url || "/", nid: Number.isInteger(data.nid) && data.nid > 0 ? data.nid : null },
    vibrate: [200, 100, 200],
    tag: data.tag || `bhajan-planner-${Date.now()}`,
    renotify: true,
    silent: false,
    timestamp: data.timestamp || Date.now()
  };

  event.waitUntil(
    (async () => {
      let clientList = [];
      try {
        clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      } catch {}
      // The app is open in front: the notification is still shown (Safari on iPhone ends a push subscription
      // whose pushes show none) but without sound or vibration; the page updates its bell (audit P4.13).
      if (clientList.some((client) => client.focused && client.visibilityState === "visible")) {
        options.silent = true;
        options.renotify = false;
        delete options.vibrate;
      }
      for (const client of clientList) {
        try {
          client.postMessage({
            type: "BP_PUSH_RECEIVED",
            title: data.title || "Bhajan Planner",
            body: data.body || "",
            url: data.url || "/"
          });
        } catch {}
      }
      await self.registration.showNotification(data.title || "Bhajan Planner", options);
    })()
  );
});

// A page with the app shell, whose router takes BP_NAVIGATE. Admin and sign-in pages are whole pages without
// it: a tap used to focus one of those, and nothing moved (audit P4.13).
function hasShellRouter(clientUrl) {
  let p = "/";
  try {
    p = new URL(clientUrl).pathname.toLowerCase();
  } catch {}
  return !(
    p === "/admin" ||
    p.startsWith("/admin/") ||
    p === "/admin-login" ||
    p.startsWith("/forgot-password") ||
    p === "/logout" ||
    p === "/singer/logout"
  );
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl = event.notification.data?.url || "/";
  // The notification opened is read: an open page marks it in the bell; a page opened for it gets its id as
  // bp_read and marks it as it loads (public/js/notifications.js; release plan S2.11).
  const nid = event.notification.data?.nid || null;
  const target = new URL(rawUrl, self.location.origin);
  if (nid) target.searchParams.set("bp_read", String(nid));
  const targetUrl = target.href;

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const ours = clientList.filter((client) => client.url.startsWith(self.location.origin) && "focus" in client);
      const shell =
        ours.find((client) => client.focused && hasShellRouter(client.url)) ||
        ours.find((client) => hasShellRouter(client.url));
      if (shell) {
        const focused = await shell.focus();
        if (nid) (focused || shell).postMessage({ type: "BP_NOTIF_OPENED", id: nid });
        (focused || shell).postMessage({ type: "BP_NAVIGATE", url: rawUrl });
        return;
      }
      // Only whole pages are open: load the target in one of them.
      const page = ours[0];
      if (page && "navigate" in page) {
        try {
          const moved = await page.navigate(targetUrl);
          if (moved) {
            await moved.focus();
            return;
          }
        } catch {}
      }
      await self.clients.openWindow(targetUrl);
    })()
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        let appServerKey = event.oldSubscription?.options?.applicationServerKey || null;
        if (!appServerKey) {
          const res = await fetch("/api/notifications/vapid-key");
          if (res.ok) {
            const data = await res.json();
            if (data && data.publicKey) {
              appServerKey = urlBase64ToUint8Array(data.publicKey);
            }
          }
        }
        if (!appServerKey) return;

        const newSubscription = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey
        });

        const clientList = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true
        });
        for (const client of clientList) {
          client.postMessage({
            type: "BP_PUSH_SUBSCRIPTION_CHANGED",
            subscription: newSubscription.toJSON()
          });
        }
      } catch (err) {
        console.warn("[SW] pushsubscriptionchange renewal note:", err);
      }
    })()
  );
});
