// The app as the LIVE site shows it, in a real browser (npm run e2e:production, and the end of npm run e2e).
//
// The smoke test runs the development look (the "DEV" name, the testers' Day / Night switch), and on 2026-12-25 a fault
// that shows only in the production look left every page of the live site blank. Here every page is opened in the
// production look, signed out, as a singer and as an admin, on a computer and on a phone, and must be SEEN: an answer
// from the server is not enough. The address the app had before (config/site.js) must show "We have moved". Then the
// first visit: on a phone the app offers to install itself, and the option to install it is there (firstVisit.js).
//
// It has its own port, folder and database beside the smoke test's, so the two can run at the same time.
"use strict";

const os = require("node:os");
const path = require("node:path");
process.env.PWA_APP_VARIANT = "production";
process.env.E2E_PORT = process.env.E2E_PRODUCTION_PORT || "5079";
process.env.E2E_RUN = process.env.E2E_PRODUCTION_RUN || path.join(os.tmpdir(), "bp-e2e-production");

const fs = require("node:fs");
const net = require("node:net");
const puppeteer = require("puppeteer-core");
const E = require("./env");
const server = require("./server");
const { SITE_ORIGIN, OLD_HOSTS } = require("../../config/site");
const { firstVisit } = require("./firstVisit");

const OLD = `http://${[...OLD_HOSTS][0]}:${E.PORT}`;
const SIZES = {
  computer: { width: 1280, height: 800 },
  phone: { width: 360, height: 740, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
};
const checks = [];
function record(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : " :: " + JSON.stringify(detail)}`);
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What a person would see: in the page.
function seen() {
  const root = document.documentElement;
  const hides = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const c = getComputedStyle(e);
      if (c.display === "none" || c.visibility === "hidden" || Number(c.opacity) < 0.5) return e.tagName + (e.id ? "#" + e.id : "");
    }
    return "";
  };
  // Anything seen in the middle of the screen counts (a prompt may still be fading in over the page).
  const middle = document.elementsFromPoint(innerWidth / 2, innerHeight / 2).filter((el) => el !== root && el !== document.body);
  const words = document.body.innerText.trim().length;
  const height = document.body.getBoundingClientRect().height;
  const inTheMiddle = middle.some((el) => !hides(el));
  return { ok: !hides(root) && !hides(document.body) && inTheMiddle && height > 200 && words > 40, hidden: hides(root) || hides(document.body) || (inTheMiddle ? "" : "nothing in the middle"), height, words, at: location.pathname, look: (document.querySelector('meta[name="bp-pwa-variant"]') || {}).content };
}

async function open(context, size, url) {
  const page = await context.newPage();
  // Pages are open side by side, and Chrome draws no animation in a tab behind another: a sheet would stay at its first,
  // unseen frame. So each counts as the tab in front.
  await (await page.createCDPSession()).send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.setViewport(SIZES[size]);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String((e && e.message) || e).slice(0, 200)));
  let status = 0;
  try {
    const res = await page.goto(url, { waitUntil: "load", timeout: 60000 });
    status = res ? res.status() : 0;
  } catch (err) {
    errors.push(err.message);
  }
  return { page, status, errors };
}

async function pagesAreSeen(context, who, size, urls) {
  const blank = [];
  let looks = 0;
  for (const url of urls) {
    const { page, status, errors } = await open(context, size, E.BASE + url);
    let s = {};
    // The page may still be opening (the veil fades, the launch screen goes on to Home).
    for (let i = 0; i < 20 && !(s.ok && i > 2); i++) {
      await wait(150);
      s = await page.evaluate(seen).catch(() => ({}));
    }
    if (s.look === "production") looks++;
    if (!s.ok || status >= 400 || errors.length) blank.push({ url, status, errors, ...s });
    await page.close();
  }
  record(`${who}, ${size}: every page is seen (${urls.length})`, urls.length && !blank.length, blank);
  record(`${who}, ${size}: it is the production look`, looks > urls.length / 2, { looks, of: urls.length });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });
}

async function signIn(context, who, data) {
  const page = await context.newPage();
  await E.skipLaunchScreen(page);
  let links = [];
  if (who === "singer") {
    await page.goto(E.BASE + "/singer/login", { waitUntil: "load" });
    const status = await page.evaluate(async (body) => (await fetch("/api/singer/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).status, { singer_id: data.singerIds["Bhavesh Patel"], pin: E.SINGER_PIN, confirm_pin: E.SINGER_PIN });
    if (status !== 200) throw new Error(`singer sign-in answered ${status}`);
  } else {
    await page.goto(E.BASE + "/admin-login", { waitUntil: "load" });
    await page.type('input[name="username"]', E.SUPER_ADMIN.username);
    await page.type('input[name="password"]', E.SUPER_ADMIN.password);
    await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 60000 }), page.keyboard.press("Enter")]);
    // Every page the admin menu leads to (not the studio while a real audio bridge runs on this computer).
    links = await page.evaluate(() => [...new Set([...document.querySelectorAll("a[href^='/admin'], a[href='/analytics'], a[href='/singers']")].map((a) => a.getAttribute("href").split("#")[0]))].filter((h) => !/logout|download|export|\.(pdf|csv|xlsx|ics)/i.test(h)));
    if (await portOpen(17940)) links = links.filter((h) => !h.startsWith("/admin/live-stream"));
  }
  await page.close();
  return links;
}

async function movedPage(browser) {
  const context = await browser.createBrowserContext();
  for (const size of Object.keys(SIZES)) {
    for (const [lang, title] of [["en", "We have moved"], ["hi", "हमारा पता बदल गया है"], ["gu", "અમારું સરનામું બદલાયું છે"]]) {
      const { page, status, errors } = await open(context, size, `${OLD}/plan-view?date=2026-12-31&lang=${lang}`);
      await wait(300);
      const s = await page.evaluate(seen);
      const got = await page.evaluate(() => ({ title: document.querySelector("h1").innerText, to: document.querySelector("[data-moved-open]").href, wide: document.documentElement.scrollWidth - innerWidth, lines: (() => { const r = document.createRange(); r.selectNodeContents(document.querySelector(".sd-moved__address")); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; })() }));
      record(`old address, ${size}, ${lang}: "We have moved" is seen and leads to the same page`, s.ok && status === 200 && !errors.length && got.title === title && got.to === `${SITE_ORIGIN}/plan-view?date=2026-12-31&lang=${lang}` && got.wide <= 0 && got.lines === 1, { status, errors, ...s, ...got });
      await page.close();
    }
  }

  // A phone with the old app: its worker gives way, what it kept goes, and the button ends it and goes on.
  const { page } = await open(context, "phone", OLD + "/");
  const before = await page.evaluate(async () => {
    await (await caches.open("bhajan-planner-v6.17")).put("/x", new Response("old"));
    const reg = await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    for (let i = 0; i < 50 && (!(reg.active && reg.active.state === "activated") || (await caches.keys()).length); i++) await new Promise((r) => setTimeout(r, 100));
    return { kept: await caches.keys(), state: reg.active && reg.active.state };
  });
  record("old address: the small worker takes over and empties what the old app kept", before.state === "activated" && !before.kept.length, before);
  const asked = [];
  page.on("request", (r) => r.isNavigationRequest() && asked.push(r.url()));
  const again = await open(context, "phone", OLD + "/");
  // (Its own click: a tap by the mouse waits for a tab that is not in front.)
  await page.evaluate(() => document.querySelector("[data-moved-open]").click()).catch((e) => asked.push(e.message));
  for (let i = 0; i < 30 && !asked.length; i++) await wait(100);
  const left = await again.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length);
  record("old address: the button ends the old app's worker (its reminders with it) and opens the new address", asked[0] === `${SITE_ORIGIN}/` && left === 0, { asked, left });
  await context.close();
}

(async () => {
  const chrome = E.findChrome();
  if (!chrome) throw new Error("Chrome or Edge was not found; set E2E_CHROME");
  await server.stop(await server.start());
  const data = await server.seed();
  const app = await server.start({ fresh: false });
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      protocolTimeout: 180000,
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        "--mute-audio",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        `--host-resolver-rules=MAP *.r2.cloudflarestorage.com 127.0.0.1:9, MAP pub-e2e.example 127.0.0.1:9, MAP ${new URL(SITE_ORIGIN).host} 127.0.0.1:9, MAP ${new URL(OLD).hostname} 127.0.0.1`,
        `--unsafely-treat-insecure-origin-as-secure=${OLD}`
      ]
    });
    const pages = {
      visitor: ["/", "/plan-view", "/master-bank", `/bhajan/${data.bhajanId}`, "/submit-form", "/bulletins", `/bulletins/${data.bulletinId}`, "/database", "/about", "/privacy", "/singer/login", "/admin-login", "/forgot-password", "/launch.html", "/offline.html"],
      singer: ["/", "/my-hub", "/submit-form", "/plan-view", "/notification-settings", "/my-reports", "/my-activity"]
    };
    const walk = async (who) => {
      const context = await browser.createBrowserContext();
      const links = who === "visitor" ? [] : await signIn(context, who, data);
      if (who === "admin") record("admin: the menu's pages were found", links.length >= 8, links);
      await Promise.all(Object.keys(SIZES).map((size) => pagesAreSeen(context, who, size, who === "admin" ? links : pages[who])));
      await context.close();
    };
    await Promise.all([walk("visitor"), walk("singer"), walk("admin"), movedPage(browser)]);
    await firstVisit(browser, record);
  } catch (err) {
    record("the run finished", false, String((err && err.stack) || err).slice(0, 600));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await server.stop(app);
  }
  const failed = checks.filter((c) => !c.ok).length;
  fs.writeFileSync(path.join(E.RUN, "production-report.json"), JSON.stringify(checks, null, 1));
  console.log(`\nProduction look: ${checks.length - failed} passed, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
