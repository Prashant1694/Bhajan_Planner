// The app moved to SSSSO Gandhinagar's own address (2026-12-25): an address it had before shows "We have moved" and
// nothing else (middleware/movedAddress.js, config/site.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const request = require("supertest");

const { setupTestDb } = require("./setup");
const { SITE_HOST, SITE_ORIGIN, OLD_HOSTS } = require("../config/site");
const { newAddress } = require("../middleware/movedAddress");
const { escapeHtml } = require("../public/js/ui/i18n");

const ROOT = path.join(__dirname, "..");
const OLD = [...OLD_HOSTS][0];
const PAGE = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"; // what a browser asks for a page with
const phrase = (lang, key) => escapeHtml(JSON.parse(fs.readFileSync(path.join(ROOT, "locales", `${lang}.json`), "utf8"))[key]);
const button = (html) => (html.match(/href="([^"]+)"[^>]*data-moved-open/) || [])[1];

let app;
const old = (method, url) => request(app)[method](url).set("Host", OLD).set("Accept", PAGE);
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

test("the old address shows the moved page, stores nothing and is not for search engines", async () => {
  const res = await old("get", "/");
  assert.equal(res.status, 200);
  assert.ok(res.text.includes(phrase("en", "moved.title")) && res.text.includes(SITE_HOST));
  assert.equal(button(res.text), `${SITE_ORIGIN}/`);
  assert.equal(res.headers["set-cookie"], undefined, "no session, no form token");
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["x-robots-tag"], "noindex");
  assert.doesNotMatch(res.text, /<script(?![^>]*\ssrc=)|\son[a-z]+="|rel="manifest"/, "no inline script or handler, and it cannot be installed");
  assert.equal((await old("get", "/").set("Host", `${OLD.toUpperCase()}:443`)).text.includes("data-moved-open"), true);
});

test("an old link leads to the same page at the new address, with the language chosen here", async () => {
  assert.equal(button((await old("get", "/plan-view?date=2026-12-31&x=1")).text), `${SITE_ORIGIN}/plan-view?date=2026-12-31&amp;x=1`);
  const hindi = await old("get", "/bhajan/12").set("Cookie", "bp_lang=hi");
  assert.match(hindi.text, /<html lang="hi"/);
  for (const key of ["moved.title", "moved.lead", "moved.open", "moved.once", "moved.step.signIn", "moved.step.install", "moved.step.reminders"]) {
    assert.ok(hindi.text.includes(phrase("hi", key)), key);
  }
  assert.equal(button(hindi.text), `${SITE_ORIGIN}/bhajan/12?lang=hi`);
  const gujarati = await old("get", "/bhajan/12?lang=gu").set("Cookie", "bp_lang=hi");
  assert.ok(gujarati.text.includes(phrase("gu", "moved.title")));
  assert.equal(button(gujarati.text), `${SITE_ORIGIN}/bhajan/12?lang=gu`);
  assert.match(gujarati.text, /href="\/bhajan\/12\?lang=en" lang="en"/);
  assert.ok((await old("get", "/").set("Accept-Language", "gu-IN,gu;q=0.9")).text.includes(phrase("gu", "moved.title")));
});

test("the new address of anything that is not a page of this app is Home, never another site", () => {
  const home = `${SITE_ORIGIN}/`;
  for (const odd of ["//evil.example/x", "/\\evil.example/x", "https://evil.example/", "javascript:alert(1)", "/" + "a".repeat(1200), "", undefined, "/launch.html", "/offline.html", "/logout", "/singer/logout", "/logout?to=//evil.example/x"]) {
    assert.equal(newAddress(odd), home, String(odd).slice(0, 40));
  }
  assert.equal(newAddress("/logout?to=%2Fplan-view%3Fdate%3D2026-12-31"), `${home}plan-view?date=2026-12-31`);
});

test("the old app still open on a phone leaves its frame for the moved page; its other requests end plainly", async () => {
  const inFrame = await old("get", "/plan-view?date=2026-12-31").set("Accept", "text/html").set("X-App-Shell", "1");
  const to = inFrame.headers["x-shell-url"];
  assert.match(to, /^\/logout\?to=/, "every version of the app's router opens /logout as a whole page");
  assert.equal(button((await old("get", to)).text), `${SITE_ORIGIN}/plan-view?date=2026-12-31`);

  const api = await old("get", "/api/master-bhajans/catalog.json").set("Accept", "*/*");
  assert.equal(api.status, 410);
  assert.equal(api.body.error, "moved");
  assert.equal((await old("post", "/api/singer/login").set("Accept", "application/json").send({ singer_id: 1, pin: "1234" })).status, 410);
  const form = await old("post", "/submit-form").type("form").send({ title: "x" });
  assert.equal(form.status, 200, "a form a person sent shows the page, not data");
  assert.equal(button(form.text), `${SITE_ORIGIN}/`);
});

test("the page's own files are served there, and /sw.js is the small worker that ends the old app", async () => {
  const html = (await old("get", "/")).text;
  const files = [...html.matchAll(/(?:src|href)="(\/(?:css|js|images)\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(files.length >= 8);
  for (const file of files) assert.equal((await old("get", file)).status, 200, file);
  const worker = await old("get", "/sw.js").set("Accept", "*/*");
  assert.equal(worker.status, 200);
  assert.match(worker.headers["content-type"], /javascript/);
  assert.match(worker.headers["cache-control"], /no-store/);
  assert.equal(worker.text, fs.readFileSync(path.join(ROOT, "public", "moved-sw.js"), "utf8"));
});

test("the new address, the development site and a local copy are not touched", async () => {
  for (const host of [SITE_HOST, "bhajanschedular-development.up.railway.app", "localhost:5000", `x${OLD}`, `${OLD}.example`]) {
    const res = await request(app).get("/").set("Host", host).set("Accept", PAGE);
    assert.equal(res.status, 200, host);
    assert.doesNotMatch(res.text, /data-moved-open/, host);
  }
  assert.match((await request(app).get("/sw.js").set("Host", SITE_HOST)).text, /CACHE_VERSION/);
});

test("the small worker empties what the old app kept and opens reminders at the new address", async () => {
  const on = {};
  const shown = [];
  const opened = [];
  const kept = new Set(["bhajan-planner-v6.17", "bp-offline-pages-v1", "bp-sounds-v1"]);
  let closed = 0;
  const self = {
    addEventListener: (name, act) => (on[name] = act),
    skipWaiting: () => {},
    registration: { showNotification: async (title, options) => shown.push({ title, ...options }) },
    clients: { claim: async () => {}, openWindow: async (url) => opened.push(url) }
  };
  const caches = { keys: async () => [...kept], delete: async (key) => kept.delete(key) };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "public", "moved-sw.js"), "utf8"), { self, caches, URL, Date });
  const fire = async (name, event) => {
    let work;
    on[name]({ waitUntil: (p) => (work = p), ...event });
    await work;
  };
  await fire("activate", {});
  assert.equal(kept.size, 0);
  await fire("push", { data: { json: () => ({ title: "Marking is open", body: "For Thursday", url: "/submit-form?date=2026-12-31" }) } });
  assert.equal(shown[0].title, "Marking is open");
  const tap = (url) => fire("notificationclick", { notification: { close: () => closed++, data: { url } } });
  await tap(shown[0].data.url);
  await tap(`https://${OLD}/plan-view`);
  await tap("//evil.example/x");
  await tap(undefined);
  assert.deepEqual(opened, [`${SITE_ORIGIN}/submit-form?date=2026-12-31`, `${SITE_ORIGIN}/plan-view`, `${SITE_ORIGIN}/x`, `${SITE_ORIGIN}/`]);
  assert.equal(closed, 4);
  assert.equal(on.fetch, undefined, "every page and file comes from the server");
});
