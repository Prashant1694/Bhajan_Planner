// Release plan S5: offline that works. The service worker (public/sw.js, run here in a sandbox with a working fake
// cache store and a fake network) keeps the pages a singer reaches for (Home, the Live Plan, the Songbook, bhajan
// pages, My Hub) and shows them, marked, when the network fails; an admin's page is never kept, and the store is
// emptied when the pages come for someone else. The server says whose a page is; the app shell shows the line.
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

test("S5: an admin's page is never kept, and a page for someone else empties the store first", async () => {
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

  // An admin signs in: nothing of B's stays, and the admin's pages are not kept.
  w.online(html("<main>plan for admin</main>", "admin"));
  await w.open("/plan-view");
  await w.open("/", { kind: "page" });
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
    "/plan-view": "<main>plan</main>",
    "/master-bank": "<main>songbook</main>",
    "/my-hub": '<main><a href="/bhajan/5">Gajavadana</a><a href="/bhajan/7">Om Shiva</a><a href="/bhajan/5">again</a></main>',
    "/bhajan/5": "<main>Gajavadana words</main>",
    "/bhajan/7": "<main>Om Shiva words</main>"
  };
  w.online((url) => html(pages[url.pathname] || "<main>?</main>", SINGER_A)());
  await w.message({ type: "BP_KEEP_OFFLINE" });
  assert.deepEqual(w.fetched.map((f) => f.path), ["/plan-view", "/master-bank", "/my-hub", "/bhajan/5", "/bhajan/7"]);
  assert.ok(w.fetched.every((f) => f.headers["X-App-Shell"] === "1" && f.headers["X-Purpose"] === "prefetch"), "as the app's own loads, marked as ahead of use");
  assert.deepEqual(w.kept().sort(), [
    "/__bp_offline/fragment/bhajan/5",
    "/__bp_offline/fragment/bhajan/7",
    "/__bp_offline/fragment/master-bank",
    "/__bp_offline/fragment/my-hub",
    "/__bp_offline/fragment/plan-view"
  ]);

  // Asked again within the day: nothing is loaded again.
  await w.message({ type: "BP_KEEP_OFFLINE" });
  assert.equal(w.fetched.length, 5);

  // No signal: it stops quietly.
  const quiet = loadWorker();
  await quiet.message({ type: "BP_KEEP_OFFLINE" });
  assert.equal(quiet.fetched.length, 1);
  assert.deepEqual(quiet.kept(), []);

  await w.message({ type: "BP_FORGET_OFFLINE" });
  assert.deepEqual(w.kept(), []);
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

test("S5: the server says whose a page is: a guest, a singer by a code that hides their id, an admin", async () => {
  const { offlineWho, singerCode } = require("../services/offlineWho");
  assert.equal(offlineWho({}), "guest");
  assert.equal(offlineWho({ admin: true, singer: { id: 3 } }), "admin");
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
  assert.equal((await admin.get("/plan-view")).headers["x-bp-who"], "admin");
});

test("S5: the app shows the offline line, opens the page asked for, refuses marking politely and loads pages ahead", () => {
  const router = read("public/js/app-shell-router.js");
  assert.match(router, /res\.headers\.get\("X-BP-Offline-Copy"\)/);
  assert.match(router, /function showOfflineLine/);
  assert.match(router, /meta\[name="bp-offline-copy"\]/);
  assert.match(router, /meta\[name="bp-offline-goto"\]/);
  assert.match(router, /js\.shell\.offlineMark/);
  const keep = router.slice(router.indexOf("function keepPagesForOffline"), router.indexOf("function boot()"));
  assert.match(keep, /bootCfg\.hasAdmin/, "not for an admin");
  assert.match(keep, /saveData/, "not when the phone saves data");
  assert.match(keep, /BP_KEEP_OFFLINE/);
  assert.match(read("public/js/mark.js"), /navigator\.onLine === false\) \{\s*if \(window\.BPUI[^\n]*js\.mark\.offline/);
  assert.match(read("public/js/hub.js"), /BP_FORGET_OFFLINE/);
  assert.match(read("public/offline.html"), /<script src="\/js\/offline\.js" defer><\/script>/);
  assert.match(read("public/offline.html"), /id="offlineKeptList"/);
  for (const lang of ["en", "hi", "gu"]) {
    const phrases = JSON.parse(read(`locales/${lang}.json`));
    for (const key of ["js.shell.offlineAsOf", "js.shell.offlineMark", "js.mark.offline"]) assert.ok(phrases[key], `${lang}: ${key}`);
    assert.match(phrases["js.shell.offlineAsOf"], /\{time\}/);
  }
});
