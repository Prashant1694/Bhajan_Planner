// The app offers to install itself (the user, 2026-12-26: on the new address the card never came up on a first visit, and
// there was no option to find). The language had used the visit's one prompt, "What is new" the next visit's. Now the
// install card follows the language, before "What is new"; Home has a strip for it on a phone and the rail has it on a
// computer. The order is checked here with the real scripts and a small stand-in for the page; tests/e2e/firstVisit.js
// does the same in a browser.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
const DAY = 24 * 60 * 60 * 1000;

function store(kept) {
  const items = new Map(Object.entries(kept));
  return {
    getItem: (k) => (items.has(k) ? items.get(k) : null),
    setItem: (k, v) => void items.set(k, String(v)),
    removeItem: (k) => void items.delete(k)
  };
}

// A page with the four prompts and the scripts that open them, and a clock that runs when told to.
function visit({ touch = true, ua = "Android", installed = false, local = {}, session = store({}), at = "/" } = {}) {
  let now = 1_800_000_000_000;
  const timers = [];
  const listeners = () => {
    const all = {};
    return {
      addEventListener: (type, fn) => void (all[type] = all[type] || []).push(fn),
      removeEventListener: () => {},
      dispatchEvent: (e) => {
        (all[e.type] || []).slice().forEach((fn) => fn(e));
        return true;
      }
    };
  };
  const element = (id, tagName) => {
    const attributes = new Set();
    return {
      ...listeners(),
      id,
      tagName,
      open: false,
      hidden: true,
      style: {},
      dataset: {},
      classList: { contains: () => false, add() {}, remove() {} },
      getAttribute: () => null,
      hasAttribute: (name) => attributes.has(name),
      toggleAttribute: (name, on) => (on ? attributes.add(name) : attributes.delete(name))
    };
  };
  const SHEETS = { language: "langPromptOverlay", install: "pwaInstallOverlay", news: "whatsNewOverlay" };
  const byId = {};
  for (const id of Object.values(SHEETS)) byId[id] = element(id, "DIALOG");
  for (const id of ["pwaBtnInstall", "pwaBtnDismiss"]) byId[id] = element(id, "BUTTON");
  for (const id of ["pwaManualInstructions", "pwaIosInstructions"]) byId[id] = element(id, "P");
  const sheets = () => Object.values(SHEETS).map((id) => byId[id]);
  const actions = {};
  const documentElement = element("html", "HTML");
  const page = {
    ...listeners(),
    document: {
      ...listeners(),
      readyState: "loading",
      cookie: "",
      documentElement: Object.assign(documentElement, { lang: "en", setAttribute() {} }),
      getElementById: (id) => byId[id] || null,
      querySelector: (s) => (s.startsWith("dialog[open]") ? sheets().find((d) => d.open) || null : null),
      querySelectorAll: () => []
    },
    navigator: { userAgent: ua, platform: "Linux", maxTouchPoints: 5 },
    location: { pathname: at, hostname: "localhost" },
    isSecureContext: true,
    localStorage: store(local),
    sessionStorage: session,
    matchMedia: (q) => ({ matches: q === "(pointer: coarse)" ? touch : installed }),
    setTimeout: (fn, ms) => timers.push({ fn, at: now + (ms || 0) }),
    clearTimeout: (n) => n && (timers[n - 1].fn = null),
    setInterval() {},
    Date: { now: () => now },
    CustomEvent: class {
      constructor(type) {
        this.type = type;
      }
    },
    fetch: () => Promise.resolve({ ok: true }),
    BPUI: {
      on: (name, fn) => (actions[name] = fn),
      openSheet: (d) => (d.open = true),
      closeSheet: (d) => {
        if (!d.open) return;
        d.open = false;
        d.dispatchEvent({ type: "close" });
      }
    }
  };
  page.window = page;
  vm.createContext(page);
  for (const file of ["public/js/ui/prompts.js", "public/js/ui/language.js", "public/js/pwa.js"]) vm.runInContext(read(file), page, { filename: file });
  page.document.dispatchEvent({ type: "DOMContentLoaded" });
  page.dispatchEvent({ type: "load" });

  const run = (ms) => {
    const until = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.fn && t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = Math.max(now, due.at);
      const fn = due.fn;
      due.fn = null;
      fn();
    }
    now = until;
  };
  let asked = 0;
  return {
    page,
    run,
    open: () => Object.keys(SHEETS).filter((name) => byId[SHEETS[name]].open).join(),
    close: (name) => page.BPUI.closeSheet(byId[SHEETS[name]]),
    tap: (id) => byId[id].dispatchEvent({ type: "click", preventDefault() {} }),
    install: () => actions["install-app"](),
    ready: (prompt = () => asked++) => page.dispatchEvent({ type: "beforeinstallprompt", preventDefault() {}, prompt, userChoice: Promise.resolve({ outcome: "accepted" }) }),
    asked: () => asked,
    shows: () => ({ button: byId.pwaBtnInstall.style.display !== "none", steps: !byId.pwaManualInstructions.hidden, share: !byId.pwaIosInstructions.hidden })
  };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));
const CHOSEN = { bp_language_asked: "1" };

test("a phone's first visit: the language, then the install card in the same visit; its button asks the browser", async () => {
  const v = visit();
  v.ready();
  v.run(5000);
  assert.equal(v.open(), "language", "the language is asked first, alone");
  v.close("language");
  v.run(700);
  assert.equal(v.open(), "install", "the install card follows it at once");
  assert.deepEqual(v.shows(), { button: true, steps: false, share: false });
  v.tap("pwaBtnInstall");
  await settled();
  assert.equal(v.asked(), 1);
  assert.equal(v.open(), "");
  v.run(60000);
  assert.equal(v.open(), "", "nothing else asks in this visit");
});

test("another language opens the page again, and the card still follows in that visit", () => {
  const session = store({});
  const before = visit({ session });
  before.run(1000);
  assert.equal(before.open(), "language");
  const after = visit({ session, local: CHOSEN });
  after.ready();
  after.run(700);
  assert.equal(after.open(), "install");
});

test("before What is new, which comes on another visit; Not now keeps the card away for a week", () => {
  const first = visit({ local: CHOSEN });
  first.ready();
  first.run(5000);
  assert.equal(first.open(), "install");
  first.tap("pwaBtnDismiss");
  first.ready();
  first.run(60000);
  assert.equal(first.open(), "");
  const kept = first.page.localStorage.getItem("pwa-install-dismissed");
  assert.ok(kept, "Not now is remembered");

  const next = visit({ local: { ...CHOSEN, "pwa-install-dismissed": kept } });
  next.ready();
  next.run(5000);
  assert.equal(next.open(), "news");

  const later = visit({ local: { ...CHOSEN, "pwa-install-dismissed": String(Number(kept) - 8 * DAY) } });
  later.ready();
  later.run(5000);
  assert.equal(later.open(), "install", "after a week it asks again");
});

test("without the browser's event the card comes too: with the steps, then the button when the browser is ready", async () => {
  const v = visit({ local: CHOSEN });
  v.run(4000);
  assert.equal(v.open(), "install");
  assert.deepEqual(v.shows(), { button: false, steps: true, share: false });
  v.ready();
  assert.deepEqual(v.shows(), { button: true, steps: false, share: false });

  const refused = visit({ local: CHOSEN });
  refused.ready(() => {
    throw new Error("not now");
  });
  refused.run(4000);
  refused.tap("pwaBtnInstall");
  await settled();
  assert.equal(refused.open(), "install", "a browser that will not ask: the card stays and tells how");
  assert.deepEqual(refused.shows(), { button: false, steps: true, share: false });

  const iphone = visit({ local: CHOSEN, ua: "iPhone" });
  iphone.run(4000);
  assert.equal(iphone.open(), "install");
  assert.deepEqual(iphone.shows(), { button: false, steps: false, share: true }, "an iPhone: Share, and no button that does nothing");
});

test("a computer never gets the card by itself; the option asks the browser, or opens the card where it cannot", async () => {
  const v = visit({ touch: false, local: { ...CHOSEN, bp_whats_new_2026_12_new_look: "true" } });
  v.run(60000);
  assert.equal(v.open(), "");
  v.install();
  await settled();
  assert.equal(v.open(), "install");
  v.close("install");
  v.ready();
  v.install();
  await settled();
  assert.equal(v.asked(), 1);
  const news = visit({ touch: false, local: CHOSEN });
  news.run(5000);
  assert.equal(news.open(), "news", "and What is new does not wait for a card that will not come");
});

test("the app does not offer itself once it is on the device, until it is removed", () => {
  const app = visit({ installed: true, local: CHOSEN });
  app.run(60000);
  assert.equal(app.open(), "news", "the installed app: What is new, no install card");
  assert.equal(app.page.localStorage.getItem("bp_app_installed"), "1", "the browser on this phone knows it too");

  const v = visit({ local: { ...CHOSEN, bp_whats_new_2026_12_new_look: "true" } });
  v.page.dispatchEvent({ type: "appinstalled" });
  v.run(60000);
  assert.equal(v.open(), "");
  assert.equal(v.page.document.documentElement.hasAttribute("data-app-installed"), true);
  v.ready(); // the browser offers it again: it was removed
  v.run(1000);
  assert.equal(v.page.document.documentElement.hasAttribute("data-app-installed"), false);
  assert.equal(v.open(), "install");
});

test("a link to another page opens with nothing over it", () => {
  const v = visit({ at: "/plan-view" });
  v.ready();
  v.run(60000);
  assert.equal(v.open(), "");
});

test("the option is on Home (phones) and in the rail (computers), for the browser only", () => {
  const home = read("views/dashboard.ejs");
  const strip = home.indexOf('data-testid="home-install"');
  assert.ok(strip > 0 && strip < home.indexOf("sd-home__hero"), "first on Home");
  for (const file of ["views/dashboard.ejs", "views/app-shell.ejs"]) {
    const offers = read(file).match(/data-action="install-app"/g) || [];
    assert.equal(offers.length, 1, `${file}: one option`);
    assert.match(read(file), /data-install-offer/, `${file}: hidden where the app is installed`);
  }
  assert.match(read("public/css/sandhya/shell.css"), /html\[data-app-installed\] \[data-install-offer\] \{\s*display: none;/);
  assert.match(read("public/css/sandhya/shell.css"), /@media \(display-mode: standalone\) \{\s*html \[data-install-offer\] \{\s*display: none;/);
  assert.match(read("public/js/ui/theme-init.js"), /data-app-installed/, "known before the first paint");
  const words = ["en", "hi", "gu"].map((lang) => JSON.parse(read(`locales/${lang}.json`))["common.install.app"]);
  assert.equal(new Set(words).size, 3, "in the three languages");
});
