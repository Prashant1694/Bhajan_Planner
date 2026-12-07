// Release plan S5: offline that works. The service worker (public/sw.js, run here in a sandbox with a working fake
// cache store and a fake network) keeps the pages a singer reaches for (Home, the Live Plan, the Songbook, bhajan
// pages, My Hub) and shows them, marked, when the network fails; an admin's too since 2026-12-07 (their /admin pages
// are not offline pages), and the store is emptied when the pages come for someone else. The server says whose a page is; the app shell shows the line.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const ORIGIN = "https://bp.test";

// The Cache API, enough of it: named stores of requests to responses, in the order put.
function fakeCaches() {
  const stores = new Map();
  const keyOf = (req) => {
    const u = new URL(typeof req === "string" ? req : req.url, ORIGIN);
    return u.pathname + u.search;
  };
  function store(name) {
    if (!stores.has(name)) {
      const map = new Map();
      stores.set(name, {
        map,
        put: async (req, res) => {
          const k = keyOf(req);
          map.delete(k);
          map.set(k, res);
        },
        match: async (req, opts = {}) => {
          const k = keyOf(req);
          if (map.has(k)) return map.get(k).clone();
          if (opts.ignoreSearch) {
            for (const [kk, v] of map) if (kk.split("?")[0] === k.split("?")[0]) return v.clone();
          }
          return undefined;
        },
        keys: async () => [...map.keys()].map((k) => new Request(ORIGIN + k)),
        delete: async (req) => map.delete(keyOf(req))
      });
    }
    return stores.get(name);
  }
  return {
    stores,
    api: {
      open: async (name) => store(name),
      keys: async () => [...stores.keys()],
      delete: async (name) => stores.delete(name),
      match: async (req, opts) => {
        for (const s of stores.values()) {
          const hit = await s.match(req, opts);
          if (hit) return hit;
        }
        return undefined;
      }
    }
  };
}

function loadWorker() {
  const listeners = {};
  const caches = fakeCaches();
  const fetched = [];
  let network = () => {
    throw new TypeError("Failed to fetch");
  };
  const sandbox = {
    self: {
      location: new URL(`${ORIGIN}/sw.js`),
      addEventListener: (type, fn) => {
        listeners[type] = fn;
      },
      registration: {},
      clients: { claim: async () => {}, matchAll: async () => [] },
      skipWaiting: () => Promise.resolve()
    },
    caches: caches.api,
    fetch: async (req, init) => {
      const url = new URL(typeof req === "string" ? req : req.url, ORIGIN);
      fetched.push({ path: url.pathname + url.search, headers: (init && init.headers) || (req.headers && Object.fromEntries(req.headers)) || {} });
      return network(url, init);
    },
    URL,
    Request,
    Response,
    Headers,
    console,
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(read("public/sw.js"), sandbox);
  const name = (prefix) => [...caches.stores.keys()].find((n) => n.startsWith(prefix));
  const keysOf = (prefix) => {
    const n = name(prefix);
    return n ? [...caches.stores.get(n).map.keys()] : [];
  };
  return {
    caches,
    fetched,
    online(fn) {
      network = fn;
    },
    offline() {
      network = () => {
        throw new TypeError("Failed to fetch");
      };
    },
    kept: () => keysOf("bp-offline-pages-").filter((k) => k !== "/__bp_offline/owner"),
    async owner() {
      const n = name("bp-offline-pages-");
      const hit = n && caches.stores.get(n).map.get("/__bp_offline/owner");
      return hit ? hit.clone().text() : "";
    },
    // A request through the worker's fetch handler: the app's own page load (fragment) or a whole page (navigate).
    async open(pathname, { kind = "fragment" } = {}) {
      const headers = new Headers(kind === "fragment" ? { "X-App-Shell": "1", Accept: "text/html" } : { Accept: "text/html" });
      const req = { url: `${ORIGIN}${pathname}`, method: "GET", mode: kind === "fragment" ? "cors" : "navigate", headers, destination: kind === "fragment" ? "" : "document" };
      const waits = [];
      let answer = null;
      listeners.fetch({
        request: req,
        preloadResponse: Promise.resolve(undefined),
        respondWith: (p) => {
          answer = p;
        },
        waitUntil: (p) => waits.push(p)
      });
      const res = await answer;
      await Promise.all(waits);
      return res;
    },
    // A request the page makes itself (the Songbook's catalog): neither a whole page nor the app's own page load.
    async get(pathname, { destination = "" } = {}) {
      const req = { url: `${ORIGIN}${pathname}`, method: "GET", mode: "cors", headers: new Headers({ Accept: "application/json" }), destination };
      const waits = [];
      let answer = null;
      listeners.fetch({ request: req, respondWith: (p) => (answer = p), waitUntil: (p) => waits.push(p) });
      const res = await answer;
      await Promise.all(waits);
      return res;
    },
    appCache: () => keysOf("bhajan-planner-"),
    async message(data) {
      const waits = [];
      listeners.message({ data, waitUntil: (p) => waits.push(p) });
      await Promise.all(waits);
    },
    async activate() {
      const waits = [];
      listeners.activate({ waitUntil: (p) => waits.push(p) });
      await Promise.all(waits);
    }
  };
}

const html = (body, who, extra = {}) => () =>
  new Response(`<!DOCTYPE html><html><head><title>t</title></head><body>${body}</body></html>`, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", ...(who ? { "X-BP-Who": who } : {}), "X-App-Version": "2.0.0", ...extra }
  });

const SINGER_A = "singer:aaaaaaaaaaaaaaaaaaaa";
const SINGER_B = "singer:bbbbbbbbbbbbbbbbbbbb";
const ADMIN_C = "admin:cccccccccccccccccccc";

test("S5: a singer's Live Plan is kept, and shown from the phone, marked, when the network fails", async () => {
  const w = loadWorker();
  w.online(html("<main>plan of the week</main>", SINGER_A));
  const live = await w.open("/plan-view");
  assert.equal(live.status, 200);
  assert.deepEqual(w.kept(), ["/__bp_offline/fragment/plan-view"]);
  assert.equal(await w.owner(), SINGER_A);

  w.offline();
  const copy = await w.open("/plan-view");
  assert.equal(copy.status, 200);
  assert.match(await copy.text(), /plan of the week/);
  assert.match(copy.headers.get("X-BP-Offline-Copy"), /^\d{4}-\d{2}-\d{2}T/, "says when it was kept");
  assert.equal(copy.headers.get("X-App-Version"), null, "never taken for a new build");

  // Another date's plan, not kept: the coming one's copy rather than nothing.
  const other = await w.open("/plan-view?session_date=2027-01-07");
  assert.equal(other.status, 200);
  assert.match(await other.text(), /plan of the week/);

  // A page that is not kept (Mark needs the server): the app's clean "offline" answer.
  const mark = await w.open("/submit-form");
  assert.equal(mark.status, 503);
});

test("S5: a page for someone else empties the store first; an admin's singer pages are kept, plain \"admin\" keeps none", async () => {
  const w = loadWorker();
  w.online(html("<main>my hub of A</main>", SINGER_A));
  await w.open("/my-hub");
  await w.open("/bhajan/12");
  assert.equal(w.kept().length, 2);

  // Not kept (not one of the offline pages), and the person is the same: nothing changes.
  w.online(html("<main>mark</main>", SINGER_A));
  await w.open("/submit-form");
  assert.equal(w.kept().length, 2);

  // An answer that does not say whose it is (an older server): nothing changes either.
  w.online(html("<main>old</main>", null));
  await w.open("/plan-view");
  assert.equal(w.kept().length, 2);

  // Another singer signs in on this phone: A's pages go before B's are kept.
  w.online(html("<main>my hub of B</main>", SINGER_B));
  await w.open("/my-hub");
  assert.deepEqual(w.kept(), ["/__bp_offline/fragment/my-hub"]);
  assert.equal(await w.owner(), SINGER_B);
  w.offline();
  assert.match(await (await w.open("/my-hub")).text(), /my hub of B/);
  assert.equal((await w.open("/bhajan/12")).status, 503, "A's bhajan page is gone");

  // An admin signs in: nothing of B's stays, and the admin's singer pages are kept for them (2026-12-07).
  w.online(html("<main>plan for admin</main>", ADMIN_C));
  await w.open("/plan-view");
  await w.open("/", { kind: "page" });
  assert.deepEqual(w.kept().sort(), ["/__bp_offline/fragment/plan-view", "/__bp_offline/page/"]);
  assert.equal(await w.owner(), ADMIN_C);
  // Their admin pages are not offline pages.
  w.online(html("<main>sessions</main>", ADMIN_C));
  await w.open("/admin", { kind: "page" });
  await w.open("/admin/singers", { kind: "page" });
  assert.equal(w.kept().length, 2);
  w.offline();
  assert.match(await (await w.open("/plan-view")).text(), /plan for admin/);

  // An older server's plain "admin": nothing of the one before stays, and nothing is kept (as before).
  w.online(html("<main>plan for admin</main>", "admin"));
  await w.open("/plan-view");
  assert.deepEqual(w.kept(), []);

  // Signed out (a guest's page): a visitor's plan and Songbook are kept as before.
  w.online(html("<main>public plan</main>", "guest"));
  await w.open("/plan-view");
  assert.deepEqual(w.kept(), ["/__bp_offline/fragment/plan-view"]);
  assert.equal(await w.owner(), "guest");

  // A page answered for another address (a redirect the app shell follows) is not kept under this one.
  const v = loadWorker();
  v.online(html("<main>sign in</main>", "guest", { "X-Shell-Url": "/singer/login" }));
  await v.open("/my-hub");
  assert.deepEqual(v.kept(), []);
});

test("S5: opening the app with no signal shows Home's kept page, or Home showing the page asked for", async () => {
  const w = loadWorker();
  w.online(html("<main>home of A</main>", SINGER_A));
  await w.open("/", { kind: "page" });
  w.online(html("<main>songbook</main>", SINGER_A));
  await w.open("/master-bank");
  assert.deepEqual(w.kept().sort(), ["/__bp_offline/fragment/master-bank", "/__bp_offline/page/"]);

  w.offline();
  const home = await w.open("/", { kind: "page" });
  const homeHtml = await home.text();
  assert.match(homeHtml, /home of A/);
  assert.match(homeHtml, /<head><meta name="bp-offline-copy" content="\d{4}-\d{2}-\d{2}T[^"]+">/);

  // The Songbook was loaded inside the app, not opened as a whole page: Home, told to show it.
  const bank = await w.open("/master-bank", { kind: "page" });
  const bankHtml = await bank.text();
  assert.match(bankHtml, /home of A/);
  assert.match(bankHtml, /<meta name="bp-offline-goto" content="\/master-bank">/);

  // Nothing kept for it: the offline page (its words in three languages when the page itself was not kept).
  const mark = await w.open("/submit-form", { kind: "page" });
  assert.equal(mark.status, 200);
  assert.match(await mark.text(), /You are offline/);
  const bhajan = await w.open("/bhajan/99", { kind: "page" });
  assert.match(await bhajan.text(), /You are offline/);
});

test("S5: the pages a singer reaches for are loaded ahead, at most twice a day, and signing out forgets them", async () => {
  const w = loadWorker();
  const pages = {
    "/": "<main>home</main>",
    "/plan-view": "<main>plan</main>",
    "/master-bank": '<main>songbook<script id="allMasterBhajansData" type="application/json" data-src="/api/master-bhajans/catalog.json?v=abc123"></script></main>',
    "/my-hub": '<main><a href="/bhajan/5">Gajavadana</a><a href="/bhajan/7">Om Shiva</a><a href="/bhajan/5">again</a></main>',
    "/bhajan/5": "<main>Gajavadana words</main>",
    "/bhajan/7": "<main>Om Shiva words</main>"
  };
  const CATALOG = "/api/master-bhajans/catalog.json?v=abc123";
  w.online((url) =>
    url.pathname === "/api/master-bhajans/catalog.json"
      ? new Response('{"bhajans":[]}', { status: 200, headers: { "Content-Type": "application/json" } })
      : html(pages[url.pathname] || "<main>?</main>", SINGER_A)()
  );
  await w.message({ type: "BP_KEEP_OFFLINE" });
  assert.deepEqual(w.fetched.map((f) => f.path), ["/", "/plan-view", "/master-bank", "/my-hub", CATALOG, "/bhajan/5", "/bhajan/7"]);
  const fragments = w.fetched.filter((f) => f.path !== CATALOG && f.path !== "/");
  assert.ok(fragments.every((f) => f.headers["X-App-Shell"] === "1" && f.headers["X-Purpose"] === "prefetch"), "as the app's own loads, marked as ahead of use");
  // Home as the whole page the app opens on (not kept yet: the app's first opening came before its worker was ready).
  const home = w.fetched.find((f) => f.path === "/");
  assert.ok(!home.headers["X-App-Shell"] && home.headers["X-Purpose"] === "prefetch", "Home as a whole page, marked as ahead of use");
  // The Songbook's catalog (its search and filters) goes to the app's own store, at the address its page names.
  assert.deepEqual(w.appCache(), [CATALOG]);
  assert.deepEqual(w.kept().sort(), [
    "/__bp_offline/fragment/bhajan/5",
    "/__bp_offline/fragment/bhajan/7",
    "/__bp_offline/fragment/master-bank",
    "/__bp_offline/fragment/my-hub",
    "/__bp_offline/fragment/plan-view",
    "/__bp_offline/page/"
  ]);

  // Asked again within the day: nothing is loaded again (the catalog is there).
  await w.message({ type: "BP_KEEP_OFFLINE" });
  assert.equal(w.fetched.length, 7);

  // Home kept as the app opened (the usual way): not loaded again ahead.
  const opened = loadWorker();
  opened.online((url) => html(pages[url.pathname] || "<main>?</main>", SINGER_A)());
  await opened.open("/", { kind: "page" });
  await opened.message({ type: "BP_KEEP_OFFLINE" });
  assert.equal(opened.fetched.filter((f) => f.path === "/").length, 1, "only the app's own opening");

  // No signal: it stops quietly.
  const quiet = loadWorker();
  await quiet.message({ type: "BP_KEEP_OFFLINE" });
  assert.equal(quiet.fetched.length, 1);
  assert.deepEqual(quiet.kept(), []);

  await w.message({ type: "BP_FORGET_OFFLINE" });
  assert.deepEqual(w.kept(), []);
});

test("S5: offline, the Songbook's search gets the catalog kept on the phone, of whichever version", async () => {
  const w = loadWorker();
  w.online(() => new Response('{"bhajans":[{"id":1}],"v":"old"}', { status: 200, headers: { "Content-Type": "application/json" } }));
  assert.equal((await w.get("/api/master-bhajans/catalog.json?v=old")).status, 200);
  assert.deepEqual(w.appCache(), ["/api/master-bhajans/catalog.json?v=old"]);

  // A newer catalog replaces the older version in the store.
  w.online(() => new Response('{"bhajans":[{"id":1},{"id":2}],"v":"new"}', { status: 200, headers: { "Content-Type": "application/json" } }));
  await w.get("/api/master-bhajans/catalog.json?v=new");
  assert.deepEqual(w.appCache(), ["/api/master-bhajans/catalog.json?v=new"]);

  // No signal, and the kept Songbook asks for another version: the one kept answers rather than nothing.
  w.offline();
  const other = await w.get("/api/master-bhajans/catalog.json?v=older");
  assert.equal(other.status, 200);
  assert.match(await other.text(), /"v":"new"/);
  // Nothing kept: the clean "offline" answer the Songbook already handles.
  assert.equal((await loadWorker().get("/api/master-bhajans/catalog.json?v=x")).status, 503);
  // A bhajan's words are not taken for another bhajan's.
  assert.equal((await w.get("/api/bhajan/4/lyrics")).status, 503);
});

test("S5: the files Home loads (its language's phrases, that script's font, scripts the install does not bring) are kept with it", async () => {
  const w = loadWorker();
  const APP_CACHE = `bhajan-planner-${read("public/sw.js").match(/const CACHE_VERSION = "([^"]+)"/)[1]}`;
  // What the app's install brought already.
  const app = await w.caches.api.open(APP_CACHE);
  await app.put(`${ORIGIN}/js/ui/i18n.js?v=4`, new Response("// phrases code"));
  await app.put(`${ORIGIN}/css/sandhya/tokens.css?v=10`, new Response("/* tokens */"));
  const home =
    '<script src="/i18n/gu.js?v=abc123"></script><script src="/js/ui/i18n.js?v=4"></script>' +
    '<link rel="preload" href="/fonts/noto-sans-gujarati-v27-gujarati.woff2" as="font" type="font/woff2" crossorigin>' +
    '<link rel="stylesheet" href="/css/sandhya/tokens.css?v=10">' +
    '<link rel="icon" href="/images/icons/icon-192x192.png"><link rel="manifest" href="/manifest.dev.json">' +
    '<script src="https://cdn.example/x.js"></script><script src="//cdn.example/y.js"></script>' +
    '<main>home</main><script src="/js/live-stream-player.js?v=1.6"></script>';
  w.online((url) => {
    if (url.pathname === "/") return html(home, SINGER_A)();
    if (/^\/(js|i18n|fonts|css)\//.test(url.pathname)) return new Response(`// ${url.pathname}`, { status: 200 });
    return html("<main>page</main>", SINGER_A)();
  });
  await w.message({ type: "BP_KEEP_OFFLINE" });
  const files = ["/i18n/gu.js?v=abc123", "/fonts/noto-sans-gujarati-v27-gujarati.woff2", "/js/live-stream-player.js?v=1.6"];
  assert.deepEqual(w.fetched.map((f) => f.path).slice(0, 4), ["/", ...files], "only what the store lacks: no image, manifest or other site's file");
  for (const file of files) assert.ok(w.appCache().includes(file), `${file} is kept`);

  // No signal: the page's phrases and its font come from the phone.
  w.offline();
  const phrases = await w.get("/i18n/gu.js?v=abc123", { destination: "script" });
  assert.equal(phrases.status, 200);
  assert.match(await phrases.text(), /\/i18n\/gu\.js/);
  assert.equal((await w.get("/fonts/noto-sans-gujarati-v27-gujarati.woff2", { destination: "font" })).status, 200);

  // Asked again within the day: Home's kept page is read, and nothing is fetched again.
  const before = w.fetched.length;
  w.online(() => html("<main>page</main>", SINGER_A)());
  await w.message({ type: "BP_KEEP_OFFLINE" });
  assert.equal(w.fetched.length, before);
});

test("S5: app updates keep the offline pages and the tanpura's sounds; older app caches go", async () => {
  const w = loadWorker();
  await w.caches.api.open("bhajan-planner-v1.0");
  await w.caches.api.open("bp-offline-pages-v1");
  await w.caches.api.open("bp-sounds-v1");
  await w.activate();
  const names = [...w.caches.stores.keys()];
  assert.ok(!names.includes("bhajan-planner-v1.0"));
  assert.ok(names.includes("bp-offline-pages-v1") && names.includes("bp-sounds-v1"));
  const sw = read("public/sw.js");
  assert.match(sw, /url\.pathname\.startsWith\("\/audio\/piano\/"\)\) \{\s*event\.respondWith\(\s*caches\.open\(SOUNDS_CACHE\)/);
  assert.match(sw, /"\/js\/offline\.js",/, "the offline page's list is kept with it");
});

test("S5: the server says whose a page is: a guest, a singer or an admin, by a code that hides their id", async () => {
  const { offlineWho, singerCode, adminCode } = require("../services/offlineWho");
  assert.equal(offlineWho({}), "guest");
  // An admin (2026-12-07: their singer pages are kept too): by their id and the singer they are also signed in as.
  assert.match(offlineWho({ admin: { id: 2 } }), /^admin:[0-9a-f]{20}$/);
  assert.equal(offlineWho({ admin: { id: 2 }, singer: { id: 3 } }), `admin:${adminCode(2, 3)}`);
  assert.notEqual(adminCode(2, 3), adminCode(2, null), "signing in as a singer too is someone else's store");
  assert.notEqual(adminCode(2, null), adminCode(5, null));
  assert.notEqual(adminCode(3, null), singerCode(3));
  assert.match(offlineWho({ admin: true }), /^admin:[0-9a-f]{20}$/);
  assert.match(offlineWho({ singer: { id: 3 } }), /^singer:[0-9a-f]{20}$/);
  assert.equal(singerCode(3), singerCode(3));
  assert.notEqual(singerCode(3), singerCode(4));
  assert.ok(!offlineWho({ singer: { id: 31337 } }).includes("31337"));

  const visitor = await request(app).get("/plan-view");
  assert.equal(visitor.headers["x-bp-who"], "guest");
  const csrfOf = (h) => (h.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || h.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/) || [])[1] || "";
  const singer = request.agent(app);
  const login = await singer.get("/singer/login");
  const signedIn = await singer.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(signedIn.status, 200);
  const page = await singer.get("/plan-view").set("X-App-Shell", "1");
  assert.equal(page.headers["x-bp-who"], offlineWho({ singer: { id: 1 } }));

  const admin = request.agent(app);
  const form = await admin.get("/admin-login");
  await admin.post("/admin-login").type("form").send({ username: process.env.SUPER_ADMIN_USER, password: process.env.SUPER_ADMIN_PASS, _csrf: csrfOf(form.text) });
  const adminWho = (await admin.get("/plan-view")).headers["x-bp-who"];
  assert.match(adminWho, /^admin:[0-9a-f]{20}$/);
  assert.equal((await admin.get("/master-bank")).headers["x-bp-who"], adminWho, "the same admin, the same store");
});

test("S5: the app shows the offline line, opens the page asked for, refuses marking politely and loads pages ahead", () => {
  const router = read("public/js/app-shell-router.js");
  assert.match(router, /res\.headers\.get\("X-BP-Offline-Copy"\)/);
  assert.match(router, /function showOfflineLine/);
  assert.match(router, /meta\[name="bp-offline-copy"\]/);
  assert.match(router, /meta\[name="bp-offline-goto"\]/);
  assert.match(router, /js\.shell\.offlineMark/);
  const keep = router.slice(router.indexOf("function keepPagesForOffline"), router.indexOf("function boot()"));
  assert.doesNotMatch(keep, /hasAdmin/, "an admin's singer pages are kept too (2026-12-07)");
  assert.match(keep, /saveData/, "not when the phone saves data");
  // The app's first opening, which no worker controls yet: the active worker is asked all the same.
  assert.match(keep, /serviceWorker\.ready\.then\(\(registration\) => registration\.active && registration\.active\.postMessage\(\{ type: "BP_KEEP_OFFLINE" \}\)/);
  assert.match(keep, /BP_KEEP_OFFLINE/);
  assert.match(read("public/js/mark.js"), /navigator\.onLine === false\) \{\s*if \(window\.BPUI[^\n]*js\.mark\.offline/);
  assert.match(read("public/js/hub.js"), /BP_FORGET_OFFLINE/);
  // The admin pages' own sign-out forgets them as well.
  assert.match(read("public/js/ui/admin-shell.js"), /matches\("\[data-admin-signout\]"\)[\s\S]*BP_FORGET_OFFLINE/);
  assert.match(read("public/offline.html"), /<script src="\/js\/offline\.js" defer><\/script>/);
  assert.match(read("public/offline.html"), /id="offlineKeptList"/);
  for (const lang of ["en", "hi", "gu"]) {
    const phrases = JSON.parse(read(`locales/${lang}.json`));
    for (const key of ["js.shell.offlineAsOf", "js.shell.offlineMark", "js.mark.offline"]) assert.ok(phrases[key], `${lang}: ${key}`);
    assert.match(phrases["js.shell.offlineAsOf"], /\{time\}/);
  }
});
