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
const CACHE_VERSION = "v6.135";
const CACHE_NAME = `bhajan-planner-${IS_DEVELOPMENT_PWA ? "dev-" : ""}${CACHE_VERSION}`;
// Kept across app updates (release plan S5): the pages kept for offline use, and the tanpura's and the keyboard's
// sounds (an update used to empty them with everything else, and the tanpura went silent offline until played again).
// A changed sound gets a new folder name, so a sound in here never goes out of date.
const OFFLINE_CACHE = `bp-offline-pages-${IS_DEVELOPMENT_PWA ? "dev-" : ""}v1`;
const SOUNDS_CACHE = "bp-sounds-v1";

const PRECACHE_URLS = [
  "/offline.html",
  // Its list of what is kept on the phone for offline use (release plan S5).
  "/js/offline.js",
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
  "/css/sandhya/tokens.css?v=10",
  "/css/sandhya/base.css?v=6",
  "/css/sandhya/components.css?v=10",
  "/css/sandhya/shell.css?v=11",
  "/css/sandhya/pages/singer.css?v=28",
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
  "/js/ui/theme-init.js?v=8",
  // The phrases code (multilingual module); each language's phrases (/i18n/<lang>.js?v=) are cached when first used.
  "/js/ui/i18n.js?v=4",
  "/js/ui/ui.js?v=6",
  // The sheet window (native-ui.js); the PDF reader it uses (js/vendor/pdfjs-*) is kept once a first sheet was opened.
  "/js/ui/sheet-reader.js?v=1",
  "/css/sandhya/pages/reader.css?v=1",
  "/js/ui/now-playing.js?v=4",
  "/js/ui/prompts.js?v=4",
  "/js/ui/language.js?v=1",
  "/css/sandhya/pages/diwali.css?v=2",
  "/css/pwa.css?v=6.7",
  "/css/tanpura.css?v=6.7",
  "/css/session-audio.css?v=6.7",
  "/js/native-ui.js?v=6.13",
  "/js/haptics.js?v=6.6",
  "/js/app-shell-router.js?v=6.35",
  "/js/script.js?v=6.26",
  "/js/mark.js?v=8",
  "/js/songbook.js?v=11",
  "/js/bhajan-page.js?v=8",
  "/js/hub.js?v=4",
  "/js/reminders.js?v=3",
  "/js/archives.js?v=2",
  "/js/my-reports.js?v=2",
  "/js/home.js?v=3",
  "/js/my-entry.js?v=1",
  "/js/plan-view.js?v=2",
  "/js/singer-login.js?v=3",
  "/js/ui/shell-boot.js?v=1",
  "/js/pwa.js?v=6.13",
  "/js/notifications.js?v=6.27",
  "/js/diwali.js?v=8",
  "/js/tanpura.js?v=6.12",
  "/js/ui/tanpura-player.js?v=3",
  "/js/session-audio-player.js?v=7.1",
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
            .filter((key) => key !== CACHE_NAME && key !== OFFLINE_CACHE && key !== SOUNDS_CACHE)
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

// ── Pages kept for offline use (release plan S5) ──────────────────────────────────────────────────────────────
// A singer (or an admin) opening the app with no signal sees Home, the Live Plan, the Songbook, the bhajan pages and
// My Hub as they were when last loaded, with a line saying so. Network first: a kept copy is used only when the
// network fails. Whose pages: the server says (X-BP-Who: "guest", "singer:<code>", "admin:<code>"; services/
// offlineWho.js). The admin pages (/admin/...) are never kept: they are not offline pages. The store is emptied as
// soon as a page comes for anyone other than the person it holds (signing out, someone else signing in on the phone),
// so nobody is shown another's pages. Plain "admin" (an older server's word) keeps nothing, as it used to.
const OFFLINE_PATHS = [/^\/$/, /^\/plan-view$/, /^\/master-bank$/, /^\/bhajan\/\d+$/, /^\/my-hub$/, /^\/bulletins$/, /^\/about$/, /^\/privacy$/];
const OFFLINE_OWNER_KEY = "/__bp_offline/owner";
const MAX_OFFLINE_PAGES = 120;
// Pages loaded ahead (keepAhead) at most this often each.
const KEEP_AHEAD_EVERY_MS = 12 * 60 * 60 * 1000;
const KEEP_AHEAD_BHAJANS = 25;

function isOfflinePath(url) {
  return OFFLINE_PATHS.some((re) => re.test(url.pathname));
}

// "page": a whole page (opened from outside the app); "fragment": a page the app loads into itself.
function offlineKey(url, kind) {
  return `/__bp_offline/${kind}${url.pathname}${url.search}`;
}

async function readOwner(cache) {
  const hit = await cache.match(OFFLINE_OWNER_KEY);
  return hit ? hit.text() : "";
}

async function emptyOfflineStore(cache) {
  const keys = await cache.keys();
  await Promise.all(keys.map((key) => cache.delete(key)));
}

// A page came from the network: keep it when it may be kept, and empty the store when it is for someone else.
async function noteForOffline(url, kind, who, copy) {
  if (!who) return; // an answer that does not say whose it is (an older server): nothing changes
  const cache = await caches.open(OFFLINE_CACHE);
  const owner = await readOwner(cache);
  if (owner !== who) {
    await emptyOfflineStore(cache);
    await cache.put(OFFLINE_OWNER_KEY, new Response(who));
  }
  if (!copy || who === "admin") return;
  const headers = new Headers(copy.headers);
  headers.set("X-BP-Stored-At", new Date().toISOString());
  // A kept copy is never taken for a new build of the app (the shell reloads for one).
  headers.delete("X-App-Version");
  headers.delete("Set-Cookie");
  const body = await copy.blob();
  await cache.put(offlineKey(url, kind), new Response(body, { status: 200, headers }));
  const keys = await cache.keys();
  const pages = keys.filter((key) => !new URL(key.url).pathname.endsWith(OFFLINE_OWNER_KEY));
  for (const key of pages.slice(0, Math.max(0, pages.length - MAX_OFFLINE_PAGES))) await cache.delete(key);
}

// Whether a network answer is a page that may be kept under the address asked for.
function keepableAnswer(url, response) {
  if (!response || response.status !== 200 || response.redirected) return false;
  if (!/text\/html/i.test(response.headers.get("Content-Type") || "")) return false;
  const shellUrl = response.headers.get("X-Shell-Url");
  if (shellUrl) {
    try {
      if (new URL(shellUrl, self.location.origin).pathname !== url.pathname) return false;
    } catch (_) {
      return false;
    }
  }
  return isOfflinePath(url);
}

function watchForOffline(event, url, kind, response) {
  const who = response && response.headers.get("X-BP-Who");
  if (!who) return;
  const copy = keepableAnswer(url, response) ? response.clone() : null;
  event.waitUntil(noteForOffline(url, kind, who, copy).catch(() => {}));
}

// The kept copy of a page, marked with when it was kept: X-BP-Offline-Copy for the app's own loads, and a <meta> in
// a whole page. A page not kept: the same page at its plain address (a Live Plan of another date: the coming one).
async function offlineCopy(url, kind) {
  const cache = await caches.open(OFFLINE_CACHE);
  const hit =
    (await cache.match(offlineKey(url, kind))) ||
    (url.search ? await cache.match(`/__bp_offline/${kind}${url.pathname}`) : undefined);
  if (!hit) return null;
  const stamp = hit.headers.get("X-BP-Stored-At") || "";
  const headers = new Headers(hit.headers);
  headers.set("X-BP-Offline-Copy", stamp);
  if (kind !== "page") return new Response(hit.body, { status: 200, headers });
  const html = (await hit.text()).replace(/<head([^>]*)>/i, (m) => `${m}<meta name="bp-offline-copy" content="${stamp.replace(/[^0-9TZ:.+-]/g, "")}">`);
  return new Response(html, { status: 200, headers });
}

// A whole page asked for with no signal and none kept at that address: Home's kept page, which then shows the page
// asked for from its kept copy (bp-offline-goto), when that one is kept.
async function offlineHomeFor(url) {
  const home = await offlineCopy(new URL("/", self.location.origin), "page");
  if (!home) return null;
  if (url.pathname === "/") return home;
  const cache = await caches.open(OFFLINE_CACHE);
  const kept =
    (await cache.match(offlineKey(url, "fragment"))) || (url.search ? await cache.match(`/__bp_offline/fragment${url.pathname}`) : undefined);
  if (!kept) return null;
  const goto = (url.pathname + url.search).replace(/[^A-Za-z0-9/_.?=&%-]/g, "");
  const html = (await home.text()).replace(/<head([^>]*)>/i, (m) => `${m}<meta name="bp-offline-goto" content="${goto}">`);
  return new Response(html, { status: 200, headers: home.headers });
}

async function offlinePageOr(url, fallback) {
  try {
    const copy = (await offlineCopy(url, "page")) || (await offlineHomeFor(url));
    if (copy) return copy;
  } catch (_) {}
  return fallback();
}

// The Songbook's catalog (its search and its filters: public/js/songbook.js), at the address its page names (?v= is
// its version). Kept in the app's own store, where its other versions are let go; any version kept answers when the
// network fails, so a Songbook kept offline searches even when its page is older than the catalog.
const CATALOG_PATH = "/api/master-bhajans/catalog.json";

function catalogAddressIn(html) {
  const found = /data-src="(\/api\/master-bhajans\/catalog\.json(?:\?v=[A-Za-z0-9._-]+)?)"/.exec(html || "");
  return found ? found[1] : "";
}

async function keepCatalogVersion(cache, request, response) {
  await cache.put(request, response);
  const url = new URL(request.url, self.location.origin);
  if (!url.search) return;
  for (const key of await cache.keys()) {
    const keyUrl = new URL(key.url);
    if (keyUrl.pathname === url.pathname && keyUrl.search && keyUrl.search !== url.search) await cache.delete(key);
  }
}

// The files a kept page loads (its scripts, styles, phrases and fonts), in the app's own store: most come with the
// app's install, but not the phrases of the page's language (/i18n/<lang>.js), that script's font and a few scripts,
// and an opening that no worker controlled (the app's first) or the first after an update never put them there
// (2026-12-07: a Gujarati Home opened offline showed its phrases' keys). Only what is missing is fetched.
const PAGE_FILE = /^\/(?:js|css|i18n|fonts)\//;
const MAX_PAGE_FILES = 80;

function pageFilesIn(html) {
  const found = new Set();
  for (const tag of String(html || "").matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const address = /\s(?:src|href)="(\/(?!\/)[^"\s]*)"/i.exec(tag[0]);
    if (!address) continue;
    if (/^<link/i.test(tag[0]) && !/\srel="(?:stylesheet|preload)"/i.test(tag[0])) continue;
    if (PAGE_FILE.test(address[1])) found.add(address[1]);
  }
  return [...found].slice(0, MAX_PAGE_FILES);
}

async function keepPageFiles(html) {
  const files = pageFilesIn(html);
  if (!files.length) return;
  const appCache = await caches.open(CACHE_NAME);
  for (const path of files) {
    const request = new Request(new URL(path, self.location.origin).href);
    if (await appCache.match(request)) continue;
    const response = await fetch(request, { cache: "no-cache" });
    if (response.ok && response.status === 200) await cacheWithTime(appCache, request, response);
  }
}

async function anyKeptCatalog(cache) {
  const keys = (await cache.keys()).filter((key) => new URL(key.url).pathname === CATALOG_PATH);
  // The one put last: the newest version (the unversioned one comes with the app's install).
  for (const key of keys.reverse()) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  return null;
}

// With the app open and online, the pages a singer reaches for offline are loaded ahead: Home (as the whole page the
// app opens on, with the files it loads), the Live Plan, the Songbook (and its catalog, for its search), My Hub, and
// the pages of the bhajans My Hub lists (their own). Each at most twice a day (the catalog and Home's files: when the
// app's store does not have them); it stops at the first failure (no signal). Only for the person the store holds: a
// guest gets Home, the plan and the Songbook. (Home is kept each time the app opens through this worker; it is loaded
// here when it is not, as on the app's first opening, which came before its worker was ready.)
let keepingAhead = null;
async function keepAhead() {
  const cache = await caches.open(OFFLINE_CACHE);
  const due = async (url, kind = "fragment") => {
    const hit = await cache.match(offlineKey(url, kind));
    const at = hit ? Date.parse(hit.headers.get("X-BP-Stored-At") || "") : 0;
    return !at || Date.now() - at > KEEP_AHEAD_EVERY_MS;
  };
  const load = async (url, kind = "fragment") => {
    const headers = { Accept: "text/html", "X-Purpose": "prefetch" };
    if (kind === "fragment") headers["X-App-Shell"] = "1";
    const response = await fetch(url.pathname + url.search, { credentials: "same-origin", headers });
    const who = response.headers.get("X-BP-Who");
    const keep = keepableAnswer(url, response);
    const text = keep ? await response.clone().text() : "";
    await noteForOffline(url, kind, who, keep ? response : null);
    return text;
  };
  const origin = self.location.origin;
  const home = new URL("/", origin);
  let homePage = (await due(home, "page")) ? await load(home, "page") : "";
  if (!homePage) {
    const kept = await cache.match(offlineKey(home, "page"));
    homePage = kept ? await kept.text() : "";
  }
  await keepPageFiles(homePage);
  const texts = {};
  for (const path of ["/plan-view", "/master-bank", "/my-hub"]) {
    const url = new URL(path, origin);
    if (!(await due(url))) {
      if (path !== "/plan-view") {
        const kept = await cache.match(offlineKey(url, "fragment"));
        texts[path] = kept ? await kept.text() : "";
      }
      continue;
    }
    texts[path] = await load(url);
  }
  const catalog = catalogAddressIn(texts["/master-bank"]);
  if (catalog) {
    const appCache = await caches.open(CACHE_NAME);
    const request = new Request(new URL(catalog, origin).href);
    if (!(await appCache.match(request))) {
      const response = await fetch(request, { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (response.ok && response.status === 200) await keepCatalogVersion(appCache, request, response);
    }
  }
  const hub = texts["/my-hub"] || "";
  const ids = [...new Set([...hub.matchAll(/href="\/bhajan\/(\d+)"/g)].map((m) => m[1]))].slice(0, KEEP_AHEAD_BHAJANS);
  for (const id of ids) {
    const url = new URL(`/bhajan/${id}`, origin);
    if (await due(url)) await load(url);
  }
}

// The offline page (it lists what is kept on the phone: public/js/offline.js); its words inline when it was not kept.
async function offlineFallbackPage() {
  try {
    const cachedFallback = await caches.match("/offline.html");
    if (cachedFallback) return cachedFallback;
  } catch (_) {}
  return new Response(
    // (The same words, in English, Hindi and Gujarati, one under the other; no handler; the link reloads.)
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline · Bhajan Planner</title><style>body{font-family:system-ui,sans-serif;text-align:center;padding:56px 20px;background:#f7f3fe;color:#24163f;}h1{font-size:1.4em;}a{display:inline-block;padding:12px 24px;border-radius:999px;background:#5b2ea6;color:#fff;font-weight:700;text-decoration:none;margin-top:20px;}</style></head><body><h1>You are offline</h1><p>This page needs the internet. Check the connection, then try again.</p><h1 lang="hi">आप ऑफ़लाइन हैं</h1><p lang="hi">इस पेज के लिए इंटरनेट चाहिए। कनेक्शन देखें, फिर से कोशिश करें।</p><h1 lang="gu">આપ ઑફલાઇન છો</h1><p lang="gu">આ પેજ માટે ઇન્ટરનેટ જોઈએ. કનેક્શન તપાસો, પછી ફરી પ્રયાસ કરો.</p><a href="">Try again · फिर से कोशिश करें · ફરી પ્રયાસ કરો</a></body></html>',
    {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" }
    }
  );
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

  // 2. App Shell Fragment Requests (X-App-Shell: 1): network-first; offline, the kept copy (S5), else a clean 503
  if (request.headers.get("X-App-Shell") === "1") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          watchForOffline(event, url, "fragment", response);
          return response;
        })
        .catch(async () => {
          try {
            const copy = await offlineCopy(url, "fragment");
            if (copy) return copy;
          } catch (_) {}
          return new Response(JSON.stringify({ offline: true, error: "Network offline" }), {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" }
          });
        })
    );
    return;
  }

  // 3. The tanpura's loops and the keyboard's piano notes: cache-first, for instant (and offline) playing in the Mandir.
  // (A new folder for the tanpura, 2026-12-02: the old files under /audio/tanpura/ are not served from a cache again.)
  if (url.pathname.startsWith("/audio/tanpura2/") || url.pathname.startsWith("/audio/piano/")) {
    event.respondWith(
      caches.open(SOUNDS_CACHE).then((cache) =>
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
        const isCatalog = url.pathname === CATALOG_PATH;
        const versionedCatalog = isCatalog && Boolean(url.search);
        if (cached && versionedCatalog) return cached;
        const networkPromise = fetch(request)
          .then((response) => {
            if (response && response.ok && response.status === 200) {
              if (isCatalog) {
                const keeping = keepCatalogVersion(cache, request, response.clone()).catch(() => {});
                try {
                  event.waitUntil(keeping);
                } catch (_) {
                  /* the answer has gone already: it is kept all the same */
                }
              } else cache.put(request, response.clone());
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
        // No signal, and not this version: another version of the catalog kept here (S5), else nothing.
        const other = isCatalog ? await anyKeptCatalog(cache).catch(() => null) : null;
        return other || new Response("", { status: 503, statusText: "Offline" });
      })
    );
    return;
  }

  // 3C. Whole pages that may be kept for offline use (S5): network first; the kept copy when the network fails.
  if (request.mode === "navigate" && isOfflinePath(url) && url.pathname !== "/") {
    event.respondWith(
      navigationResponse(event)
        .then((response) => {
          watchForOffline(event, url, "page", response);
          return response;
        })
        .catch(() => offlinePageOr(url, offlineFallbackPage))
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
        const response = await navigationResponse(event);
        watchForOffline(event, url, "page", response);
        return response;
      })().catch(() => offlinePageOr(url, offlineFallbackPage))
    );
    return;
  }

  // 4. Document Navigation: network-first (navigation preload) with an offline fallback. Pages are not served from
  // the cache, except the ones kept for offline use above (S5). A page for someone else than the offline store holds
  // (the sign-in page after signing out) empties it.
  if (request.mode === "navigate") {
    event.respondWith(
      navigationResponse(event)
        .then((response) => {
          watchForOffline(event, url, "page", response);
          return response;
        })
        .catch(() => (url.pathname === "/" ? offlinePageOr(url, offlineFallbackPage) : offlineFallbackPage()))
    );
    return;
  }

  // 5A. Versioned CSS & Scripts (?v=): cache-first; a copy older than an hour is refreshed in the
  // background. A page load no longer waits for one revalidation per stylesheet and script.
  // (A worker's script too: the sheet window's PDF reader, which a bhajan's page also fetches ahead by itself.)
  const asset = ["style", "script", "worker"].includes(request.destination) || url.pathname.startsWith("/js/vendor/");
  if (asset && url.searchParams.has("v")) {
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
          if (fallback) return fallback;
          // (An empty worker would never answer; a failed one is noticed.)
          return request.destination === "worker" ? Response.error() : offlineAsset(request);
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
  // S5: load ahead the pages kept for offline use (the app asks once it is open and online), and forget them (a
  // singer signing out).
  if (event.data && event.data.type === "BP_KEEP_OFFLINE") {
    if (!keepingAhead) {
      keepingAhead = keepAhead()
        .catch(() => {})
        .finally(() => {
          keepingAhead = null;
        });
    }
    event.waitUntil(keepingAhead);
  }
  if (event.data && event.data.type === "BP_FORGET_OFFLINE") {
    event.waitUntil(caches.delete(OFFLINE_CACHE));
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
