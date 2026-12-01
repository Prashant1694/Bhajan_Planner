// Redesign R0.8: a signed-in singer's or an admin's page is never kept by the service worker for offline use. The
// server marks those responses with X-BP-Personal: 1, and the worker (public/sw.js, run here in a sandbox with a fake
// cache and network) does not store a page that carries it.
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

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}

test("R0.8: pages are marked personal for a signed-in singer or admin, never for a visitor", async () => {
  for (const page of ["/plan-view", "/master-bank", "/"]) {
    const res = await request(app).get(page);
    assert.equal(res.status, 200, page);
    assert.equal(res.headers["x-bp-personal"], undefined, `${page} is not personal for a visitor`);
  }

  const singer = request.agent(app);
  const login = await singer.get("/singer/login");
  const signedIn = await singer.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(signedIn.status, 200);
  for (const page of ["/plan-view", "/master-bank"]) {
    assert.equal((await singer.get(page)).headers["x-bp-personal"], "1", `${page} is personal for a signed-in singer`);
  }

  const admin = request.agent(app);
  const form = await admin.get("/admin-login");
  await admin.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: csrfOf(form.text)
  });
  for (const page of ["/plan-view", "/master-bank", "/admin"]) {
    assert.equal((await admin.get(page)).headers["x-bp-personal"], "1", `${page} is personal for an admin`);
  }
});

// Runs public/sw.js in a sandbox: its fetch handler sees a fake network and a fake cache.
function loadWorker() {
  const source = fs.readFileSync(path.join(__dirname, "..", "public", "sw.js"), "utf8");
  const listeners = {};
  const stored = [];
  let respond = () => new Response("");
  const cache = {
    put: async (req) => {
      stored.push(new URL(typeof req === "string" ? req : req.url, "https://bp.test").pathname);
    },
    match: async () => undefined,
    keys: async () => [],
    delete: async () => true
  };
  const sandbox = {
    self: {
      location: new URL("https://bp.test/sw.js"),
      addEventListener: (type, fn) => {
        listeners[type] = fn;
      },
      registration: {},
      clients: {},
      skipWaiting: () => Promise.resolve()
    },
    caches: { open: async () => cache, keys: async () => [], delete: async () => true, match: async () => undefined },
    fetch: async () => respond(),
    URL,
    Request,
    Response,
    Headers,
    console,
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return {
    stored,
    async open(pathname, makeResponse) {
      respond = makeResponse;
      const waits = [];
      let answer = null;
      listeners.fetch({
        request: new Request(`https://bp.test${pathname}`),
        preloadResponse: Promise.resolve(undefined),
        respondWith: (p) => {
          answer = p;
        },
        waitUntil: (p) => {
          waits.push(p);
        }
      });
      const res = await answer;
      await Promise.all(waits);
      return res;
    }
  };
}

const page = (html, headers = {}) => () => new Response(html, { status: 200, headers: { "Content-Type": "text/html", ...headers } });

test("R0.8: the service worker keeps a visitor's Live Plan for offline use, never a personal one", async () => {
  const worker = loadWorker();
  const visitor = await worker.open("/plan-view", page("<main>plan</main>"));
  assert.equal(visitor.status, 200);
  assert.deepEqual(worker.stored, ["/plan-view"], "a visitor's page is kept");

  const personal = loadWorker();
  const res = await personal.open("/plan-view", page("<main>plan</main>", { "X-BP-Personal": "1" }));
  assert.equal(res.status, 200, "the page is still shown");
  assert.deepEqual(personal.stored, [], "a personal page is not kept, even without markers in its HTML");

  const songbook = loadWorker();
  await songbook.open("/master-bank", page("<main>songbook</main>", { "X-BP-Personal": "1" }));
  assert.deepEqual(songbook.stored, [], "the same for the Songbook");

  // The shell's start-up data (a JSON block since redesign R6.1) keeps a page out of the cache, as the old markers did.
  const marked = loadWorker();
  await marked.open("/plan-view", page('<script type="application/json" id="shellBoot">{"initialTab":"plan","hasSinger":true}</script>'));
  assert.deepEqual(marked.stored, []);
  const older = loadWorker();
  await older.open("/plan-view", page("<script>window.__SHELL_BOOT__ = { hasSinger: true }</script>"));
  assert.deepEqual(older.stored, []);
});
