// ============================================================
// Service Worker — Bhajan Planner PWA v6.2
// Single-DOM App Shell aware:
// - Cache-first for Google Fonts & Acoustic Tanpura samples
// - Network-first with cache fallback for CSS & JS (guarantees instant updates)
// - Cache-first for images & static assets
// - Network-first for HTML & App Shell fragments (never injects HTML offline page into fragment JSON/pane fetches)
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
const CACHE_VERSION = "v6.19";
const CACHE_NAME = `bhajan-planner-${IS_DEVELOPMENT_PWA ? "dev-" : ""}${CACHE_VERSION}`;

const PRECACHE_URLS = [
  "/offline.html",
  "/api/master-bhajans/catalog.json",
  "/css/native.css?v=6.7",
  "/css/diwali.css?v=7.0",
  "/css/style.css?v=6.10",
  "/css/app-shell.css?v=6.10",
  "/css/dashboard-glass.css?v=6.5",
  "/css/loading.css?v=6.5",
  "/css/pwa.css?v=6.6",
  "/css/notifications.css?v=6.7",
  "/css/bulletin.css?v=6.5",
  "/css/tanpura.css?v=6.6",
  "/css/session-audio.css?v=6.5",
  "/js/native-ui.js?v=6.6",
  "/js/haptics.js?v=6.5",
  "/js/app-shell-router.js?v=6.9",
  "/js/script.js?v=6.7",
  "/js/loading.js?v=6.5",
  "/js/pwa.js?v=6.8",
  "/js/notifications.js?v=6.7",
  "/js/diwali.js?v=7.2.1",
  "/js/tanpura.js?v=6.6",
  "/js/session-audio-player.js?v=6.5",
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
      .then((cache) => Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url))))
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
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // 1. Google Fonts: cache-first
  if (url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(request).then(
          (cached) =>
            cached ||
            fetch(request).then((response) => {
              if (response.ok) cache.put(request, response.clone());
              return response;
            })
        )
      )
    );
    return;
  }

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

  // 3. Acoustic Tanpura Drone Samples: cache-first for instant Mandir offline playback
  if (url.pathname.startsWith("/audio/tanpura/")) {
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
        const networkPromise = fetch(request)
          .then((response) => {
            if (response && response.ok && response.status === 200) {
              cache.put(request, response.clone());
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
          const response = await fetch(request);
          if (response && response.ok && response.status === 200) {
            const inspectClone = response.clone();
            const cacheClone = response.clone();
            event.waitUntil(
              inspectClone
                .text()
                .then((html) => {
                  if (
                    !html.includes("hasAdmin: true") &&
                    !html.includes("hasSinger: true") &&
                    !html.includes("IS_ADMIN_MASTER_BANK = true")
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

  // 4. Document Navigation: network-first with cached route or offline fallback
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        try {
          const cachedFallback = await caches.match("/offline.html");
          if (cachedFallback) return cachedFallback;
        } catch (_) {}
        return new Response(
          '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Bhajan Planner - Offline</title><style>body{font-family:system-ui,sans-serif;text-align:center;padding:56px 20px;background:#faf7f2;color:#1c1917;}button{padding:12px 24px;border:none;border-radius:999px;background:#c85a17;color:#fff;font-weight:700;font-size:15px;cursor:pointer;margin-top:20px;}</style></head><body><h2>Prashanti Satsang</h2><p>You appear to be offline. Please check your connection and try again.</p><button onclick="location.reload()">Retry Connection</button></body></html>',
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" }
          }
        );
      })
    );
    return;
  }

  // 5. CSS & Scripts: Network-first with cache fallback (instant style & logic updates)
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
    data: { url: data.url || "/" },
    vibrate: [200, 100, 200],
    tag: data.tag || `bhajan-planner-${Date.now()}`,
    renotify: true,
    silent: false,
    timestamp: data.timestamp || Date.now()
  };

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(data.title || "Bhajan Planner", options),
      self.clients
        .matchAll({ type: "window", includeUncontrolled: true })
        .then((clientList) => {
          for (const client of clientList) {
            client.postMessage({
              type: "BP_PUSH_RECEIVED",
              title: data.title || "Bhajan Planner",
              body: data.body || "",
              url: data.url || "/"
            });
          }
        })
        .catch(() => {})
    ])
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl = event.notification.data?.url || "/";
  const targetUrl = new URL(rawUrl, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && "focus" in client) {
          return client.focus().then((focused) => {
            (focused || client).postMessage({ type: "BP_NAVIGATE", url: rawUrl });
          });
        }
      }
      return self.clients.openWindow(targetUrl);
    })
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
