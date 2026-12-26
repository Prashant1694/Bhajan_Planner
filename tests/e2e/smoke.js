// End-to-end smoke test (npm run e2e). Starts an isolated copy of the app (see env.js) and drives
// Chrome through it:
//   crawl   every public, singer and admin page: page errors, console errors, failed requests,
//           HTTP errors and CSP violations;
//   stall   the public pages twice in one tab: no navigation may take longer than 4 s;
//   header  at 360 px, during a live stream, the pill and the header buttons all stay on screen;
//   tabs    a bottom-nav tap is one fragment request at most and one history entry (none on the
//           active tab);
//   cache   the page renders in its own fonts; a return visit sends no versioned CSS/JS to the server;
//   live    while a stream is live: the pill and the event stream, listener audio with a Gujarati title;
//   singer  PIN login, marks a bhajan through the real form and confirm dialog, the plan shows it,
//           ICS and PDF exports, the bhajan "Report" dialog ends with a ticket code;
//   links   on a phone, a bhajan link opened directly and the Songbook's details button both show
//           the bhajan; its sheet opens inside the app, and Back leads to the bhajan again;
//   admin   login, a locked session refuses submissions, a published bulletin is escaped, the report
//           reaches the admin list, Back after logout shows no admin page; the Diwali module: an entry,
//           a pair's sheet, an Excel import, making sequences, the sequence editor, deleting one; who is away,
//           by name, on the session console and the Singers page;
//   dock    on every singer tab nothing but the dock is fixed to the bottom; the now-playing bar plays,
//           pauses and opens the tanpura and the live stream from any tab;
//   offline a signed-in singer and an admin with no signal, opening the app through its launch screen: Home, the
//           Live Plan from the phone, the Songbook's search, the offline page for Mark and an admin page (S5);
//   design  the Sandhya style guide on a phone: it fits the screen, a sheet works by keyboard, the
//           pitch dial by arrow keys, the PIN pad by taps and keys, a swipe row by its More button and
//           by a swipe, and the testing-only theme switch (this is a development server).
// Findings listed in known-issues.js are reported as KNOWN and do not fail the run; anything else
// does (exit code 1). The full report is written to <E2E_RUN>/smoke-report.json.
// Needs Chrome or Edge (E2E_CHROME=<path> to choose one) and the puppeteer-core dev dependency.
// Not part of `npm test` or CI: run it before merging into develop.
const fs = require("fs");
const net = require("net");
const path = require("path");
const E = require("./env");
const server = require("./server");
const KNOWN = require("./known-issues");
const { routes } = require("./routes");
const { phraseKeys, textScan } = require("./textScan");

let puppeteer;
try {
  puppeteer = require("puppeteer-core");
} catch (_) {
  console.error("puppeteer-core is not installed: run `npm install` (it is a dev dependency).");
  process.exit(2);
}

const MOBILE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const NARROW = { width: 360, height: 740, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { width: 1440, height: 900, deviceScaleFactor: 1 };
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";
const BRIDGE_PORT = 17940;

const checks = [];
function record(check, name, ok, info) {
  const known = !ok && KNOWN.find((k) => k.check === check && k.match({ check, name, info }));
  const status = ok ? "PASS" : known ? "KNOWN" : "FAIL";
  checks.push({ check, name, status, known: known ? known.id : undefined, info });
  const detail = info === undefined ? "" : ` :: ${typeof info === "string" ? info : JSON.stringify(info)}`.slice(0, 400);
  console.log(`${status.padEnd(5)} ${check.padEnd(6)} ${name}${known ? ` [${known.id}]` : ""}${ok ? "" : detail}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The parts the redesign replaces are found by their data-testid (tests/e2e/testids.js), never by today's ids or
// classes. tid("deity-card", '[data-state="available"]') is a selector.
const tid = (id, more = "") => `[data-testid="${id}"]${more}`;

// The detail sheet has finished sliding in (redesign R1.3): nothing inside it moves under a tap any more.
function sheetSettled(page) {
  return page
    .waitForFunction(() => {
      const sheet = document.querySelector('[data-testid="detail-sheet"]');
      if (!sheet) return true;
      return sheet.getAnimations({ subtree: false }).every((a) => a.playState !== "running") &&
        ["none", "matrix(1, 0, 0, 1, 0, 0)"].includes(getComputedStyle(sheet).transform);
    }, { timeout: 4000 })
    .catch(() => {});
}

// Whether the element with this hook is on screen: an open <dialog> (the redesign's sheets), or today's panels and
// modals when they are displayed and not aria-hidden.
function shown(page, id) {
  return page.evaluate((testid) => {
    const el = document.querySelector(`[data-testid="${testid}"]`);
    if (!el) return false;
    if (el.tagName === "DIALOG") return el.open;
    if (el.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
  }, id);
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
    socket.setTimeout(1000, () => (socket.destroy(), resolve(false)));
  });
}

async function newPage(browser, viewport) {
  const page = await browser.newPage();
  await E.skipLaunchScreen(page);
  await page.setViewport(viewport);
  if (viewport.isMobile) await page.setUserAgent(MOBILE_UA);
  await page.evaluateOnNewDocument(() => {
    try {
      localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
      localStorage.setItem("pwa-install-dismissed", String(Date.now()));
      localStorage.setItem("bp_notif_prompt_shown", "dismissed");
      localStorage.setItem("bp_language_asked", "1");
    } catch (_) {}
    window.__e2eCsp = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__e2eCsp.push(`${e.violatedDirective} blocked ${String(e.blockedURI).slice(0, 100)} at ${(e.sourceFile || "").split("/").pop()}:${e.lineNumber}`);
    });
  });
  page.__dialogs = [];
  page.on("dialog", (d) => {
    page.__dialogs.push(d.message());
    d.accept().catch(() => {});
  });
  return page;
}

const api = (page, url, options) =>
  page.evaluate(
    async (u, o) => {
      const r = await fetch(u, o || {});
      const text = await r.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (_) {}
      return { status: r.status, json, text: json ? null : text.slice(0, 300) };
    },
    url,
    options || null
  );

const postJson = (page, url, body) =>
  api(page, url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// ---------------------------------------------------------------- crawl
async function crawl(page, group, routes) {
  for (const entry of routes) {
    const { route, expect = 200 } = typeof entry === "string" ? { route: entry } : entry;
    const seen = { pageErrors: [], console: [], failed: [], http: [] };
    const onConsole = (m) => {
      if (m.type() !== "error") return;
      const text = m.text();
      if (/^Failed to load resource/.test(text)) return; // reported with its URL under http
      // The studio looks for the audio bridge on this computer when it opens; none runs during the test.
      if (text.includes(`ws://127.0.0.1:${BRIDGE_PORT}/`)) return;
      seen.console.push(text.slice(0, 200));
    };
    const onPageError = (e) => seen.pageErrors.push(String((e && e.message) || e).slice(0, 200));
    const onFailed = (r) => {
      const err = r.failure() && r.failure().errorText;
      if (err === "net::ERR_ABORTED") return; // navigations and media cancelled by the next page
      seen.failed.push(`${r.url().replace(E.BASE, "")} ${err}`);
    };
    const onResponse = (r) => {
      if (r.status() < 400) return;
      if (r.request().isNavigationRequest() && r.status() === expect) return;
      seen.http.push(`${r.status()} ${r.url().replace(E.BASE, "")}`);
    };
    page.on("console", onConsole);
    page.on("pageerror", onPageError);
    page.on("requestfailed", onFailed);
    page.on("response", onResponse);
    let status = 0;
    try {
      const response = await page.goto(E.BASE + route, { waitUntil: "load", timeout: 60000 });
      status = response ? response.status() : 0;
      await page.waitForNetworkIdle({ idleTime: 500, timeout: 8000, concurrency: 1 }).catch(() => {});
    } catch (err) {
      seen.pageErrors.push(`navigation failed: ${err.message}`);
    }
    const csp = await page.evaluate(() => window.__e2eCsp || []).catch(() => []);
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
    page.off("requestfailed", onFailed);
    page.off("response", onResponse);

    const name = `${group} ${route}`;
    record("crawl", `${name} answers ${expect}`, status === expect, { status });
    for (const [kind, list] of [["page error", seen.pageErrors], ["console error", seen.console], ["failed request", seen.failed], ["HTTP error", seen.http], ["CSP violation", csp]]) {
      for (const item of new Set(list)) record("crawl", `${name}: ${kind}`, false, item);
    }
  }
}

// ---------------------------------------------------------------- stall
async function stallProbe(browser) {
  const page = await newPage(browser, DESKTOP);
  const routes = ["/", "/submit-form", "/plan-view", "/master-bank", "/bulletins", "/singer/login", "/notification-settings", "/my-reports", "/database", "/admin-login", "/forgot-password"];
  let worst = { ms: 0, route: "" };
  const slow = [];
  for (let round = 1; round <= 2; round++) {
    for (const route of routes) {
      const t0 = Date.now();
      await page.goto(E.BASE + route, { waitUntil: "load", timeout: 120000 }).catch(() => {});
      const ms = Date.now() - t0;
      if (ms > worst.ms) worst = { ms, route };
      if (ms > 4000) slow.push(`${route} ${ms} ms (round ${round})`);
      await sleep(300);
    }
  }
  record("stall", `22 navigations, none over 4 s (slowest ${worst.route} ${worst.ms} ms)`, slow.length === 0, slow);
  await page.close();
}

// ---------------------------------------------------------------- header
// What live-stream-player.js does when a stream is live (and playing), then measure.
async function headerFits(browser) {
  const page = await newPage(browser, NARROW);
  await page.goto(E.BASE + "/", { waitUntil: "load" });
  for (const playing of [false, true]) {
    const layout = await page.evaluate((isPlaying) => {
      const hook = (id) => document.querySelector(`[data-testid="${id}"]`);
      const pill = hook("live-pill");
      const label = hook("live-pill-label");
      const header = hook("app-header");
      if (pill) {
        pill.style.display = "inline-flex";
        pill.classList.toggle("is-playing", isPlaying);
      }
      if (label) label.innerHTML = isPlaying ? 'LIVE<span class="shell-live-pill-state"> · Playing</span>' : "LIVE";
      if (header) header.classList.add("is-live");
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), visible: r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden" };
      };
      const rect = (id) => box(hook(id));
      // The avatar: the singer's initial or the sign-in icon (redesign R1: the theme toggle and the report button left
      // the header; reporting is in My Hub and the rail).
      return { vw: innerWidth, docW: document.documentElement.scrollWidth, pill: rect("live-pill"), bell: rect("header-notifications"), avatar: box(document.getElementById("shellSingerPill")) };
    }, playing);
    const parts = [["LIVE badge", layout.pill], ["notification bell", layout.bell], ["avatar", layout.avatar]];
    const problems = [];
    for (const [label, r] of parts) {
      if (!r) problems.push(`${label} missing`);
      else if (!r.visible) problems.push(`${label} hidden`);
      else if (r.left < 0 || r.right > layout.vw) problems.push(`${label} outside the screen (${r.left}-${r.right} of ${layout.vw})`);
    }
    for (let i = 0; i < parts.length; i++) {
      for (let j = i + 1; j < parts.length; j++) {
        const a = parts[i][1], b = parts[j][1];
        if (a && b && a.visible && b.visible && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) problems.push(`${parts[i][0]} overlaps ${parts[j][0]}`);
      }
    }
    if (layout.docW > layout.vw) problems.push(`page is ${layout.docW} px wide on a ${layout.vw} px screen`);
    record("header", `at 360 px a live${playing ? ", playing" : ""} stream keeps the LIVE badge, the bell and the avatar on screen`, problems.length === 0, problems);
  }
  await page.close();
}

// ---------------------------------------------------------------- tabs
// Q4: a bottom-nav tap is at most one fragment request; tapping the active tab again adds nothing.
// P4.5: Home to a tab adds one history entry, tab to tab replaces it, and Home steps back to the first one
// (so Back goes Home, then out of the app).
async function tabTaps(browser) {
  const page = await newPage(browser, MOBILE);
  await page.goto(E.BASE + "/", { waitUntil: "load" });
  await page.waitForFunction(() => window.AppShell && window.AppShell.isActive, { timeout: 15000 }).catch(() => {});
  await sleep(1500);
  let shellRequests = 0;
  page.on("request", (r) => {
    if (r.headers()["x-app-shell"] === "1") shellRequests++;
  });
  const problems = [];
  const taps = [];
  async function tap(id, label, expectHistory) {
    const before = { requests: shellRequests, history: await page.evaluate(() => history.length) };
    const el = await page.$(tid(id));
    if (!el) {
      problems.push(`${label}: no ${tid(id)}`);
      return;
    }
    await el.tap();
    await sleep(1500);
    const requests = shellRequests - before.requests;
    const historyDelta = (await page.evaluate(() => history.length)) - before.history;
    const tab = await page.evaluate(() => (window.AppShell ? window.AppShell.getState().activeTab : null));
    taps.push(`${label}: ${requests} request(s), history +${historyDelta}, tab ${tab}`);
    if (requests > 1) problems.push(`${label}: ${requests} fragment requests`);
    if (historyDelta !== expectHistory) problems.push(`${label}: history +${historyDelta} (expected +${expectHistory})`);
  }
  await tap("nav-songbook", "Songbook", 1);
  await tap("nav-songbook", "Songbook again", 0);
  await tap("nav-plan", "Plan", 0);
  await tap("nav-home", "Home", 0);
  const depth = await page.evaluate(() => (history.state && typeof history.state.depth === "number" ? history.state.depth : null));
  if (depth !== 0) problems.push(`Home: history depth ${depth} (expected 0, the first entry)`);
  record("tabs", "bottom nav: one request at most per tap; Home to a tab adds one history entry, tab to tab none, Home steps back", problems.length === 0, problems.length ? problems : taps);
  await page.close();
}

// ---------------------------------------------------------------- fonts and cache
// Q2: the page renders in its own fonts. Q3: once the service worker has the files, a reload sends
// no versioned stylesheet or script to the server (counted at the server, worker requests included).
async function fontsAndWarmLoad(browser) {
  const page = await newPage(browser, DESKTOP);
  await page.goto(E.BASE + "/", { waitUntil: "load" });
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    const loaded = [...document.fonts].filter((f) => f.status === "loaded").map((f) => `${f.family.replace(/"/g, "")} ${f.style}`);
    return {
      loaded: [...new Set(loaded)],
      jakarta: document.fonts.check('600 16px "Plus Jakarta Sans"'),
      cormorant: document.fonts.check('700 20px "Cormorant Garamond"')
    };
  });
  // Home is on Sandhya (redesign R2.2): Plus Jakarta Sans and Cormorant Garamond, from this site.
  const familiesLoaded = fonts.loaded.some((f) => f.startsWith("Plus Jakarta Sans")) && fonts.loaded.some((f) => f.startsWith("Cormorant Garamond"));
  record("cache", "the home page renders in Plus Jakarta Sans and Cormorant Garamond from this site", familiesLoaded && fonts.jakarta && fonts.cormorant, fonts);

  // What reaches the server is logged by request-log-preload.js (the worker's own requests too).
  const logFile = path.join(E.RUN, "requests.log");
  const readLog = () => {
    try {
      return fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean);
    } catch (_) {
      return [];
    }
  };
  const versionedAssets = (lines) =>
    lines.map((line) => line.split(" ").slice(2).join(" ")).filter((url) => /\.(css|js)\?/.test(url) && /[?&]v=/.test(url));
  await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, { timeout: 30000 }).catch(() => {});
  await page.evaluate(() => navigator.serviceWorker && navigator.serviceWorker.ready);
  await page.reload({ waitUntil: "load" }); // fills the worker's cache with what the precache lacks
  await sleep(1500);
  // A return visit opens a new tab: a reload in the same tab is answered by the tab's in-memory
  // cache and never reaches the worker, so it cannot tell the old and new behaviour apart.
  const logged = readLog().length;
  const returnVisit = await newPage(browser, DESKTOP);
  await returnVisit.goto(E.BASE + "/", { waitUntil: "load" });
  await sleep(1500);
  const warm = versionedAssets(readLog().slice(logged));
  record("cache", "a return visit sends no versioned stylesheet or script to the server", logged > 0 && warm.length === 0, {
    requestLog: logged > 0,
    returnVisit: warm.slice(0, 10)
  });
  await returnVisit.close();
  await page.close();
}

// ---------------------------------------------------------------- singer
async function singerJourney(browser, data) {
  const page = await newPage(browser, MOBILE);
  const singerName = "Bhavesh Patel";
  const singerId = data.singerIds[singerName];
  await page.goto(E.BASE + "/singer/login", { waitUntil: "load" });
  const login = await postJson(page, "/api/singer/login", { singer_id: singerId, pin: E.SINGER_PIN, confirm_pin: E.SINGER_PIN });
  record("singer", "PIN login", login.status === 200, login);
  const wrong = await postJson(page, "/api/singer/login", { singer_id: data.singerIds["Chitra Iyer"], pin: "9999", confirm_pin: "9999" });
  record("singer", "a wrong PIN for another singer is refused", wrong.status >= 400, wrong);
  const claim = await postJson(page, "/api/singer/login", { singer_id: data.singerIds["Gita Nair"], pin: "4826", confirm_pin: "4826" });
  record("singer", "a name with no PIN cannot be claimed without a setup code",
    claim.status === 403 && Boolean(claim.json && claim.json.needsSetupCode), claim);

  await page.goto(E.BASE + "/submit-form", { waitUntil: "load" });
  const sessionDate = await page.$eval('input[name="session_date"]', (i) => i.value).catch(() => "");
  record("singer", "the form offers a session date", /^\d{4}-\d{2}-\d{2}$/.test(sessionDate), sessionDate);
  let marked = null;
  const card = await page.waitForSelector(tid("deity-card", '[data-state="available"]'), { timeout: 15000 }).catch(() => null);
  record("singer", "the form shows deity tiles", Boolean(card));
  if (card) {
    const deity = await card.evaluate((c) => c.dataset.deity);
    await card.tap();
    await sleep(400);
    // Mark in steps (R7.7): the deity, Next, then the bhajan.
    const next1 = await page.$(tid("mark-next-1"));
    await next1.evaluate((b) => b.scrollIntoView({ block: "center" }));
    await next1.tap();
    await page.waitForSelector(tid("bhajan-title"), { visible: true, timeout: 8000 }).catch(() => null);
    const word = await page.evaluate(async (d) => {
      const r = await fetch("/api/master-bhajans/" + encodeURIComponent(d));
      const j = await r.json().catch(() => null);
      const list = Array.isArray(j) ? j : (j && (j.bhajans || j.data)) || [];
      return list.length ? String(list[Math.min(3, list.length - 1)].title).split(/\s+/)[0] : "Sai";
    }, deity);
    await page.type(tid("bhajan-title"), word.slice(0, 4), { delay: 30 });
    const suggestion = await page.waitForSelector(tid("bhajan-suggestion"), { timeout: 8000 }).catch(() => null);
    record("singer", `typing in the title box suggests ${deity} bhajans`, Boolean(suggestion), { typed: word.slice(0, 4) });
    if (suggestion) {
      await suggestion.tap();
      await sleep(500);
      const title = await page.$eval(tid("bhajan-title"), (i) => i.value);
      // Next: the scale and tempo; then Next: the check, then Mark it.
      const next2 = await page.$(tid("mark-next-2"));
      await next2.evaluate((b) => b.scrollIntoView({ block: "center" }));
      await next2.tap();
      await page.waitForSelector(tid("scale"), { visible: true, timeout: 8000 }).catch(() => null);
      if (!(await page.$eval(tid("scale"), (i) => i.value))) await page.type(tid("scale"), "C#");
      const pre = await page.$(tid("mark-review"));
      await pre.evaluate((b) => b.scrollIntoView({ block: "center" }));
      await pre.tap();
      const confirm = await page.waitForSelector(tid("mark-confirm"), { visible: true, timeout: 8000 }).catch(() => null);
      const check = await page.evaluate(() => {
        const step = document.querySelector('[data-testid="mark-check"]');
        const title = document.querySelector('[data-role="pv-title"]');
        return { shown: Boolean(step && !step.hidden), title: title ? title.textContent : "" };
      });
      record("singer", "Next: check and mark shows the bhajan as the plan will, with Mark it", Boolean(confirm) && check.shown && check.title === title, { check, title });
      if (confirm) {
        await sleep(300);
        await confirm.tap();
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline && !marked) {
          await sleep(500);
          const plan = await api(page, "/plan/" + sessionDate).catch(() => null);
          const rows = plan && Array.isArray(plan.json) ? plan.json : [];
          marked = rows.find((r) => (r.singer || r.singer_name) === singerName && r.title === title) || null;
        }
        record("singer", "confirming adds the bhajan to the plan", Boolean(marked), { title, dialogs: page.__dialogs.slice(-2) });
        const done = await page.waitForSelector(tid("mark-done"), { visible: true, timeout: 10000 }).catch(() => null);
        record("singer", "then the page says it is marked, on the evening sky, with the Live Plan a tap away", Boolean(done));
      }
    }
  }
  await page.goto(E.BASE + "/plan-view", { waitUntil: "load" });
  const planText = await page.evaluate(() => document.body.innerText);
  record("singer", "the plan view lists the singer", planText.includes(singerName));

  // S7b: the singer marks a second bhajan, then withdraws it from My Hub (the dialog asks first); the first stays.
  const second = await page.evaluate(async (d) => {
    const html = await (await fetch("/submit-form?session_date=" + d)).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const csrf = (doc.querySelector('input[name="_csrf"]') || {}).value || "";
    const taken = new Set([...doc.querySelectorAll("li[data-title]")].map((li) => li.getAttribute("data-title")));
    for (const card of doc.querySelectorAll('[data-testid="deity-card"][data-state="available"]')) {
      const deity = card.dataset.deity;
      const list = await (await fetch("/api/master-bhajans/" + encodeURIComponent(deity))).json().catch(() => []);
      const pick = (Array.isArray(list) ? list : []).find((b) => !taken.has(String(b.title).trim().replace(/\s+/g, " ").toLowerCase()));
      if (!pick) continue;
      const body = new URLSearchParams({ _csrf: csrf, session_date: d, deity, title: pick.title, master_bhajan_id: String(pick.id), speed: "Medium", scale: "C#" });
      const r = await fetch("/submit-form", { method: "POST", body, redirect: "follow" });
      return { status: r.status, url: r.url, title: pick.title };
    }
    return null;
  }, sessionDate);
  const secondMarked = Boolean(second && /success=true/.test(second.url));
  record("singer", "S7b: a second bhajan is marked, to withdraw", secondMarked, second);
  if (secondMarked) {
    await page.goto(E.BASE + "/singer/hub", { waitUntil: "load" });
    const handle = await page
      .waitForFunction(
        (title, sel) => [...document.querySelectorAll(sel + ' [data-action="withdraw-entry"]')].find((b) => b.getAttribute("data-title") === title && b.offsetParent !== null) || null,
        { timeout: 15000 },
        second.title,
        tid("hub-entry-actions")
      )
      .catch(() => null);
    const button = handle ? handle.asElement() : null;
    let gone = false;
    let asked = false;
    if (button) {
      await button.evaluate((b) => b.scrollIntoView({ block: "center" }));
      await button.tap();
      const yes = await page.waitForSelector(".sd-dialog[open] .sd-btn--danger", { visible: true, timeout: 5000 }).catch(() => null);
      asked = Boolean(yes);
      if (yes) await yes.click();
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && !gone) {
        await sleep(500);
        const plan = await api(page, "/plan/" + sessionDate).catch(() => null);
        const rows = plan && Array.isArray(plan.json) ? plan.json : [];
        gone = !rows.some((r) => r.title === second.title);
      }
    }
    const after = await api(page, "/plan/" + sessionDate).catch(() => null);
    const firstStays = !marked || (Array.isArray(after && after.json) && after.json.some((r) => r.title === marked.title));
    record("singer", "S7b: My Hub's Withdraw asks first, then takes the bhajan off the plan; the other stays", Boolean(button) && asked && gone && firstStays, {
      button: Boolean(button),
      asked,
      gone,
      firstStays
    });
  }

  // S7c: larger text from My Hub: the letters grow at once and stay after a reload; then back to Normal.
  await page.goto(E.BASE + "/singer/hub", { waitUntil: "load" });
  const sizeRow = tid("text-size-row");
  const larger = await page.waitForSelector(`${sizeRow} input[value="larger"]`, { timeout: 15000 }).catch(() => null);
  let textSize = null;
  if (larger) {
    const bodySize = () => page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize));
    const before = await bodySize();
    await page.evaluate((sel) => document.querySelector(sel).click(), `${sizeRow} label[for$="-larger"]`);
    await sleep(300);
    const after = await bodySize();
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector(`${sizeRow} input[value="normal"]`, { timeout: 15000 }).catch(() => null);
    const kept = await page.evaluate(() => document.documentElement.getAttribute("data-text-size"));
    const checked = await page.evaluate((sel) => Boolean(document.querySelector(sel + ' input[value="larger"]:checked')), sizeRow);
    await page.evaluate((sel) => document.querySelector(sel).click(), `${sizeRow} label[for$="-normal"]`);
    await sleep(200);
    textSize = { before, after, kept, checked, back: await page.evaluate(() => document.documentElement.getAttribute("data-text-size")) };
  }
  record(
    "singer",
    "S7c: My Hub's Larger makes the letters bigger at once and keeps them after a reload",
    Boolean(textSize) && textSize.after > textSize.before && textSize.kept === "larger" && textSize.checked && textSize.back === "normal",
    textSize
  );

  const ics = await api(page, "/plan-view/session.ics?date=" + sessionDate);
  record("singer", "ICS export", ics.status === 200 && /BEGIN:VCALENDAR/.test(ics.text || ""), { status: ics.status });
  const pdf = await page.evaluate(async (d) => {
    const r = await fetch("/plan-view/pdf?date=" + d);
    const b = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, magic: String.fromCharCode(...b.slice(0, 5)), kb: Math.round(b.length / 1024) };
  }, sessionDate);
  record("singer", "PDF export", pdf.status === 200 && pdf.magic === "%PDF-", pdf);

  // P4.1: a shared bhajan link opened on a phone (WhatsApp, a notification, a refresh) shows the
  // bhajan in the detail sheet, and the page underneath is not a second copy of it.
  await page.goto(`${E.BASE}/bhajan/${data.bhajanId}`, { waitUntil: "load" });
  await sleep(1500);
  const deepLink = {
    sheetOpen: await shown(page, "detail-sheet"),
    ...(await page.evaluate(() => {
      const body = document.querySelector('[data-testid="detail-body"]');
      return {
        reportButtonInSheet: Boolean(body && body.querySelector('[data-testid="report-open"]')),
        copies: document.querySelectorAll('[data-testid="report-dialog"]').length
      };
    }))
  };
  record("links", "a bhajan link opened directly on a phone shows the bhajan", deepLink.sheetOpen && deepLink.reportButtonInSheet && deepLink.copies === 1, deepLink);

  // Redesign R2.5: the Songbook. A search narrows the list, the A-Z index jumps to a letter, and a row's "more"
  // button shows its actions: Mark (the Mark page, filled in) and Save.
  await page.goto(E.BASE + "/master-bank", { waitUntil: "load" });
  await page.waitForSelector(tid("bhajan-details-link"), { timeout: 15000 }).catch(() => null);
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 8000, concurrency: 1 }).catch(() => {});
  const bankCount = () => page.$eval(tid("bank-count"), (el) => el.textContent.replace(/\s+/g, " ").trim()).catch(() => "");
  const bankSearch = { before: await bankCount() };
  const searchBox = await page.$(tid("bank-search"));
  if (searchBox) {
    await searchBox.tap();
    await searchBox.type("sai");
    await page
      .waitForFunction((b) => {
        const el = document.querySelector('[data-testid="bank-count"]');
        return el && el.textContent.replace(/\s+/g, " ").trim() !== b;
      }, { timeout: 8000 }, bankSearch.before)
      .catch(() => {});
    bankSearch.after = await bankCount();
    bankSearch.first = await page.$eval(tid("bhajan-details-link"), (a) => a.textContent.replace(/\s+/g, " ").trim()).catch(() => "");
    const clear = await page.$(tid("bank-clear"));
    if (clear) await clear.tap();
    await sleep(300);
    bankSearch.cleared = await bankCount();
  }
  record(
    "songbook",
    "a search narrows the Songbook and clearing it shows every bhajan again",
    /found/.test(bankSearch.after || "") && /sai/i.test(bankSearch.first || "") && bankSearch.cleared === bankSearch.before,
    bankSearch
  );

  // The index shows once the list is under the search (on a phone all of it fits only then).
  await page.evaluate(() => document.querySelector('[data-testid="bhajan-details-link"]').closest("li").scrollIntoView({ block: "start", behavior: "instant" }));
  await sleep(400);
  const letters = await page.$$eval(`${tid("bank-az")} button`, (bs) => bs.map((b) => b.getAttribute("data-letter"))).catch(() => []);
  const target = letters[Math.floor(letters.length * 0.75)] || "";
  let jumped = { target };
  if (target) {
    const indexShown = await page.$eval(tid("bank-az"), (az) => getComputedStyle(az).visibility === "visible");
    await page.tap(`${tid("bank-az")} button[data-letter="${target}"]`);
    await sleep(600);
    jumped = await page.evaluate((t) => {
      // The first row under the search.
      const bar = document.querySelector('[data-testid="bank-search"]').getBoundingClientRect().bottom + 8;
      const rows = [...document.querySelectorAll('[data-testid="bhajan-details-link"]')].map((a) => a.closest("li"));
      const first = rows.find((r) => r.getBoundingClientRect().top >= bar - 8);
      return { target: t, letter: first ? first.getAttribute("data-letter") : "", gap: first ? Math.round(first.getBoundingClientRect().top - bar) : null, url: location.pathname };
    }, target);
    jumped.indexShown = indexShown;
  }
  record("songbook", "the A-Z index jumps to the letter's bhajans", jumped.indexShown && jumped.letter === jumped.target && jumped.gap !== null && jumped.gap < 40, jumped);

  const moreBtn = await page.$(tid("bank-more"));
  let actions = {};
  if (moreBtn) {
    await moreBtn.evaluate((b) => b.scrollIntoView({ block: "center" }));
    await moreBtn.tap();
    await sleep(400);
    actions = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="bank-more"]').closest("li");
      const mark = row.querySelector('[data-testid="bank-mark"]');
      const save = row.querySelector('[data-testid="bank-save"]');
      const shown = (el) => Boolean(el && el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== "hidden");
      return { mark: shown(mark), save: shown(save), href: mark ? mark.getAttribute("href") : "" };
    });
    await page.keyboard.press("Escape");
  }
  record("songbook", "a row's more button shows Mark (filled in) and Save", actions.mark && actions.save && /prefill_title=.+&.*master_id=\d+/.test(actions.href || ""), actions);

  // P4.1: a bhajan in the Songbook opens inside the app (no reload, and no other sheet over it) ...
  await page.goto(E.BASE + "/master-bank", { waitUntil: "load" });
  await page.evaluate(() => {
    window.__sameDocument = true;
  });
  const details = await page.waitForSelector(tid("bhajan-details-link"), { timeout: 15000 }).catch(() => null);
  if (details) {
    await details.evaluate((a) => a.scrollIntoView({ block: "center" }));
    await details.tap();
  }
  const reportBtn = await page.waitForSelector(`${tid("detail-body")} ${tid("report-open")}`, { visible: true, timeout: 10000 }).catch(() => null);
  const inApp = {
    sameDocument: await page.evaluate(() => window.__sameDocument === true),
    otherSheet: await page.evaluate(() => Boolean(document.querySelector("dialog[open]")))
  };
  record("links", "a bhajan in the Songbook opens inside the app on a phone", Boolean(details) && Boolean(reportBtn) && inApp.sameDocument && !inApp.otherSheet, inApp);

  // ... and its "Report" dialog ends with a ticket code (MOD-1: the dialog reads data.ticket). The sheet slides up
  // (R1.3): a tap is made once it is in place, as a person's would be.
  let ticket = "";
  await sheetSettled(page);
  if (reportBtn) {
    await reportBtn.evaluate((b) => b.scrollIntoView({ block: "center" }));
    await reportBtn.tap();
    const textarea = await page.waitForSelector(`${tid("report-dialog")} ${tid("report-description")}`, { visible: true, timeout: 5000 }).catch(() => null);
    if (textarea) {
      await textarea.tap();
      await textarea.type("Smoke test: a word in line 2 looks wrong.");
      const submit = await page.$(tid("report-submit"));
      await submit.evaluate((b) => b.scrollIntoView({ block: "center" }));
      await submit.tap();
      await page
        .waitForFunction(() => {
          const el = document.querySelector('[data-testid="report-ticket"]');
          const code = el ? el.textContent.trim() : "";
          return /^REP-/.test(code) && code !== "REP-XXXX";
        }, { timeout: 10000 })
        .catch(() => {});
      ticket = await page.$eval(tid("report-ticket"), (el) => el.textContent.trim()).catch(() => "");
    }
  }
  record("singer", "the bhajan Report dialog ends with a ticket code", /^REP-/.test(ticket) && ticket !== "REP-XXXX", { ticket, dialogs: page.__dialogs.slice(-2) });

  // Redesign R2.7: My Hub. A Thursday marked away is saved (and unmarked again); About opens in the detail sheet.
  await page.goto(E.BASE + "/my-hub", { waitUntil: "load" });
  const awayBtn = await page.waitForSelector(`${tid("hub-away")} [data-action="hub-away"]`, { timeout: 10000 }).catch(() => null);
  const hub = {};
  if (awayBtn) {
    hub.before = await awayBtn.evaluate((b) => b.getAttribute("aria-pressed"));
    await awayBtn.tap();
    await page.waitForFunction((b) => document.querySelector('[data-testid="hub-away"] [data-action="hub-away"]').getAttribute("aria-pressed") !== b, { timeout: 8000 }, hub.before).catch(() => {});
    hub.after = await awayBtn.evaluate((b) => b.getAttribute("aria-pressed"));
    await awayBtn.tap();
    await page.waitForFunction((b) => document.querySelector('[data-testid="hub-away"] [data-action="hub-away"]').getAttribute("aria-pressed") === b, { timeout: 8000 }, hub.before).catch(() => {});
    hub.restored = await awayBtn.evaluate((b) => b.getAttribute("aria-pressed"));
  }
  const about = await page.$(tid("hub-about"));
  if (about) {
    await about.evaluate((a) => a.scrollIntoView({ block: "center" }));
    await about.tap();
    hub.about = Boolean(await page.waitForSelector(`${tid("detail-body")} ${tid("about-sounds")}`, { visible: true, timeout: 10000 }).catch(() => null));
  }
  record("singer", "My Hub saves a Thursday away and opens About in the sheet", hub.before !== hub.after && hub.restored === hub.before && hub.about, hub);
  return { page, sessionDate };
}

// Two reports from an iPhone (2026-12-26). A sheet opened over the app, with no way back: it opens in the app's own
// window, every page drawn, and Back (its button, and the phone's) leads to the bhajan. And after a sign-in from a
// bhajan's page My Hub asked for the PIN at every tap: once is enough. (Its own context: a phone nobody signed in on.)
async function phoneReports(browser, data) {
  const context = await browser.createBrowserContext();
  const page = await newPage(context, MOBILE);
  await page.goto(E.BASE + "/master-bank", { waitUntil: "load" });
  const id = await page.evaluate(async () => {
    const list = await (await fetch("/api/master-bhajans/catalog.json")).json();
    return (Array.isArray(list) ? list : Object.values(list).find(Array.isArray)).find((b) => b.sheet_filename).id;
  });
  const inApp = (to) => page.evaluate((u) => window.AppShell.navigate(u), to);
  const drawn = () =>
    page
      .waitForFunction(() => {
        const pages = [...document.querySelectorAll('[data-testid="sheet-reader"][open] .sd-reader__page')];
        return pages.length > 0 && pages.every((p) => p.querySelector("canvas"));
      }, { timeout: 20000 })
      .then(() => true, () => false);
  const at = () =>
    page.evaluate(() => ({ url: location.pathname, sheet: Boolean(document.querySelector('[data-testid="sheet-reader"]')), pages: document.querySelectorAll(".sd-reader__page canvas").length }));

  await inApp("/bhajan/" + id);
  const link = await page.waitForSelector(`${tid("detail-body")} a[href^="/sheets/"]`, { visible: true, timeout: 10000 }).catch(() => null);
  const sheet = {};
  if (link) {
    await sheetSettled(page);
    // The PDF reader comes while the bhajan is read (bhajan-page.js), so that a first sheet need not wait for it.
    const ahead = () => ["pdf.min.mjs", "pdf.worker.min.mjs"].every((file) => performance.getEntriesByType("resource").some((e) => e.name.includes(file)));
    const came = await page.waitForFunction(ahead, { timeout: 10000 }).then(() => true, () => false);
    record("links", "the PDF reader is on the phone before a first sheet is tapped", came);
    await link.evaluate((a) => a.scrollIntoView({ block: "center" }));
    await link.tap();
    sheet.drawn = await drawn();
    sheet.open = await at();
  }
  if (sheet.drawn) {
    await page.tap(tid("sheet-back"));
    await sleep(400);
    sheet.button = { ...(await at()), bhajan: await shown(page, "detail-sheet") };
    await link.tap();
    await drawn();
    await page.evaluate(() => history.back());
    await sleep(600);
    sheet.phone = { ...(await at()), bhajan: await shown(page, "detail-sheet") };
  }
  const backAtBhajan = (s) => Boolean(s) && !s.sheet && s.bhajan && s.url === "/bhajan/" + id;
  record("links", "a bhajan's sheet opens inside the app; Back leads to the bhajan", Boolean(sheet.drawn) && sheet.open.url === "/bhajan/" + id && backAtBhajan(sheet.button) && backAtBhajan(sheet.phone), sheet);
  // (A sheet that opened in a tab of its own would stand in front of the next check.)
  for (const p of await context.pages()) if (p !== page) await p.close();
  await page.bringToFront();

  await inApp("/singer/login?redirect=" + encodeURIComponent("/bhajan/" + id));
  const names = await page.waitForSelector(tid("signin-name"), { visible: true, timeout: 10000 }).catch(() => null);
  if (names) {
    await names.select(String(data.singerIds["Bhavesh Patel"]));
    await sleep(300);
    for (const d of E.SINGER_PIN) await page.tap(`${tid("signin-pad")} [data-digit="${d}"]`);
    await page.waitForFunction((u) => location.pathname === u, { timeout: 10000 }, "/bhajan/" + id).catch(() => {});
  }
  await sleep(800);
  const pin = { after: await at() };
  await page.evaluate(() => window.AppShell.closeDetail());
  await sleep(600);
  const pinShown = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="signin-pad"]')].some((e) => e.getBoundingClientRect().width > 0 && e.closest(".active-pane")));
  pin.under = await pinShown();
  await page.tap(tid("nav-hub"));
  await page.waitForSelector(tid("hub-away"), { visible: true, timeout: 10000 }).catch(() => null);
  pin.hub = { ...(await at()), pin: await pinShown(), hub: Boolean(await page.$(tid("hub-away"))) };
  record("singer", "signed in from a bhajan's page, My Hub opens without a second PIN", Boolean(names) && pin.after.url === "/bhajan/" + id && !pin.under && !pin.hub.pin && pin.hub.hub, pin);
  await context.close();
}

// ---------------------------------------------------------------- admin
async function adminLogin(page) {
  await page.goto(E.BASE + "/admin-login", { waitUntil: "load" });
  await page.type('input[name="username"]', E.SUPER_ADMIN.username);
  await page.type('input[name="password"]', E.SUPER_ADMIN.password);
  await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 60000 }), page.keyboard.press("Enter")]);
  return /\/admin/.test(page.url());
}

// Q1 and Q6 while a stream is live: a visitor's page opens the event stream and shows the LIVE
// pill, listener audio answers 200 although the title is in Gujarati, and when the stream ends the
// pill goes away.
async function liveStream(browser, adminPage) {
  const start = await postJson(adminPage, "/api/admin/live-stream/start", {
    title: "ભજન સંધ્યા – Smoke Test",
    bitrate_kbps: 128,
    access_mode: "public",
    notify_devotees: false
  });
  if (!start.json || !start.json.success) {
    record("live", "the admin can start a stream", false, start);
    return;
  }
  const page = await newPage(browser, MOBILE);
  let eventStreams = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/live-stream/events")) eventStreams++;
  });
  await page.goto(E.BASE + "/", { waitUntil: "load" });
  const pillShown = await page
    .waitForFunction(() => {
      const pill = document.querySelector('[data-testid="live-pill"]');
      return pill && getComputedStyle(pill).display !== "none";
    }, { timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  await sleep(500);
  record("live", "while a stream is live the page shows the LIVE pill and opens the event stream", pillShown && eventStreams >= 1, { pillShown, eventStreams });
  const audio = await page.evaluate(async () => {
    const ctrl = new AbortController();
    const r = await fetch("/api/live-stream/audio", { signal: ctrl.signal });
    const result = { status: r.status, icyName: r.headers.get("icy-name") };
    ctrl.abort();
    return result;
  });
  record("live", "listener audio answers 200 with a Gujarati title", audio.status === 200, audio);

  // R1.1: the now-playing bar shows the stream, plays it, keeps it playing on another tab and stops it.
  const npLive = await page.evaluate(() => window.BPNowPlaying && window.BPNowPlaying.getState()).catch(() => null);
  await page.click(tid("now-playing-toggle")).catch(() => {});
  await sleep(800);
  const livePlaying = await page.evaluate(() => window.LiveStreamPlayer.getState().isPlaying).catch(() => false);
  await page.click(tid("nav-songbook")).catch(() => {});
  await sleep(1500);
  const onSongbook = await page
    .evaluate(() => ({ shown: window.BPNowPlaying.getState().shown, playing: window.LiveStreamPlayer.getState().isPlaying }))
    .catch(() => null);
  await page.click(tid("now-playing-toggle")).catch(() => {});
  await sleep(500);
  const liveStopped = await page.evaluate(() => !window.LiveStreamPlayer.getState().isPlaying).catch(() => false);
  record(
    "dock",
    "the now-playing bar shows the live stream, plays it, keeps it on another tab and stops it",
    Boolean(npLive && npLive.shown === "live" && livePlaying && onSongbook && onSongbook.shown === "live" && onSongbook.playing && liveStopped),
    { npLive, livePlaying, onSongbook, liveStopped }
  );

  // R2.4: the Live Plan of the session being streamed shows what the coordinators set as Now Singing.
  const nsSet = await postJson(adminPage, "/api/admin/live-stream/now-singing", { title: "Smoke Test Now Singing", singer_name: "Aarti Sharma" });
  const streamDate = await page.evaluate(() => window.LiveStreamPlayer.getState().sessionDate).catch(() => null);
  let planLive = null;
  if (streamDate) {
    await page.goto(E.BASE + "/plan-view?session_date=" + streamDate, { waitUntil: "load" });
    planLive = await page
      .waitForFunction(() => {
        const card = document.querySelector('[data-testid="plan-live"]');
        return card && !card.hidden && card.textContent.includes("Smoke Test Now Singing") ? card.textContent.replace(/\s+/g, " ").trim() : false;
      }, { timeout: 10000 })
      .then((h) => h.jsonValue())
      .catch(() => null);
  }
  record("live", "the Live Plan shows what the coordinators set as Now Singing", Boolean(planLive && /Aarti Sharma/.test(planLive)), { nsSet: nsSet.status, streamDate, planLive });

  await postJson(adminPage, "/api/admin/live-stream/stop", {});
  const pillGone = await page
    .waitForFunction(() => {
      const pill = document.querySelector('[data-testid="live-pill"]');
      return !pill || getComputedStyle(pill).display === "none";
    }, { timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  record("live", "when the stream ends the LIVE pill goes away", pillGone);
  await page.close();
}

// 2026-12-07: who is away, by name. The seed has a singer away on the coming Thursday (My Hub's "Away on a Thursday?"):
// the session console names them under "Away that day", and the Singers page tags them "Away <day>".
async function awayByName(adminPage, data) {
  await adminPage.goto(E.BASE + "/admin/date/" + data.dates.next, { waitUntil: "load", timeout: 60000 });
  const card = await adminPage.$eval(tid("console-away"), (n) => n.innerText).catch(() => "");
  record("admin", "the session console names the singers away that day", card.includes(data.awaySinger), card.slice(0, 200));
  await adminPage.goto(E.BASE + "/admin/singers", { waitUntil: "load", timeout: 60000 });
  const tag = await adminPage.evaluate((name, sel) => {
    const row = [...document.querySelectorAll(".sd-singers__row")].find((r) => r.getAttribute("data-name") === name.toLowerCase());
    const found = row && row.querySelector(sel);
    return found ? found.textContent.trim() : "";
  }, data.awaySinger, tid("singer-away"));
  record("admin", "the Singers page tags a singer away on a coming Thursday", /^Away \d{1,2} [A-Z][a-z]{2}/.test(tag), tag);
}

// Redesign R4.2: the session console, in the page: a bhajan moves down and the order is saved (then put back), marking
// is locked and opened again, and the recording's sheet fills each bhajan's start from the lineup (and Aarthi).
async function sessionConsole(adminPage, date) {
  await adminPage.goto(E.BASE + "/admin/date/" + date, { waitUntil: "load" });
  const ids = () => adminPage.$$eval(".sd-console__row", (rows) => rows.map((r) => r.getAttribute("data-id")));
  const saveAndReload = () =>
    Promise.all([adminPage.waitForNavigation({ waitUntil: "load", timeout: 30000 }), adminPage.click('[data-action="console-save"]')]);
  const before = await ids();
  const moved = { before: before.slice(0, 2) };
  if (before.length >= 2) {
    await adminPage.click('.sd-console__row [data-action="console-down"]');
    moved.bar = await adminPage.$eval("#sequencerSaveBar", (b) => !b.hidden);
    await saveAndReload();
    moved.after = (await ids()).slice(0, 2);
    await adminPage.click('.sd-console__row [data-action="console-down"]');
    await saveAndReload();
    moved.restored = (await ids()).slice(0, 2);
  }
  record(
    "admin",
    "the session console moves a bhajan down and saves the order",
    Boolean(moved.bar && moved.after && moved.after[0] === before[1] && moved.after[1] === before[0] && moved.restored[0] === before[0]),
    moved
  );

  const badge = () => adminPage.$eval("#sessionLockBadge", (b) => b.textContent.trim());
  // Locking an upcoming session asks first, since it tells every singer (release plan S3.1); opening does not.
  const lockAndReload = async () => {
    const loaded = adminPage.waitForNavigation({ waitUntil: "load", timeout: 30000 });
    await adminPage.click('[data-action="console-lock"]');
    const ok = await adminPage.waitForSelector(".sd-dialog[open] .sd-btn--primary", { visible: true, timeout: 2000 }).catch(() => null);
    if (ok) await ok.click().catch(() => {});
    lock.asked = (lock.asked || 0) + (ok ? 1 : 0);
    await loaded;
  };
  const lock = { first: await badge() };
  await lockAndReload();
  lock.second = await badge();
  await lockAndReload();
  lock.third = await badge();
  record(
    "admin",
    "the session console locks marking (after asking) and opens it again",
    lock.first !== lock.second && lock.third === lock.first && /Marking (open|locked)/.test(lock.second) && lock.asked === 1,
    lock
  );

  await adminPage.click('[data-action="console-audio"]');
  await sleep(700);
  await adminPage.click('[data-action="ts-autofill"]');
  await sleep(300);
  const sheet = await adminPage.evaluate(() => ({
    open: document.getElementById("sessionAudioModal").open,
    rows: document.querySelectorAll("#timestampsTableBody tr").length,
    last: (document.querySelector("#timestampsTableBody tr:last-child .ts-bhajan-title") || {}).value || ""
  }));
  record(
    "admin",
    "the session console's recording sheet fills the starts from the lineup, Aarthi last",
    sheet.open && sheet.rows === before.length + 1 && sheet.last === "Aarthi",
    sheet
  );
  await adminPage.keyboard.press("Escape");
}

// The Diwali module (redesign R4.6), through its pages: an entry with a bhajan picked from the Songbook's suggestions
// and one written out, the pair's sheet, making sequences and deleting one after the confirmation.
async function diwaliJourney(page) {
  const card = (n) => `#bhajanRepeaterContainer .bhajan-item-card:nth-child(${n})`;
  await page.goto(E.BASE + "/admin/diwali/entry", { waitUntil: "load" });
  await page.type("#entryLeadName", "Smoke Lead");
  await page.type("#entryPartnerName", "Smoke Partner");
  await page.type(`${card(1)} .bhajan-autocomplete-input`, "Govinda");
  const suggestion = `${card(1)} .sd-diwali__suggest-item`;
  await page.waitForSelector(suggestion, { visible: true, timeout: 8000 }).catch(() => {});
  let chosen = "";
  const picked = await page.$(suggestion);
  if (picked) {
    chosen = await picked.evaluate((b) => b.querySelector("strong").textContent);
    await picked.click();
  }
  const filled = await page.$eval(card(1), (c) => ({
    title: c.querySelector(".bhajan-autocomplete-input").value,
    master: c.querySelector(".bhajan-master-id").value,
    scale: c.querySelector(".bhajan-scale-input").value
  }));
  await page.click("#btnAddAnotherBhajan");
  await page.type(`${card(2)} .bhajan-autocomplete-input`, "Smoke Written Bhajan");
  await page.keyboard.press("Escape");
  await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 30000 }), page.click('#diwaliEntryForm button[type="submit"]')]);
  const rows = await page.$$eval("#tab-gents tbody tr", (trs) => trs.map((r) => r.textContent.replace(/\s+/g, " ")));
  record(
    "admin",
    "Diwali: an entry with a Songbook bhajan and a written one shows on the dashboard",
    Boolean(chosen && filled.title === chosen && filled.master && rows.filter((r) => r.includes("Smoke Lead")).length === 2 && rows.some((r) => r.includes("Smoke Written Bhajan"))),
    { chosen, filled, rows: rows.length }
  );

  const edit = await page.evaluateHandle(() =>
    Array.from(document.querySelectorAll('#tab-gents [data-diwali-action="edit-pair"]')).find((b) => b.closest("tr").textContent.includes("Smoke Lead"))
  );
  let cards = 0;
  let pairRow = "";
  if (edit && edit.asElement()) {
    await edit.asElement().click();
    await page
      .waitForFunction(() => document.getElementById("modalEditParticipant").open && document.querySelectorAll("#editBhajansContainer .modal-bhajan-item").length > 0, { timeout: 8000 })
      .catch(() => {});
    cards = await page.$$eval("#editBhajansContainer .modal-bhajan-item", (c) => c.length);
    await page.$eval("#editRemarks", (el) => {
      el.value = "";
    });
    await page.type("#editRemarks", "Smoke remark");
    await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 30000 }), page.click("#diwaliSavePair")]);
    await page.click("#tabBtn-pairs");
    pairRow = await page.evaluate(() => (Array.from(document.querySelectorAll("#tab-pairs tbody tr")).find((r) => r.textContent.includes("Smoke Lead")) || {}).textContent || "");
  }
  record("admin", "Diwali: the pair's sheet opens with its bhajans and saves a change", cards === 2 && pairRow.includes("Smoke remark"), {
    cards,
    pairRow: pairRow.replace(/\s+/g, " ").slice(0, 160)
  });

  // An Excel file with one pair whole and one without a partner, written in before importing.
  const ExcelJS = require(path.join(E.REPO, "node_modules", "exceljs"));
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Gents");
  sheet.addRow(["Sr", "Lead Singer", "Partner", "Bhajan", "Scale", "Deity"]);
  sheet.addRow([1, "Import Lead One", "Import Partner One", "Import Bhajan Alpha", "5", "Ganesha"]);
  sheet.addRow([2, "Import Lead Two", "", "Import Bhajan Beta", "4", "Sai"]);
  const file = path.join(E.RUN, "smoke-diwali-import.xlsx");
  await book.xlsx.writeFile(file);
  await page.goto(E.BASE + "/admin/diwali/import", { waitUntil: "load" });
  const chooser = await page.$("#excelFileInput");
  await chooser.uploadFile(file);
  await page.waitForSelector("#btnAnalyze:not([hidden])", { timeout: 5000 }).catch(() => {});
  await page.click("#btnAnalyze");
  await page.waitForSelector("#previewSection:not([hidden])", { timeout: 15000 }).catch(() => {});
  const read = await page.evaluate(() => ({
    rows: document.querySelectorAll("#previewTableBody tr").length,
    alert: !document.getElementById("missingPartnersAlert").hidden,
    states: Array.from(document.querySelectorAll('#previewTableBody [data-slot="state"]')).map((c) => c.textContent.trim())
  }));
  const missing = await page.$('#previewTableBody .preview-partner-input[aria-invalid="true"]');
  if (missing) await missing.type("Import Partner Two");
  const fixed = await page.$$eval('#previewTableBody [data-slot="state"]', (cells) => cells.map((c) => c.textContent.trim()));
  await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 30000 }), page.click("#btnConfirmImport")]);
  const imported = await page.$$eval("#tab-gents tbody tr", (trs) => trs.map((r) => r.textContent.replace(/\s+/g, " ")));
  record(
    "admin",
    "Diwali: an Excel file is read, a missing partner written in, and it is imported",
    read.rows === 2 && read.alert && read.states.includes("Partner needed") && fixed.every((t) => t === "Ready") &&
      imported.some((r) => r.includes("Import Lead Two") && r.includes("Import Partner Two")),
    { read, fixed, imported: imported.length }
  );

  await page.click('[data-diwali-action="open"][data-target="modalMakeSequence"]');
  await sleep(500);
  await page.$eval("#numSequencesInput", (el) => {
    el.value = "2";
  });
  await page.click("#btnConfirmGenerate");
  await page.waitForFunction(() => document.getElementById("modalFairnessSummary").open, { timeout: 15000 }).catch(() => {});
  const summary = await page.evaluate(() => ({
    open: document.getElementById("modalFairnessSummary").open,
    rows: document.querySelectorAll("#fairnessSummaryContent tbody tr").length,
    total: (document.querySelector('#fairnessSummaryContent [data-slot="totalBhajans"]') || {}).textContent
  }));
  await Promise.all([
    page.waitForNavigation({ waitUntil: "load", timeout: 30000 }),
    page.click('#modalFairnessSummary .sd-console__sheet-actions [data-diwali-action="summary-done"]')
  ]);
  const made = await page.$$eval("#tab-sequences .sd-diwali__seq", (s) => s.length);
  record("admin", "Diwali: making sequences shows how the bhajans were shared", summary.open && summary.rows === 2 && made === 2, { ...summary, made });

  // The sequence editor: a session saved when it is chosen, and a bhajan moved down by its arrow.
  await page.goto(E.BASE + "/admin/diwali/sequence/editor", { waitUntil: "load" });
  const period = await page.$('.sequence-date-input[data-setting="period"]:not([disabled])');
  let periodSaved = "";
  if (period) {
    const periodId = await period.evaluate((el) => el.id);
    await page.select(`#${periodId}`, "Evening");
    await page.waitForFunction((id) => (document.getElementById(id.replace("seqPeriod", "periodStatus")) || {}).textContent === "Saved" && !document.getElementById(id).disabled, { timeout: 10000 }, periodId).catch(() => {});
    await page.reload({ waitUntil: "load" });
    periodSaved = await page.$eval(`#${periodId}`, (el) => el.value);
  }
  const listWithTwo = await page.evaluate(() => {
    const list = Array.from(document.querySelectorAll(".sequence-view-cards .sequence-entries-list")).find((l) => l.querySelectorAll(".sequence-entry-card").length >= 2);
    return list ? { id: list.id, first: list.querySelector(".sequence-entry-card").dataset.entryId } : null;
  });
  let movedFirst = "";
  if (listWithTwo) {
    await page.click(`#${listWithTwo.id} .sequence-entry-card:first-child [data-diwali-seq-action="move-down"]`);
    await page.waitForFunction((id) => !document.getElementById(id).dataset.saving, { timeout: 10000 }, listWithTwo.id).catch(() => {});
    await sleep(300);
    await page.reload({ waitUntil: "load" });
    movedFirst = await page.$eval(`#${listWithTwo.id} .sequence-entry-card`, (c) => c.dataset.entryId);
  }
  record("admin", "Diwali: the sequence editor saves a session as it is chosen and a bhajan moved by its arrow", periodSaved === "Evening" && Boolean(listWithTwo) && movedFirst !== listWithTwo.first, {
    periodSaved,
    listWithTwo,
    movedFirst
  });

  await page.goto(E.BASE + "/admin/diwali", { waitUntil: "load" });
  await page.click("#tabBtn-sequences");
  const del = await page.$('#tab-sequences [data-diwali-action="delete-sequence"]');
  if (del) {
    await del.click();
    await page.waitForSelector(".sd-dialog[open] .sd-btn--danger", { timeout: 5000 }).catch(() => {});
    await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 30000 }), page.click(".sd-dialog[open] .sd-btn--danger")]);
  }
  const left = await page.$$eval("#tab-sequences .sd-diwali__seq", (s) => s.length);
  record("admin", "Diwali: a sequence is deleted after the confirmation", Boolean(del) && left === 1, { left });
}

async function adminJourney(adminPage, singerPage, sessionDate) {
  const lock = await postJson(adminPage, "/api/admin/toggle-lock", { date: sessionDate, is_locked: true });
  record("admin", "locks the session", lock.status === 200, lock);
  const attempt = await singerPage.evaluate(async (d) => {
    const token = (document.querySelector('meta[name="csrf-token"]') || {}).content || "";
    const body = new URLSearchParams({ _csrf: token, session_date: d, deity: "Shiva", title: "Locked Session Test", speed: "Medium", scale: "C" });
    const r = await fetch("/submit-form", { method: "POST", body, redirect: "follow" });
    return { status: r.status, text: (await r.text()).replace(/\s+/g, " ").slice(0, 300) };
  }, sessionDate);
  const plan = await api(adminPage, "/plan/" + sessionDate);
  const slipped = Array.isArray(plan.json) && plan.json.some((r) => r.title === "Locked Session Test");
  record("admin", "a locked session refuses a new bhajan", !slipped, { status: attempt.status, text: attempt.text.slice(0, 160) });
  const unlock = await postJson(adminPage, "/api/admin/toggle-lock", { date: sessionDate, is_locked: false });
  record("admin", "unlocks the session", unlock.status === 200, unlock);

  await adminPage.goto(E.BASE + "/admin/bulletins/new", { waitUntil: "load" });
  const title = `Smoke bulletin ${Date.now()}`;
  const created = await adminPage.evaluate(async (t) => {
    const form = document.querySelector("form[action*='/admin/bulletins']") || document.querySelector("form");
    const fields = new URLSearchParams(new FormData(form));
    fields.set("title", t);
    fields.set("content", "Smoke content <script>alert(1)</script> & more");
    fields.set("status", "published");
    fields.set("category", "announcement");
    const r = await fetch(form.action, { method: "POST", body: fields, redirect: "follow" });
    return { status: r.status };
  }, title);
  record("admin", "publishes a bulletin through its form", created.status === 200, created);
  const publicList = await (await fetch(E.BASE + "/bulletins")).text();
  record("admin", "the bulletin appears on /bulletins", publicList.includes(title));
  record("admin", "the bulletin's script tag is escaped", !publicList.includes("<script>alert(1)</script>"));

  // The list's buttons answer a real click: the row's link covers the whole row, and its buttons must sit above it
  // (redesign R6.2 found Pin, Publish and Archive opening the bulletin's editor instead).
  await adminPage.goto(E.BASE + "/admin/bulletins", { waitUntil: "load" });
  const pinHandle = await adminPage.evaluateHandle((t) => {
    const row = [...document.querySelectorAll(".sd-row")].find((r) => r.textContent.includes(t));
    return row ? row.querySelector('[data-action="bulletin-pin"]') : null;
  }, title);
  const pinButton = pinHandle.asElement();
  let pinned = false;
  if (pinButton) {
    await Promise.all([adminPage.waitForNavigation({ waitUntil: "load", timeout: 30000 }).catch(() => {}), pinButton.click()]);
    pinned = await adminPage.evaluate((t) => {
      const row = [...document.querySelectorAll(".sd-row")].find((r) => r.textContent.includes(t));
      const b = row && row.querySelector('[data-action="bulletin-pin"]');
      return location.pathname === "/admin/bulletins" && Boolean(b) && b.getAttribute("aria-pressed") === "true";
    }, title);
  }
  record("admin", "a bulletin is pinned from the list by a real click", pinned, { button: Boolean(pinButton), at: adminPage.url() });

  await adminPage.goto(E.BASE + "/admin/reports", { waitUntil: "load" });
  const reports = await adminPage.evaluate(() => document.body.innerText);
  record("admin", "the visitor's report reaches /admin/reports", reports.includes("Smoke test: a word in line 2"));

  await adminPage.goto(E.BASE + "/admin/admin-users", { waitUntil: "load" });
  await adminPage.evaluate(() => fetch("/logout", { method: "POST", redirect: "manual" }).catch(() => {}));
  await adminPage.goto(E.BASE + "/admin-login", { waitUntil: "load" });
  await adminPage.goBack({ waitUntil: "load" }).catch(() => {});
  const back = await adminPage.evaluate(() => document.body.innerText);
  record("admin", "Back after logout shows no admin page", !/E2E Super Admin/.test(back), adminPage.url().replace(E.BASE, ""));
}

// ---------------------------------------------------------------- admin dock
// The user (2026-12-01): on a phone the admin pages lost the app's tab bar, and going anywhere meant opening the menu.
// The app's tabs stay at the foot of the admin pages on phones (not on a desktop, where the sidebar is), the page has
// room below its end, and a tap on a tab goes to its page.
// Release plan S6: the analytics page draws its charts at the screen's width, shows a column's figures on the arrow
// keys, changes period from its chips, sends its PDF, and fits a phone without scrolling sideways.
async function analyticsChecks(browser, adminPage) {
  const page = adminPage;
  await page.goto(E.BASE + "/admin/analytics", { waitUntil: "load", timeout: 60000 });
  const drawn = await page
    .waitForSelector(tid("admin-analytics", " #chartTimeline svg.is-drawn"), { timeout: 15000 })
    .then(() => page.evaluate(() => {
      const svg = document.querySelector("#chartTimeline svg");
      const fill = document.querySelector(".sd-bars__fill");
      return { width: Math.round(svg.getBoundingClientRect().width), box: Math.round(svg.parentNode.clientWidth), columns: svg.querySelectorAll(".sd-chart__col").length, bar: fill ? Math.round(fill.getBoundingClientRect().width) : 0 };
    }), () => null);
  record("analytics", "the page draws its charts at the card's width, and its bars", Boolean(drawn && drawn.columns > 0 && Math.abs(drawn.width - drawn.box) <= 1 && drawn.bar > 0), drawn);

  await page.$eval("#chartTimeline svg", (svg) => svg.focus());
  await page.keyboard.press("ArrowLeft");
  const tip = await page.$eval("#chartTimeline .sd-chart__tip", (t) => (t.hidden ? "" : t.textContent));
  record("analytics", "a column's figures show on the arrow keys", /\d+ bhajans? in \d+ sessions?/.test(tip), { tip });

  await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 60000 }), page.click('a.sd-chip[href="/admin/analytics?range=3m"]')]);
  const chip = await page.$eval('a.sd-chip[aria-current="page"]', (a) => a.textContent).catch(() => "");
  const pdf = await page.evaluate(async (sel) => {
    const a = document.querySelector(sel);
    const r = await fetch(a.getAttribute("href"));
    const b = new Uint8Array(await r.arrayBuffer());
    return { href: a.getAttribute("href"), status: r.status, type: r.headers.get("content-type"), head: String.fromCharCode(...b.slice(0, 5)), bytes: b.length };
  }, tid("analytics-pdf"));
  record("analytics", "a chip changes the period, and the PDF of that period downloads", chip === "Last 3 months" && pdf.href === "/admin/analytics.pdf?range=3m" && pdf.status === 200 && /application\/pdf/.test(pdf.type) && pdf.head === "%PDF-", { chip, pdf });

  const phone = await newPage(browser, MOBILE);
  try {
    await phone.goto(E.BASE + "/admin/analytics", { waitUntil: "load", timeout: 60000 });
    await phone.waitForSelector("#chartTimeline svg.is-drawn", { timeout: 15000 }).catch(() => {});
    const fit = await phone.evaluate(() => ({ scroll: document.documentElement.scrollWidth, view: window.innerWidth, chart: Math.round(document.querySelector("#chartTimeline svg").getBoundingClientRect().width) }));
    record("analytics", "on a phone the page and its charts fit the screen", fit.scroll <= fit.view && fit.chart < fit.view, fit);
  } finally {
    await phone.close().catch(() => {});
  }
}

async function adminDock(browser, adminPage) {
  const page = await newPage(browser, MOBILE);
  try {
    await page.goto(E.BASE + "/admin/singers", { waitUntil: "load", timeout: 60000 });
    const dock = await page.evaluate((sel) => {
      const d = document.querySelector(sel);
      if (!d) return null;
      const r = d.getBoundingClientRect();
      const body = document.getElementById("adminPage");
      return {
        display: getComputedStyle(d).display,
        gap: Math.round(innerHeight - r.bottom),
        height: Math.round(r.height),
        tabs: [...d.querySelectorAll(".sd-tab")].map((a) => a.getAttribute("href")).join(" "),
        room: body ? parseFloat(getComputedStyle(body).paddingBottom) : 0
      };
    }, tid("admin-dock"));
    const ok = Boolean(dock && dock.display === "flex" && dock.gap >= 0 && dock.gap < 40 && dock.room >= dock.height);
    record("admin", "on a phone the app's tabs stay at the foot of the admin pages", ok && dock.tabs === "/ /master-bank /plan-view /singer/hub", dock);
    const songbook = await page.$(tid("admin-dock") + ' .sd-tab[href="/master-bank"]');
    if (songbook) await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 60000 }).catch(() => {}), songbook.tap()]);
    record("admin", "a tap on the dock's Songbook opens the Songbook", new URL(page.url()).pathname === "/master-bank", page.url().replace(E.BASE, ""));
    const desk = await adminPage.evaluate((sel) => {
      const d = document.querySelector(sel);
      return d ? getComputedStyle(d).display : "missing";
    }, tid("admin-dock"));
    record("admin", "on a desktop the sidebar is there and the dock is not", desk === "none", desk);
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- a bhajan's page (R8) and its recording
// Jaya Sri Ganesha's page (its recording link is in the catalogue file): Listen, in the shrine, docks YouTube's player
// (youtube-nocookie.com) above the bar of buttons, at least 200 x 200, nothing over it, within the security policy; the
// Sing view stops it (it would be out of sight); closing the sheet stops it. YouTube itself is not loaded in the test
// (its requests are stopped): only that its player is put in place.
async function recordingChecks(browser) {
  const page = await newPage(browser, MOBILE);
  try {
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const host = new URL(req.url()).hostname;
      if (/(^|\.)(youtube-nocookie\.com|youtube\.com|ytimg\.com|googlevideo\.com)$/.test(host)) req.abort().catch(() => {});
      else req.continue().catch(() => {});
    });
    await page.goto(E.BASE + "/bhajan/383", { waitUntil: "load", timeout: 60000 });
    const listen = await page.waitForSelector(`${tid("detail-body")} ${tid("bhajan-recording-play")}`, { visible: true, timeout: 10000 }).catch(() => null);
    record("recording", "Jaya Sri Ganesha's page has Listen by its title", Boolean(listen));
    if (!listen) return;
    await listen.tap();
    const player = await page.waitForSelector(tid("bhajan-recording-player"), { timeout: 5000 }).catch(() => null);
    await sleep(300);
    const seen = await page.evaluate((sel) => {
      const f = document.querySelector(sel);
      if (!f) return null;
      const r = f.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const pill = document.querySelector('[data-testid="bhajan-recording-play"]');
      const bar = document.querySelector('[data-testid="detail-body"] .sd-bhajan__bar').getBoundingClientRect();
      return { src: f.src, width: Math.round(r.width), height: Math.round(r.height), onTop: top === f, aboveTheBar: r.bottom <= bar.top + 1, inView: r.top >= 0 && r.bottom <= innerHeight, expanded: pill.getAttribute("aria-expanded"), csp: window.__e2eCsp.slice() };
    }, tid("bhajan-recording-player"));
    record(
      "recording",
      "Listen docks YouTube's player above the buttons: youtube-nocookie.com, at least 200 x 200, in view, nothing over it, within the security policy",
      Boolean(player && seen) &&
        seen.src.startsWith("https://www.youtube-nocookie.com/embed/pqgGpCGcyT0?autoplay=1") &&
        seen.width >= 200 && seen.height >= 200 && seen.onTop && seen.aboveTheBar && seen.inView && seen.expanded === "true" && seen.csp.length === 0,
      seen
    );
    // The Sing view covers the page: the player stops first.
    await page.tap(`${tid("detail-body")} ${tid("bhajan-sing")}`);
    await page.waitForSelector(`${tid("sing-view")}[open]`, { timeout: 5000 }).catch(() => {});
    const singStops = await page.evaluate((sel) => !document.querySelector(sel), tid("bhajan-recording-player"));
    record("recording", "opening the Sing view stops the recording (YouTube's player must stay in sight)", singStops);
    await page.keyboard.press("Escape");
    await page.waitForFunction((sel) => !document.querySelector(sel + "[open]"), { timeout: 5000 }, tid("sing-view")).catch(() => {});
    await page.tap(`${tid("detail-body")} ${tid("bhajan-recording-play")}`);
    await page.waitForSelector(tid("bhajan-recording-player"), { timeout: 5000 }).catch(() => {});
    await page.tap(`${tid("detail-sheet")} [data-action="detail-close"]`).catch(() => {});
    await page.waitForFunction((sel) => !document.querySelector(sel), { timeout: 5000 }, tid("bhajan-recording-player")).catch(() => {});
    const after = await page.evaluate((sel) => {
      const dock = document.querySelector('[data-testid="bhajan-recording"]');
      const pill = document.querySelector('[data-testid="bhajan-recording-play"]');
      return { playerGone: !document.querySelector(sel), dockHidden: Boolean(dock && dock.hidden), expanded: pill && pill.getAttribute("aria-expanded") };
    }, tid("bhajan-recording-player"));
    record("recording", "closing the sheet stops it: the player goes and the dock folds away", after.playerGone && after.dockHidden && after.expanded === "false", after);
  } catch (e) {
    record("recording", "the recording check ran", false, e.message);
  } finally {
    await page.close().catch(() => {});
  }
}

// (Devi Durga Janani's page): the words as a mala, sized so most lines fit; the pitch control sets the tanpura and the
// keyboard's Sa; Sing fills the screen with the whole bhajan, a tap marks a line, Escape closes it.
async function bhajanPageChecks(browser) {
  const page = await newPage(browser, MOBILE);
  try {
    await page.goto(E.BASE + "/bhajan/37", { waitUntil: "load", timeout: 60000 });
    const root = await page.waitForSelector(`${tid("detail-body")} [data-bhajan-root]`, { visible: true, timeout: 10000 }).catch(() => null);
    record("bhajan page", "Devi Durga Janani's page opens in the sheet", Boolean(root));
    if (!root) return;
    await sleep(500);
    const words = await page.evaluate(() => {
      const body = document.querySelector('[data-testid="detail-body"]');
      const mala = body.querySelector("#lyricsContainer");
      const lines = [...mala.querySelectorAll(".sd-mala__line")];
      return {
        size: parseFloat(mala.style.getPropertyValue("--sd-lyrics-size")),
        lines: lines.length,
        refrainFirst: lines[0].classList.contains("is-refrain"),
        openingOnce: lines.filter((l) => /^\(Namo\) Devi Durga Janani/.test(l.textContent)).length,
        wordsTop: Math.round(mala.getBoundingClientRect().top),
        screen: innerHeight
      };
    });
    record("bhajan page", "the words: a mala, the opening line once and first, sized so most lines fit (20 to 26 px), on the first screen", words.size >= 20 && words.size <= 26 && words.refrainFirst && words.openingOnce === 1 && words.wordsTop < words.screen, words);
    await page.tap(`${tid("detail-body")} [data-action="bhajan-key"][data-voice="ladies"]`);
    await sleep(200);
    const key = await page.evaluate(() => {
      const body = document.querySelector('[data-testid="detail-body"]');
      return {
        checked: body.querySelector('[data-action="bhajan-key"][aria-checked="true"]').dataset.voice,
        tanpura: body.querySelector('[data-action="bhajan-tanpura"]').dataset.pitch,
        sa: [...body.querySelectorAll(".sd-keys .is-sa")].map((r) => r.getAttribute("data-k")),
        why: body.querySelector('[data-role="key-why"]').textContent
      };
    });
    record("bhajan page", "picking Ladies sets the tanpura to G and the keyboard's Sa (the two G keys)", key.checked === "ladies" && key.tanpura === "G" && key.sa.join() === "7,19", key);
    // The keyboard plays a real piano (2026-12-02): G (MIDI 67) is the recorded F#4 a semitone up.
    await page.tap(`${tid("detail-body")} .sd-keys [data-k="7"]`);
    const piano = await page
      .waitForFunction(() => performance.getEntriesByType("resource").some((r) => r.name.includes("/audio/piano/fs4.wav")), { timeout: 8000 })
      .then(() => true, () => false);
    const pianoErrors = await page.evaluate(() => (window.__e2eCsp || []).slice());
    record("bhajan page", "a tap on a key plays the grand piano's recorded note (fetched, within the security policy)", piano && pianoErrors.length === 0, { piano, pianoErrors });
    // Several fingers at once (2026-12-02): two fingers on C and E play both (a chord); let go, the keys come up; the
    // page does not zoom; only the keyboard takes the fingers (the words keep the page's own touch).
    const spots = await page.evaluate(() => {
      const body = document.querySelector('[data-testid="detail-body"]');
      body.querySelector(".sd-keys").scrollIntoView({ block: "center" });
      return true;
    });
    await sleep(400);
    const chord = await page.evaluate(() => {
      const body = document.querySelector('[data-testid="detail-body"]');
      const at = (k) => {
        const r = body.querySelector('.sd-keys [data-k="' + k + '"]').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * 0.85) };
      };
      return {
        c: at(0),
        e: at(4),
        keys: getComputedStyle(body.querySelector(".sd-keys")).touchAction,
        words: getComputedStyle(body.querySelector("#lyricsContainer")).touchAction
      };
    });
    const touch = await page.createCDPSession();
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: chord.c.x, y: chord.c.y, id: 1 }, { x: chord.e.x, y: chord.e.y, id: 2 }] });
    await sleep(150);
    const held = await page.evaluate(() => [...document.querySelectorAll('[data-testid="detail-body"] .sd-keys .is-down')].map((k) => k.getAttribute("data-k")).sort().join());
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const both = await page
      .waitForFunction(() => ["/audio/piano/c4.wav", "/audio/piano/e4.wav"].every((f) => performance.getEntriesByType("resource").some((r) => r.name.includes(f))), { timeout: 8000 })
      .then(() => true, () => false);
    const after = await page.evaluate(() => ({ up: document.querySelectorAll('[data-testid="detail-body"] .sd-keys .is-down').length === 0, zoom: window.visualViewport ? window.visualViewport.scale : 1 }));
    await touch.detach().catch(() => {});
    record(
      "bhajan page",
      "two fingers on C and E play both at once (a chord), the keys come up when let go, the page does not zoom; only the keyboard takes the fingers",
      spots && held === "0,4" && both && after.up && after.zoom === 1 && chord.keys === "pan-y" && chord.words === "auto",
      { chord, held, both, after }
    );
    await page.tap(`${tid("detail-body")} ${tid("bhajan-sing")}`);
    await page.waitForSelector(`${tid("sing-view")}[open]`, { timeout: 5000 }).catch(() => {});
    await sleep(700);
    const sing = await page.evaluate(() => {
      const d = document.querySelector('[data-testid="sing-view"]');
      const body = d.querySelector('[data-role="sing-body"]');
      const mala = body.querySelector(".sd-mala");
      const r = d.getBoundingClientRect();
      return {
        open: d.open,
        full: Math.round(r.width) === innerWidth && Math.round(r.height) === innerHeight,
        fits: mala.scrollHeight <= body.clientHeight,
        size: parseFloat(mala.style.getPropertyValue("--sd-sing-size")),
        sa: d.querySelector('[data-role="sing-sa"]').textContent
      };
    });
    record("bhajan page", "Sing: the whole bhajan on one full screen, 16 to 34 px, with the picked Sa", sing.open && sing.full && sing.fits && sing.size >= 16 && sing.size <= 34 && sing.sa === "Sa G · 5P", sing);
    const line = await page.$(`${tid("sing-view")} .sd-mala__line[data-i="2"]`);
    if (line) await line.tap();
    await sleep(200);
    const marked = await page.evaluate(() => {
      const mala = document.querySelector('[data-testid="sing-view"] .sd-mala');
      return { here: [...mala.querySelectorAll(".is-here")].map((l) => l.dataset.i), dimmed: mala.classList.contains("has-here") };
    });
    record("bhajan page", "a tap marks the line being sung", marked.here.join() === "2" && marked.dimmed, marked);
    await page.keyboard.press("Escape");
    await sleep(300);
    const closed = await page.evaluate(() => !document.querySelector('[data-testid="sing-view"]').open);
    record("bhajan page", "Escape closes the Sing view", closed);
  } catch (e) {
    record("bhajan page", "the bhajan page check ran", false, e.message);
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- loading veil
// R7.8 (the user, 2026-12-01): the launch screen's animation whenever a page takes time to load, coming and going with
// it, and fading into the page. A page made slow on purpose (1.5 s) shows it and is then left in view; a quick page
// shows nothing. (Without the service worker, so the slowed requests are the page's own.)
async function veilChecks(browser) {
  const SLOW = 1500;
  const slowDown = async (page, match) => {
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      if (match(req)) setTimeout(() => req.continue().catch(() => {}), SLOW);
      else req.continue().catch(() => {});
    });
  };

  // In the app: a tab's page (the Live Plan, its early fetch slowed too).
  const page = await newPage(browser, MOBILE);
  try {
    await slowDown(page, (req) => new URL(req.url()).pathname === "/plan-view" && req.headers()["x-app-shell"] === "1");
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    await page.tap(tid("nav-plan"));
    const shown = await page.waitForSelector(tid("veil-scoped", ".is-on"), { timeout: 4000 }).then(() => true, () => false);
    const covers = await page.evaluate((sel) => {
      const v = document.querySelector(sel);
      const vp = document.getElementById("shellViewport");
      if (!v || !vp) return null;
      const a = v.getBoundingClientRect();
      const b = vp.getBoundingClientRect();
      return { inViewport: v.parentElement === vp, sameBox: Math.abs(a.top - b.top) < 2 && Math.abs(a.height - b.height) < 2 };
    }, tid("veil-scoped"));
    await page.waitForFunction((sel) => !document.querySelector(sel), { timeout: 8000 }, tid("veil-scoped")).catch(() => {});
    const after = await page.evaluate((sel) => ({ gone: !document.querySelector(sel), plan: location.pathname }), tid("veil-scoped"));
    record(
      "veil",
      "a tab's page that takes time shows the animation over the page area, and it goes when the page is in",
      shown && Boolean(covers && covers.inViewport && covers.sameBox) && after.gone && after.plan === "/plan-view",
      { shown, covers, after }
    );
  } catch (e) {
    record("veil", "the in-app veil check ran", false, e.message);
  } finally {
    await page.close().catch(() => {});
  }

  // Between whole pages (the admin side): the page left shows it; the next opens with it on and fades it in.
  const desk = await newPage(browser, DESKTOP);
  try {
    await desk.evaluateOnNewDocument(() => {
      document.addEventListener("DOMContentLoaded", () => {
        window.__veilAtStart = document.documentElement.classList.contains("sd-veil-incoming");
      });
    });
    await slowDown(desk, (req) => req.isNavigationRequest() && new URL(req.url()).pathname === "/admin/singers");
    await desk.goto(E.BASE + "/admin", { waitUntil: "load", timeout: 60000 });
    const nav = desk.waitForNavigation({ waitUntil: "load", timeout: 30000 });
    await desk.click('.sd-admin-side__item[href="/admin/singers"]');
    const left = await desk.waitForSelector(tid("veil", ".is-on"), { timeout: SLOW }).then(() => true, () => false);
    await nav;
    const openedWithIt = await desk.evaluate(() => window.__veilAtStart === true);
    await desk
      .waitForFunction((sel) => {
        const v = document.querySelector(sel);
        return v && !v.classList.contains("is-on") && !v.classList.contains("is-leaving") && !document.documentElement.classList.contains("sd-veil-incoming");
      }, { timeout: 8000 }, tid("veil"))
      .catch(() => {});
    const end = await desk.evaluate((sel) => {
      const v = document.querySelector(sel);
      return { classes: v.className, visibility: getComputedStyle(v).visibility, mark: sessionStorage.getItem("bp_veil") };
    }, tid("veil"));
    record(
      "veil",
      "a whole page that takes time: the page left shows it, the next opens with it and fades it in",
      left && openedWithIt && end.visibility === "hidden" && end.mark === null,
      { left, openedWithIt, end }
    );

    // A quick page shows nothing (when it is quick on this machine).
    const t0 = Date.now();
    await Promise.all([desk.waitForNavigation({ waitUntil: "load", timeout: 30000 }), desk.click('.sd-admin-side__item[href="/admin/bulletins"]')]);
    const took = Date.now() - t0;
    const quick = await desk.evaluate(() => window.__veilAtStart === true);
    record("veil", "a quick page opens without it", took > 350 || !quick, { took, veil: quick });
  } catch (e) {
    record("veil", "the whole-page veil check ran", false, e.message);
  } finally {
    await desk.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- dock
// Redesign R1.1: on every singer tab nothing but the dock is fixed to the bottom of the screen, and the now-playing
// bar plays and pauses what plays from any tab (the tanpura here; the live stream in liveStream()).
async function dockChecks(browser) {
  const page = await newPage(browser, MOBILE);
  try {
    for (const route of ["/", "/master-bank", "/plan-view", "/singer/hub", "/submit-form"]) {
      await page.goto(E.BASE + route, { waitUntil: "load", timeout: 60000 });
      await page.waitForNetworkIdle({ idleTime: 300, timeout: 8000, concurrency: 1 }).catch(() => {});
      const fixed = await page.evaluate(() => {
        const dock = document.getElementById("sdDock");
        const vh = innerHeight;
        return [...document.querySelectorAll("body *")]
          .filter((el) => {
            if (dock && dock.contains(el)) return false;
            const s = getComputedStyle(el);
            if (s.position !== "fixed" || s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.bottom > vh - 140 && r.top < vh;
          })
          .map((el) => el.id || String(el.className).slice(0, 60));
      });
      record("dock", `${route}: nothing but the dock is fixed to the bottom of the screen`, fixed.length === 0, fixed);
    }

    const np = () => page.evaluate(() => (window.BPNowPlaying ? window.BPNowPlaying.getState() : null));
    await page.goto(E.BASE + "/master-bank", { waitUntil: "load", timeout: 60000 });
    await page.waitForSelector(tid("now-playing"), { visible: true, timeout: 10000 }).catch(() => null);
    const idle = await np();
    await page.click(tid("now-playing-toggle"));
    await sleep(600);
    const playing = await np();
    await page.click('[data-action="player-open"]');
    await sleep(500);
    const sheet = await page.evaluate(() => {
      const d = document.getElementById("sdPlayerSheet");
      const slot = document.getElementById("sdPlayerTanpura");
      return { open: Boolean(d && d.open), controls: Boolean(slot && !slot.hidden && slot.querySelector('[data-testid="tanpura-player"]')) };
    });
    // Redesign R2.6: the player's dial and its half steps set the engine's Sa.
    const dial = {};
    const g = await page.$(`${tid("tanpura-player")} .sd-tanpura__note[data-note="G"]`);
    if (g) {
      await g.click();
      await sleep(200);
      dial.chosen = await page.evaluate(() => window.BhajanTanpura.getState().pitchNote);
      await page.click(`${tid("tanpura-player")} [data-tp-action="step"][data-step="1"]`);
      await sleep(200);
      dial.stepped = await page.evaluate(() => window.BhajanTanpura.getState().pitchNote);
      dial.checked = await page.$eval(`${tid("tanpura-player")} [aria-checked="true"]`, (el) => el.getAttribute("data-note")).catch(() => "");
    }
    record("dock", "the tanpura's dial chooses Sa and its half step moves it", dial.chosen === "G" && dial.stepped === "G#" && dial.checked === "G#", dial);
    await page.keyboard.press("Escape");
    await sleep(300);
    await page.click(tid("nav-home"));
    await sleep(1500);
    const elsewhere = await np();
    const barShown = await shown(page, "now-playing");
    await page.click(tid("now-playing-toggle"));
    await sleep(600);
    const stopped = await page.evaluate(() => !window.BhajanTanpura.getState().isPlaying);
    await sleep(300);
    const hiddenAfter = !(await shown(page, "now-playing"));
    record(
      "dock",
      "the now-playing bar plays the tanpura on the Songbook, opens its controls, keeps playing on Home and stops it there",
      Boolean(idle && idle.shown === "tanpura" && !idle.playing && playing && playing.playing && sheet.open && sheet.controls &&
        elsewhere && elsewhere.shown === "tanpura" && elsewhere.playing && barShown && stopped && hiddenAfter),
      { idle, playing, sheet, elsewhere, barShown, stopped, hiddenAfter }
    );
  } catch (err) {
    record("dock", "the dock checks ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- home
// Redesign R2.2: Home's countdown ticks, and its Tanpura tile opens the player on the tanpura (which leaves the
// now-playing bar again when the sheet closes without playing).
async function homeChecks(browser) {
  const page = await newPage(browser, MOBILE);
  try {
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    await page.waitForSelector(tid("home-session"), { timeout: 10000 });
    const secs = () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="home-session"] [data-unit="secs"]');
      return el ? el.textContent : null;
    });
    const first = await secs();
    await sleep(2200);
    const later = await secs();
    record("home", "the session card's countdown ticks", first === null || first !== later, { first, later });

    await page.click(tid("home-tanpura"));
    await sleep(500);
    const opened = await page.evaluate(() => {
      const sheet = document.getElementById("sdPlayerSheet");
      const slot = document.getElementById("sdPlayerTanpura");
      return { open: Boolean(sheet && sheet.open), tanpura: Boolean(slot && !slot.hidden && slot.querySelector('[data-testid="tanpura-player"]')) };
    });
    await page.keyboard.press("Escape");
    await sleep(500);
    const closed = await page.evaluate(() => ({
      open: document.getElementById("sdPlayerSheet").open,
      bar: !document.querySelector('[data-testid="now-playing"]').hidden
    }));
    record(
      "home",
      "the Tanpura tile opens the player on the tanpura; closed unplayed, the bar goes away",
      opened.open && opened.tanpura && !closed.open && !closed.bar,
      { opened, closed }
    );
  } catch (err) {
    record("home", "the Home checks ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- launch
// Redesign R7.4: with the service worker in charge, opening Home shows the launch screen first (from the cache,
// at once), then Home itself; its hand-off cookie means it never loops. A profile of its own, without the cookie
// the other checks use to skip it.
async function launchScreen(browser) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setViewport(MOBILE);
    await page.setUserAgent(MOBILE_UA);
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    const controlled = await page
      .waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, { timeout: 20000 })
      .then(() => true, () => false);
    const seen = [];
    page.on("response", async (r) => {
      if (!r.request().isNavigationRequest() || new URL(r.url()).pathname !== "/") return;
      const text = await r.text().catch(() => "");
      seen.push(text.includes('class="sd-launch"') ? "launch" : text.includes('id="shellViewport"') ? "home" : "other");
    });
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    await page.waitForSelector("#shellViewport", { timeout: 20000 }).catch(() => null);
    await sleep(800);
    const end = await page.evaluate(() => ({ url: location.pathname + location.search, home: Boolean(document.querySelector("#shellViewport")), handOff: document.cookie.includes("bp_launch=") }));
    record(
      "launch",
      "opening Home shows the launch screen first, then Home, with no loop",
      controlled && seen.join() === "launch,home" && end.url === "/" && end.home && !end.handOff,
      { controlled, seen, end }
    );
  } catch (e) {
    record("launch", "the launch screen check ran", false, e.message);
  } finally {
    await context.close();
  }
}

// ---------------------------------------------------------------- offline
// Release plan S5, as the installed app opens: through its launch screen (/launch.html), the way a phone does (until
// 2026-12-07 this check skipped it). A signed-in singer, then an admin (whose singer pages are kept too since
// 2026-12-07). Online, the app keeps Home and loads ahead the Live Plan, the Songbook with its catalog (its search) and
// My Hub. Offline (the page and the service worker both cut off: the page's offline mode does not reach the worker's
// own requests), the app opens on Home from the phone with its "offline" line, the Songbook searches, and a page never
// kept (Mark; an admin page) gives the offline page with what is kept on the phone. Each in a browser profile of its
// own, so the other checks keep their caches.
async function offlineChecks(browser, data) {
  await offlineFor(browser, data, "singer", async (page) => {
    await page.goto(E.BASE + "/singer/login", { waitUntil: "load", timeout: 60000 });
    const login = await postJson(page, "/api/singer/login", { singer_id: data.singerIds["Bhavesh Patel"], pin: E.SINGER_PIN, confirm_pin: E.SINGER_PIN });
    return login.status === 200;
  });
  await offlineFor(browser, data, "admin", (page) => adminLogin(page));
}

async function offlineFor(browser, data, who, signIn) {
  const context = await browser.createBrowserContext();
  const label = who === "admin" ? "an admin" : "a signed-in singer";
  let worker = null;
  const cut = async (page, off) => {
    await page.setOfflineMode(off).catch(() => {});
    if (worker) {
      await worker
        .send("Network.emulateNetworkConditions", { offline: off, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
        .catch(() => {});
    }
  };
  let page = null;
  try {
    page = await context.newPage();
    await page.setViewport(MOBILE);
    await page.setUserAgent(MOBILE_UA);
    await page.evaluateOnNewDocument(() => {
      try {
        localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
        localStorage.setItem("pwa-install-dismissed", String(Date.now()));
        localStorage.setItem("bp_notif_prompt_shown", "dismissed");
        localStorage.setItem("bp_language_asked", "1");
      } catch (_) {}
    });
    const signedIn = await signIn(page);
    // The installed app opens: its launch screen, which hands over to Home.
    const openApp = async () => {
      await page.goto(E.BASE + "/launch.html", { waitUntil: "load", timeout: 60000 });
      await page.waitForFunction(() => location.pathname === "/" && document.readyState === "complete", { timeout: 30000 });
    };
    // The app's first opening on this phone. It asks its worker to keep the pages by itself, 8 s after it opens; the
    // page may have come before its worker was ready (it registers it once loaded), so that none controls it, and the
    // worker that is active by then is asked all the same (the test sends no message of its own).
    await openApp();
    const keptNow = () =>
      page.evaluate(async () => {
        const out = { pages: [], owner: "", catalog: [] };
        for (const name of await caches.keys()) {
          const cache = await caches.open(name);
          const urls = (await cache.keys()).map((r) => new URL(r.url));
          if (name.startsWith("bp-offline-pages-")) {
            out.pages = urls.map((u) => u.pathname).filter((p) => !p.endsWith("/owner"));
            const owner = await cache.match("/__bp_offline/owner");
            out.owner = owner ? (await owner.text()).split(":")[0] : "";
          } else if (name.startsWith("bhajan-planner-")) {
            out.catalog.push(...urls.filter((u) => u.pathname === "/api/master-bhajans/catalog.json" && u.search).map((u) => u.search));
          }
        }
        return out;
      });
    // An admin who is no singer has no My Hub of their own (it asks them to sign in as one): not needed for them.
    const wanted = ["/__bp_offline/page/", "/__bp_offline/fragment/plan-view", "/__bp_offline/fragment/master-bank"].concat(who === "admin" ? [] : ["/__bp_offline/fragment/my-hub"]);
    let kept = { pages: [], catalog: [] };
    const until = Date.now() + 45000;
    while (Date.now() < until) {
      kept = await keptNow();
      if (wanted.every((k) => kept.pages.includes(k)) && kept.catalog.length) break;
      await sleep(500);
    }
    const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller));
    record("offline", `online, on the app's first opening, ${label}'s Home, the Live Plan, the Songbook with its catalog and My Hub are kept by themselves`,
      signedIn && wanted.every((k) => kept.pages.includes(k)) && kept.catalog.length > 0 && kept.owner === who,
      { signedIn, controlled, kept });

    const target = await browser
      .waitForTarget((t) => t.type() === "service_worker" && t.browserContext() === context, { timeout: 10000 })
      .catch(() => null);
    worker = target ? await target.createCDPSession() : null;
    if (worker) await worker.send("Network.enable").catch(() => {});
    await cut(page, true);

    // No signal: the app opens as installed, through its launch screen.
    await page.goto(E.BASE + "/launch.html", { waitUntil: "load", timeout: 60000 });
    const home = await page
      .waitForSelector(tid("offline-line"), { visible: true, timeout: 15000 })
      .then((el) => el.evaluate((n) => ({ text: n.textContent, at: location.pathname })), () => ({ text: "" }));
    // (The singer's line is in their language: an earlier check chose Gujarati for this singer. Its phrases come from
    // the phone too: a phrase's key in its place means they were not kept.)
    record("offline", `offline, the installed app opens for ${label} on Home from the phone, with a line saying it is offline and from when`,
      home.at === "/" && home.text.length > 12 && !/^js\./.test(home.text) && /\d{1,2}:\d{2}/.test(home.text), { home, worker: Boolean(worker) });

    if (who === "singer") {
      await page.goto(E.BASE + "/plan-view", { waitUntil: "load", timeout: 60000 });
      const plan = await page
        .waitForFunction(() => {
          const root = document.querySelector("[data-plan-root]");
          const pane = root && root.closest('.shell-pane, [data-testid="detail-body"]');
          const line = pane && pane.querySelector('[data-testid="offline-line"]');
          return location.pathname === "/plan-view" && line ? line.textContent : null;
        }, { timeout: 15000 })
        .then((h) => h.jsonValue(), () => null);
      record("offline", "offline, the Live Plan opens from Home's kept page, with the offline line", Boolean(plan), { plan, url: page.url() });
    }

    // The Songbook searches with no signal (its catalog is on the phone): a search narrows the count, and no
    // "Search and filters could not load".
    await page.goto(E.BASE + "/master-bank", { waitUntil: "load", timeout: 60000 });
    const bank = { opened: false };
    const search = await page.waitForSelector(tid("bank-search"), { visible: true, timeout: 15000 }).catch(() => null);
    if (search) {
      const countText = () => page.$eval(tid("bank-count"), (n) => n.textContent.trim()).catch(() => "");
      await sleep(1500);
      bank.opened = true;
      bank.before = await countText();
      await search.type("shiv");
      await page.waitForFunction((was) => {
        const n = document.querySelector('[data-testid="bank-count"]');
        return n && n.textContent.trim() !== was;
      }, { timeout: 8000 }, bank.before).catch(() => null);
      bank.after = await countText();
      bank.error = await page.$eval(".sd-bank__error", (n) => n.textContent.trim()).catch(() => "");
    }
    record("offline", `offline, the Songbook searches for ${label} (its catalog is on the phone)`,
      bank.opened && Boolean(bank.after) && bank.after !== bank.before && !bank.error, bank);

    // A page never kept: the offline page, with what is kept on the phone.
    await page.goto(E.BASE + (who === "admin" ? "/admin" : "/submit-form"), { waitUntil: "load", timeout: 60000 });
    const list = await page
      .waitForSelector("#offlineKeptList a", { timeout: 10000 })
      .then(() => page.$$eval("#offlineKeptList a", (as) => as.map((a) => a.getAttribute("href"))), () => []);
    record("offline", `offline, ${who === "admin" ? "an admin page" : "Mark"} (never kept) shows the offline page, which lists what is kept on the phone`,
      list.includes("/") && list.includes("/plan-view"), { list });
  } catch (e) {
    record("offline", `the offline checks for ${label} ran`, false, e.message);
  } finally {
    if (page) await cut(page, false);
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- languages
// Multilingual module L1: on a device that never chose, Home asks once, in all three languages; a tap on हिन्दी opens
// the app again in Hindi and it does not ask again; the sign-in page's switch puts it back at a tap (its own button
// is hidden: the script switches). In a browser profile of its own, so the other pages stay in English.
async function languageChecks(browser) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await E.skipLaunchScreen(page);
    await page.setViewport(MOBILE);
    await page.setUserAgent(MOBILE_UA);
    await page.evaluateOnNewDocument(() => {
      try {
        localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
        localStorage.setItem("pwa-install-dismissed", String(Date.now()));
        localStorage.setItem("bp_notif_prompt_shown", "dismissed");
      } catch (_) {}
    });
    const openDialogs = () => page.evaluate(() => [...document.querySelectorAll("dialog[open]")].map((d) => d.dataset.testid || d.id));
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    const asked = await page
      .waitForFunction(() => {
        const d = document.querySelector('[data-testid="prompt-language"]');
        return Boolean(d && d.open);
      }, { timeout: 8000 })
      .then(() => true, () => false);
    const first = {
      open: await openDialogs(),
      focus: await page.evaluate(() => document.activeElement && document.activeElement.id),
      titles: await page.evaluate(() => [...document.querySelectorAll("#langPromptTitle [lang]")].map((s) => s.lang).join())
    };
    if (asked) {
      await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 30000 }).catch(() => null), page.click(tid("prompt-language", ' button[value="hi"]'))]);
    }
    await sleep(1500);
    const hindi = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      cookie: /(?:^|; )bp_lang=hi(?:;|$)/.test(document.cookie),
      asked: localStorage.getItem("bp_language_asked"),
      tab: (document.querySelector('[data-testid="nav-songbook"]') || {}).textContent || ""
    }));
    const again = await openDialogs();
    record(
      "languages",
      "Home asks for the language once, in all three; a tap on हिन्दी opens the app in Hindi for good",
      asked && first.open.join() === "prompt-language" && first.focus === "langPromptTitle" && first.titles === "en,hi,gu" &&
        hindi.lang === "hi" && hindi.cookie && hindi.asked === "1" && /भजनावली/.test(hindi.tab) && again.length === 0,
      { asked, first, hindi, again }
    );

    await page.goto(E.BASE + "/singer/login", { waitUntil: "load", timeout: 60000 });
    const card = await page.evaluate(() => {
      const form = document.querySelector('[data-testid="language-switch-card"]');
      const go = form && form.querySelector("[data-lang-go]");
      const hi = form && form.querySelector('input[value="hi"]');
      return { lang: document.documentElement.lang, form: Boolean(form), checked: Boolean(hi && hi.checked), button: go ? getComputedStyle(go).display : null };
    });
    await Promise.all([
      page.waitForNavigation({ waitUntil: "load", timeout: 30000 }).catch(() => null),
      page.click(tid("language-switch-card", ' label[lang="en"]'))
    ]);
    await sleep(500);
    const english = await page.evaluate(() => ({ lang: document.documentElement.lang, cookie: /(?:^|; )bp_lang=en(?:;|$)/.test(document.cookie), title: document.title }));
    record(
      "languages",
      "the sign-in page's switch shows Hindi chosen and puts the app back in English at a tap",
      card.lang === "hi" && card.form && card.checked && card.button === "none" && english.lang === "en" && english.cookie && /Sign in/.test(english.title),
      { card, english }
    );
  } catch (err) {
    record("languages", "the language checks ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    await context.close().catch(() => {});
  }
}

// The multilingual module L2: Mark's script speaks the page's language. A singer in Gujarati (a browser profile of
// its own, so the other pages keep English) taps a deity: the Next button names its bhajans, step 2 counts in
// Gujarati and the list's heading is Gujarati, while the form keeps the deity's stored name.
async function markInGujarati(browser, data) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await E.skipLaunchScreen(page);
    await page.setViewport(MOBILE);
    await page.setUserAgent(MOBILE_UA);
    await page.evaluateOnNewDocument(() => {
      try {
        localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
        localStorage.setItem("pwa-install-dismissed", String(Date.now()));
        localStorage.setItem("bp_notif_prompt_shown", "dismissed");
        localStorage.setItem("bp_language_asked", "1");
      } catch (_) {}
    });
    await page.setCookie({ name: "bp_lang", value: "gu", url: E.BASE });
    await page.goto(E.BASE + "/singer/login", { waitUntil: "load", timeout: 60000 });
    const login = await postJson(page, "/api/singer/login", { singer_id: data.singerIds["Bhavesh Patel"], pin: E.SINGER_PIN, confirm_pin: E.SINGER_PIN });
    await page.goto(E.BASE + "/submit-form", { waitUntil: "load", timeout: 60000 });
    const card = await page.waitForSelector(tid("deity-card", '[data-state="available"]'), { timeout: 15000 }).catch(() => null);
    const seen = { login: login.status, lang: await page.evaluate(() => document.documentElement.lang) };
    if (card) {
      await card.evaluate((c) => c.scrollIntoView({ block: "center" }));
      await card.tap();
      await sleep(400);
      Object.assign(seen, await page.evaluate(() => ({
        deity: document.getElementById("selectedDeity").value,
        next: document.querySelector('[data-role="next-deity"]').textContent
      })));
      const next1 = await page.$(tid("mark-next-1"));
      await next1.evaluate((b) => b.scrollIntoView({ block: "center" }));
      await next1.tap();
      await page.waitForSelector(".sd-mark__options-head", { visible: true, timeout: 8000 }).catch(() => null);
      Object.assign(seen, await page.evaluate(() => ({
        stepOf: document.querySelector('[data-role="step-of"]').textContent,
        title: document.querySelector('[data-role="step2-title"]').textContent,
        head: (document.querySelector(".sd-mark__options-head") || {}).textContent || "",
        placeholder: document.querySelector('[data-testid="bhajan-title"]').placeholder
      })));
    }
    const gu = (s) => /\p{Script=Gujarati}/u.test(s || "") && !/[A-Za-z]{3,}/.test(s || "");
    record(
      "languages",
      "Mark in Gujarati: a tapped deity's Next button, step 2's count, its title, the list's heading and the search are in Gujarati; the form keeps the stored name",
      seen.login === 200 && seen.lang === "gu" && /^[A-Z][A-Za-z]+$/.test(seen.deity || "") && gu(seen.next) && seen.stepOf === "4 માંથી પગલું 2" &&
        gu(seen.title) && gu(seen.head) && gu(seen.placeholder.replace(/\d+/g, "")),
      seen
    );
  } catch (err) {
    record("languages", "Mark in Gujarati ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    await context.close().catch(() => {});
  }
}

// Multilingual L3: the Songbook in Hindi. A search in Hindi script finds Shiva's bhajans (the deity's Hindi name is
// in the search's words), the count and the rows say so in Hindi; a bhajan's keyboard names its notes सा, प ...
async function songbookInHindi(browser, data) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await E.skipLaunchScreen(page);
    await page.setViewport(MOBILE);
    await page.setUserAgent(MOBILE_UA);
    await page.evaluateOnNewDocument(() => {
      try {
        localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
        localStorage.setItem("pwa-install-dismissed", String(Date.now()));
        localStorage.setItem("bp_notif_prompt_shown", "dismissed");
        localStorage.setItem("bp_language_asked", "1");
      } catch (_) {}
    });
    await page.setCookie({ name: "bp_lang", value: "hi", url: E.BASE });
    await page.goto(E.BASE + "/singer/login", { waitUntil: "load", timeout: 60000 });
    const login = await postJson(page, "/api/singer/login", { singer_id: data.singerIds["Bhavesh Patel"], pin: E.SINGER_PIN, confirm_pin: E.SINGER_PIN });
    await page.goto(E.BASE + "/master-bank", { waitUntil: "load", timeout: 60000 });
    const search = await page.waitForSelector(tid("bank-search"), { visible: true, timeout: 15000 });
    await search.type("शिव");
    await page
      .waitForFunction(() => /मिल/.test((document.querySelector('[data-testid="bank-count"]') || {}).textContent || ""), { timeout: 8000 })
      .catch(() => null);
    const seen = { login: login.status };
    Object.assign(seen, await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-slot="meta"]')].filter((m) => m.offsetParent).slice(0, 3);
      const link = document.querySelector('[data-testid="bhajan-details-link"][href^="/bhajan/"]');
      return {
        count: document.querySelector('[data-testid="bank-count"]').textContent.trim(),
        metas: rows.map((m) => m.textContent.trim()),
        href: link ? link.getAttribute("href") : ""
      };
    }));
    if (seen.href) {
      await page.goto(E.BASE + seen.href, { waitUntil: "load", timeout: 60000 });
      await page
        .waitForFunction(() => /:/.test((document.querySelector('[data-role="keyboard"]') || { getAttribute: () => "" }).getAttribute("aria-label") || ""), { timeout: 8000 })
        .catch(() => null);
      Object.assign(seen, await page.evaluate(() => ({
        keyboard: (document.querySelector('[data-role="keyboard"]') || { getAttribute: () => "" }).getAttribute("aria-label") || "",
        labels: [...document.querySelectorAll(".sd-keys__label")].map((l) => l.textContent).join(" ")
      })));
    }
    record(
      "languages",
      "Songbook in Hindi: a search in Hindi script finds Shiva's bhajans, the count and rows in Hindi; a bhajan's keyboard names its notes in Hindi",
      seen.login === 200 && /^\d[\d,]* भजन मिल/.test(seen.count) && seen.metas.length > 0 && seen.metas.every((m) => /शिव/.test(m)) &&
        /सा/.test(seen.keyboard || "") && /सा/.test(seen.labels || "") && !/\bSa\b/.test(seen.labels || ""),
      seen
    );
  } catch (err) {
    record("languages", "Songbook in Hindi ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    await context.close().catch(() => {});
  }
}

// Multilingual L10: every visitor and singer page of the crawl in Hindi and in Gujarati (the device's choice, the
// bp_lang cookie). Each one answers as in English, says its language (<html lang>; the admin sign-in and password
// pages stay English), shows no phrase key where its words should be, and has no script error.
async function crawlInLanguages(browser, data) {
  const keys = phraseKeys();
  const list = routes(data);
  const english = (route) => /^\/(admin|forgot-password)/.test(route);
  for (const [lang, name] of [["hi", "Hindi"], ["gu", "Gujarati"]]) {
    const context = await browser.createBrowserContext();
    const problems = [];
    let pages = 0;
    try {
      const page = await context.newPage();
      await E.skipLaunchScreen(page);
      await page.setViewport(MOBILE);
      await page.setUserAgent(MOBILE_UA);
      await page.evaluateOnNewDocument(() => {
        try {
          localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
          localStorage.setItem("pwa-install-dismissed", String(Date.now()));
          localStorage.setItem("bp_notif_prompt_shown", "dismissed");
          localStorage.setItem("bp_language_asked", "1");
        } catch (_) {}
      });
      await page.setCookie({ name: "bp_lang", value: lang, url: E.BASE });
      const errors = [];
      page.on("pageerror", (e) => errors.push(String((e && e.message) || e).slice(0, 160)));
      const visit = async (entry) => {
        const { route, expect = 200 } = typeof entry === "string" ? { route: entry } : entry;
        errors.length = 0;
        const res = await page.goto(E.BASE + route, { waitUntil: "load", timeout: 60000 });
        await page.waitForNetworkIdle({ idleTime: 400, timeout: 6000, concurrency: 1 }).catch(() => {});
        const seen = await page.evaluate(textScan, keys);
        pages += 1;
        if (!res || res.status() !== expect) problems.push(`${route}: answered ${res ? res.status() : 0}`);
        if (seen.lang !== (english(route) ? "en" : lang)) problems.push(`${route}: lang="${seen.lang}"`);
        if (seen.keys.length) problems.push(`${route}: shows ${seen.keys.join(", ")}`);
        errors.forEach((e) => problems.push(`${route}: ${e}`));
      };
      for (const entry of list.public) await visit(entry);
      await page.goto(E.BASE + "/singer/login", { waitUntil: "load", timeout: 60000 });
      const login = await postJson(page, "/api/singer/login", { singer_id: data.singerIds["Bhavesh Patel"], pin: E.SINGER_PIN, confirm_pin: E.SINGER_PIN });
      if (login.status !== 200) problems.push(`singer sign-in answered ${login.status}`);
      for (const entry of list.singer) await visit(entry);
    } catch (err) {
      problems.push(String((err && err.message) || err).slice(0, 200));
    } finally {
      await context.close().catch(() => {});
    }
    record(
      "languages",
      `every visitor and singer page in ${name} (${pages}): in ${name}, no phrase key shown as text, no script error`,
      pages > 0 && problems.length === 0,
      problems.slice(0, 12)
    );
  }
}

// A bhajan's page on a small phone (360 px). In Gujarati its four buttons were wider than the phone and made the whole
// page wider with them, so that its right side was cut off (2026-12-26); larger text needs the most room.
async function bhajanFitsSmallPhones(browser) {
  const seen = {};
  for (const [lang, size] of [["gu", "normal"], ["gu", "larger"], ["hi", "larger"], ["en", "larger"]]) {
    const context = await browser.createBrowserContext();
    try {
      const page = await newPage(context, NARROW);
      await page.setCookie({ name: "bp_lang", value: lang, url: E.BASE });
      await page.evaluateOnNewDocument((s) => localStorage.setItem("bp-text-size", s), size);
      await page.goto(E.BASE + "/bhajan/2", { waitUntil: "load", timeout: 60000 });
      await page.waitForSelector(tid("bhajan-sing"), { visible: true, timeout: 15000 });
      await page.evaluate(() => document.fonts.ready.then(() => true));
      seen[`${lang} ${size}`] = await page.evaluate(() => {
        const body = document.querySelector('[data-testid="detail-body"]');
        const row = document.querySelector('[data-testid="bhajan-sing"]').parentElement; // the four buttons at the bottom
        const buttons = [...row.children].map((b) => b.getBoundingClientRect());
        return {
          lang: document.documentElement.lang,
          size: document.documentElement.dataset.textSize,
          tooWide: body.scrollWidth - body.clientWidth,
          buttonsEnd: Math.round(buttons[buttons.length - 1].right),
          narrowest: Math.round(Math.min(...buttons.map((r) => r.width)))
        };
      });
    } catch (err) {
      seen[`${lang} ${size}`] = String((err && err.message) || err).slice(0, 200);
    } finally {
      await context.close().catch(() => {});
    }
  }
  record(
    "languages",
    "a bhajan's page fits a small phone in Gujarati, Hindi and English, with larger text too: nothing is cut off at its right",
    Object.entries(seen).every(([key, s]) => `${s.lang} ${s.size}` === key && s.tooWide <= 0 && s.buttonsEnd <= NARROW.width && s.narrowest >= 44),
    seen
  );
}

// Multilingual L9: a bhajan's words in Hindi script. In Hindi, Anjana Nanda Veeram's page (bhajan 2) shows its title
// and words in Devanagari, the Roman letters hidden; the switch shows the Roman letters, the page remembers it after a
// reload, and a second tap goes back. The Songbook finds the bhajan by a word of its Devanagari title.
async function bhajanLettersInHindi(browser) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await E.skipLaunchScreen(page);
    await page.setViewport(MOBILE);
    await page.setUserAgent(MOBILE_UA);
    await page.evaluateOnNewDocument(() => {
      try {
        localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
        localStorage.setItem("pwa-install-dismissed", String(Date.now()));
        localStorage.setItem("bp_notif_prompt_shown", "dismissed");
        localStorage.setItem("bp_language_asked", "1");
      } catch (_) {}
    });
    await page.setCookie({ name: "bp_lang", value: "hi", url: E.BASE });
    const state = () =>
      page.evaluate(() => {
        const script = document.querySelector('[data-letters="script"]');
        const roman = document.querySelector('[data-letters="roman"]');
        const toggle = document.querySelector('[data-testid="bhajan-letters"]');
        const shown = (el) => Boolean(el && !el.hidden && el.offsetParent);
        return {
          title: ((document.querySelector('[data-testid="bhajan-script-title"]') || {}).textContent || "").trim(),
          script: shown(script),
          roman: shown(roman),
          devanagari: /[\u0900-\u097F]/.test(script ? script.textContent : ""),
          pressed: toggle ? toggle.getAttribute("aria-pressed") : ""
        };
      });
    await page.goto(E.BASE + "/bhajan/2", { waitUntil: "load", timeout: 60000 });
    await page.waitForSelector(tid("bhajan-letters"), { visible: true, timeout: 15000 });
    const first = await state();
    await page.click(tid("bhajan-letters"));
    const tapped = await state();
    await page.reload({ waitUntil: "load", timeout: 60000 });
    await page.waitForSelector(tid("bhajan-letters"), { visible: true, timeout: 15000 });
    const reloaded = await state();
    await page.click(tid("bhajan-letters"));
    const back = await state();
    // the Songbook: a word of its Devanagari title finds it
    await page.goto(E.BASE + "/master-bank", { waitUntil: "load", timeout: 60000 });
    const search = await page.waitForSelector(tid("bank-search"), { visible: true, timeout: 15000 });
    await search.type("वीरम्");
    await page
      .waitForFunction(() => document.querySelector('[data-testid="bhajan-details-link"][href="/bhajan/2"]') && document.querySelector('[data-testid="bhajan-details-link"][href="/bhajan/2"]').offsetParent, { timeout: 8000 })
      .catch(() => null);
    const found = await page.evaluate(() => {
      const link = document.querySelector('[data-testid="bhajan-details-link"][href="/bhajan/2"]');
      return Boolean(link && link.offsetParent);
    });
    const seen = { first, tapped, reloaded, back, found };
    record(
      "languages",
      "a bhajan in Hindi: its title and words in Devanagari, the Roman letters a tap away and remembered; the Songbook finds it by a word of its Devanagari title",
      /[\u0900-\u097F]/.test(first.title) && first.script && first.devanagari && !first.roman && first.pressed === "false" &&
        tapped.roman && !tapped.script && tapped.pressed === "true" &&
        reloaded.roman && !reloaded.script && reloaded.pressed === "true" &&
        back.script && !back.roman && back.pressed === "false" && found,
      seen
    );
  } catch (err) {
    record("languages", "a bhajan in Hindi ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- welcome
// Redesign R2.1: a singer signs in on the welcome screen with the PIN pad, in a browser profile of its own (the
// other pages share a signed-in session). A wrong PIN first: the pad empties and says why; then the right one.
async function welcomeScreen(browser, data) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await E.skipLaunchScreen(page);
    await page.setViewport(MOBILE);
    await page.setUserAgent(MOBILE_UA);
    await page.evaluateOnNewDocument(() => {
      try {
        localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
        localStorage.setItem("pwa-install-dismissed", String(Date.now()));
        localStorage.setItem("bp_notif_prompt_shown", "dismissed");
        localStorage.setItem("bp_language_asked", "1");
      } catch (_) {}
    });
    await page.goto(E.BASE + "/singer/login", { waitUntil: "load", timeout: 60000 });
    const singerId = String(data.singerIds["Esha Mehta"]);
    await page.select(tid("signin-name"), singerId);
    await page.waitForSelector(tid("signin-pad"), { visible: true, timeout: 5000 });
    const tap = async (digits) => {
      for (const d of digits) {
        await page.click(tid("signin-pad", ` [data-digit="${d}"]`));
        await sleep(60);
      }
    };
    await tap("9999");
    await page.waitForSelector(tid("signin-alert"), { visible: true, timeout: 8000 }).catch(() => null);
    const refused = await page.evaluate(() => ({
      alert: (document.querySelector('[data-testid="signin-alert"]') || {}).textContent || "",
      dots: document.querySelectorAll('[data-testid="signin-pad"] .sd-pin__dot.is-filled').length,
      path: location.pathname
    }));
    await tap("1234");
    const moved = await page
      .waitForFunction(() => location.pathname !== "/singer/login", { timeout: 15000 })
      .then(() => true, () => false);
    await sleep(800);
    const after = await page.evaluate(() => ({
      path: location.pathname,
      initial: (document.getElementById("shellSingerPillInitial") || {}).textContent || ""
    }));
    record(
      "welcome",
      "a singer signs in on the welcome screen with the PIN pad (a wrong PIN first)",
      refused.alert.length > 0 && refused.dots === 0 && refused.path === "/singer/login" && moved && after.initial.trim() === "E",
      { refused, moved, after }
    );
  } catch (err) {
    record("welcome", "the welcome screen check ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- prompts
// Redesign R1.5: the install, reminders and what-is-new prompts are sheets, one a browser session at most, only on
// Home, never over a shared link. Each check opens a new tab (its own browser session). newPage's start-up script
// answers every prompt on each page load; the tab then leaves one unanswered, on its first load only.
async function promptChecks(browser) {
  const openDialogs = (page) => page.evaluate(() => [...document.querySelectorAll("dialog[open]")].map((d) => d.dataset.testid || d.id));
  const isOpen = (page, id, timeout) =>
    page
      .waitForFunction((t) => {
        const d = document.querySelector(`[data-testid="${t}"]`);
        return Boolean(d && d.open);
      }, { timeout }, id)
      .then(() => true, () => false);
  // owner: the browser, or a context of its own (a visitor, signed in as nobody).
  const tab = async (unanswered, owner = browser) => {
    const page = await newPage(owner, MOBILE);
    await page.evaluateOnNewDocument((key) => {
      try {
        if (location.protocol === "about:" || sessionStorage.getItem("e2e-unanswered")) return;
        sessionStorage.setItem("e2e-unanswered", "1");
        localStorage.removeItem(key);
      } catch (_) {}
    }, unanswered);
    return page;
  };
  const pages = [];
  let visitor = null;
  try {
    // What's New: on Home, alone; "Got it" closes it for good.
    let page = await tab("bp_whats_new_2026_12_new_look");
    pages.push(page);
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    const appeared = await isOpen(page, "prompt-whats-new", 8000);
    // Its heading has the focus: a screen reader starts there, and no button is picked out.
    const focus = await page.evaluate(() => document.activeElement && document.activeElement.id);
    await sleep(2500); // the reminders prompt would have asked by now
    const first = await openDialogs(page);
    await page.click(tid("prompt-whats-new-ok"));
    await sleep(500);
    const after = { open: await openDialogs(page), seen: await page.evaluate(() => localStorage.getItem("bp_whats_new_2026_12_new_look")) };
    await page.reload({ waitUntil: "load", timeout: 60000 });
    await sleep(2500);
    const again = await openDialogs(page);
    record(
      "prompts",
      "What's New opens on Home as a sheet, alone, and Got it closes it for good",
      appeared && focus === "whatsNewTitle" && first.join() === "prompt-whats-new" && after.open.length === 0 && after.seen === "true" &&
        again.length === 0,
      { appeared, focus, first, after, again }
    );

    // Never over a sheet that is open (the player here): a prompt that asks then does not get the session's turn, and
    // the turn stays free for later. (Every prompt is answered in this tab, so none asks by itself.)
    page = await newPage(browser, MOBILE);
    pages.push(page);
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    await sleep(1000);
    const overSheet = await page.evaluate(() => {
      const sheet = document.getElementById("sdPlayerSheet");
      window.BPUI.openSheet(sheet);
      const wasOpen = sheet.open;
      const whileOpen = window.BPInterstitial.claim("e2e");
      const turn = sessionStorage.getItem("bp_interstitial_shown");
      window.BPUI.closeSheet(sheet);
      const afterClose = window.BPInterstitial.claim("e2e");
      sessionStorage.removeItem("bp_interstitial_shown");
      return { wasOpen, whileOpen, turn, afterClose };
    });
    record(
      "prompts",
      "no prompt opens over a sheet that is open, and the session's turn stays free",
      overSheet.wasOpen && overSheet.whileOpen === false && overSheet.turn === null && overSheet.afterClose === true,
      overSheet
    );

    // Reminders, for the singer signed in (this browser): one tap, no name to pick or PIN (release plan S7c); Escape
    // counts as "Not now".
    page = await tab("bp_notif_prompt_shown");
    pages.push(page);
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    const quickAsked = await isOpen(page, "prompt-reminders", 12000);
    const quick = quickAsked
      ? await page.evaluate(() => {
          const button = document.getElementById("notifPromptEnableBtn");
          const field = document.getElementById("notifPromptSingerSelect").closest(".sd-field");
          return { text: button.textContent.trim(), ready: !button.disabled, nameHidden: Boolean(field && field.closest("[hidden]")) };
        })
      : null;
    await page.keyboard.press("Escape");
    await sleep(500);
    const quickAnswered = { open: await openDialogs(page), key: await page.evaluate(() => localStorage.getItem("bp_notif_prompt_shown")) };
    record(
      "prompts",
      "the reminders prompt offers the singer signed in one tap, with no name or PIN; Escape counts as Not now",
      Boolean(quickAsked && quick && /^Turn on reminders for \S/.test(quick.text) && quick.ready && quick.nameHidden && quickAnswered.open.length === 0 &&
        quickAnswered.key === "dismissed"),
      { quickAsked, quick, quickAnswered }
    );

    // Reminders, for a visitor (a browser of its own): a name opens the PIN part, the button waits for four numbers,
    // and Escape counts as "Not now".
    visitor = await browser.createBrowserContext();
    page = await tab("bp_notif_prompt_shown", visitor);
    pages.push(page);
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    const asked = await isOpen(page, "prompt-reminders", 12000);
    const pin = asked
      ? await page.evaluate(() => {
          const select = document.getElementById("notifPromptSingerSelect");
          const button = document.getElementById("notifPromptEnableBtn");
          const input = document.getElementById("notifPromptPinInput");
          const names = select.options.length - 1;
          const before = button.disabled;
          select.value = select.options[1] ? select.options[1].value : "";
          select.dispatchEvent(new Event("change"));
          const section = getComputedStyle(document.getElementById("notifPromptPinSection")).display !== "none";
          input.value = "12";
          input.dispatchEvent(new Event("input"));
          const waits = button.disabled;
          input.value = "1234";
          input.dispatchEvent(new Event("input"));
          return { names, before, section, label: document.getElementById("notifPromptPinLabel").textContent, waits, ready: !button.disabled };
        })
      : null;
    await page.keyboard.press("Escape");
    await sleep(500);
    const answered = { open: await openDialogs(page), key: await page.evaluate(() => localStorage.getItem("bp_notif_prompt_shown")) };
    record(
      "prompts",
      "the reminders prompt asks for a name, then the PIN; Escape counts as Not now",
      Boolean(asked && pin && pin.names > 0 && pin.before && pin.section && /^PIN for \S/.test(pin.label) && pin.waits && pin.ready &&
        answered.open.length === 0 && answered.key === "dismissed"),
      { asked, pin, answered }
    );

    // The bell names its count, and opens the notifications as a sheet: its list (or "Nothing new"); Escape closes it,
    // the focus goes back to the bell.
    page = await newPage(browser, MOBILE);
    pages.push(page);
    await page.goto(E.BASE + "/", { waitUntil: "load", timeout: 60000 });
    // Its name says the number its badge shows ("Notifications, 1 new"): what is seen is what is read.
    await page.waitForFunction(() => !document.getElementById("shellNotifBadge").hidden, { timeout: 6000 }).catch(() => {});
    const named = await page.evaluate(() => {
      const badge = document.getElementById("shellNotifBadge");
      const label = document.querySelector('[data-testid="header-notifications"]').getAttribute("aria-label");
      return { label, badge: badge.hidden ? null : badge.textContent, ok: badge.hidden ? label === "Notifications" : label === `Notifications, ${badge.textContent} new` };
    });
    await page.click(tid("header-notifications"));
    const bellOpen = await isOpen(page, "notifications-sheet", 5000);
    await page
      .waitForFunction(() => document.getElementById("notifPanelBody").getAttribute("aria-busy") === "false", { timeout: 8000 })
      .catch(() => {});
    const listed = await page.evaluate(() => ({
      rows: document.querySelectorAll("#notifPanelBody .sd-notif").length,
      empty: Boolean(document.querySelector("#notifPanelBody .sd-empty")),
      focus: document.activeElement && document.activeElement.id
    }));
    await page.keyboard.press("Escape");
    await sleep(400);
    const bellAfter = await page.evaluate(() => ({
      open: document.getElementById("notifPanel").open,
      focus: document.activeElement && document.activeElement.getAttribute("data-testid")
    }));
    record(
      "bell",
      "the bell says its count and opens the notifications as a sheet; Escape closes it, the focus goes back to the bell",
      named.ok && bellOpen && (listed.rows > 0 || listed.empty) && listed.focus === "notifPanelTitle" && !bellAfter.open &&
        bellAfter.focus === "header-notifications",
      { named, bellOpen, listed, bellAfter }
    );

    // A shared link (not Home) asks nothing.
    page = await tab("bp_whats_new_2026_12_new_look");
    pages.push(page);
    await page.goto(E.BASE + "/plan-view", { waitUntil: "load", timeout: 60000 });
    await sleep(2500);
    const onLink = await openDialogs(page);
    record("prompts", "a shared link (the Live Plan) opens with no prompt over it", onLink.length === 0, onLink);
  } catch (err) {
    record("prompts", "the prompt checks ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    // The other pages' start-up script answers the prompts again on their next load; none is left unanswered now.
    const last = pages[pages.length - 1];
    if (last) {
      await last
        .evaluate(() => {
          localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
          localStorage.setItem("bp_notif_prompt_shown", "dismissed");
          localStorage.setItem("bp_language_asked", "1");
        })
        .catch(() => {});
    }
    for (const page of pages) await page.close().catch(() => {});
    if (visitor) await visitor.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- design
// Redesign R0.4: the style guide's components work without a mouse. Signed in as the super admin (the
// browser's pages share the session).
async function designGuide(browser) {
  const page = await newPage(browser, MOBILE);
  const state = (fn) => page.evaluate(fn);
  try {
    await page.goto(E.BASE + "/admin/design?theme=day", { waitUntil: "load", timeout: 60000 });
    await page.waitForNetworkIdle({ idleTime: 300, timeout: 8000 }).catch(() => {});
    const overflow = await state(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    record("design", "the style guide fits a 390 px phone", overflow <= 0, { overflow });

    await page.focus('[data-target="day-sheet"]');
    await page.keyboard.press("Enter");
    await sleep(400);
    const opened = await state(() => {
      const d = document.getElementById("day-sheet");
      return d.open && d.contains(document.activeElement);
    });
    await page.keyboard.press("Escape");
    await sleep(300);
    const closed = await state(
      () => !document.getElementById("day-sheet").open && document.activeElement.getAttribute("data-target") === "day-sheet"
    );
    record("design", "a sheet opens with Enter and closes with Escape, focus back on its button", opened && closed, { opened, closed });

    await page.focus(".sd-dial .sd-dial__range");
    await page.keyboard.press("ArrowRight");
    const dial = await state(() => document.querySelector(".sd-dial .sd-dial__range").getAttribute("aria-valuetext"));
    record("design", "the pitch dial steps with the arrow keys and says the scale", dial === "Scale 5.5, G#", dial);

    for (const digit of ["1", "2", "3"]) await page.click(`.sd-guide__pin [data-digit="${digit}"]`);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("7");
    const pin = await state(() => ({
      value: document.querySelector(".sd-guide__pin [data-pin-value]").value,
      dots: document.querySelectorAll(".sd-guide__pin .sd-pin__dot.is-filled").length
    }));
    record("design", "the PIN pad fills from taps and keys", pin.value === "127" && pin.dots === 3, pin);

    const row = () =>
      state(() => {
        const r = document.querySelector('[data-action="row-more"]').closest(".sd-row");
        return { open: r.classList.contains("is-open"), shown: !r.querySelector(".sd-row__actions").hidden };
      });
    await page.click('[data-action="row-more"]');
    await sleep(300);
    const byButton = await row();
    await page.keyboard.press("Escape");
    await sleep(400);
    const shut = await row();
    record("design", "a swipe row opens by its More button and closes with Escape", byButton.open && byButton.shown && !shut.open && !shut.shown, { byButton, shut });

    const start = await state(() => {
      const main = document.querySelector('[data-action="row-more"]').closest(".sd-row").querySelector(".sd-row__main");
      main.scrollIntoView({ block: "center" });
      const r = main.getBoundingClientRect();
      return { x: r.x + r.width * 0.6, y: r.y + r.height / 2 };
    });
    const cdp = await page.target().createCDPSession();
    const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
    await touch("touchStart", start.x, start.y);
    for (let i = 1; i <= 10; i++) {
      await touch("touchMove", start.x - i * 18, start.y);
      await sleep(16);
    }
    await touch("touchEnd");
    await sleep(400);
    const swiped = await row();
    record("design", "a left swipe shows a row's actions", swiped.open && swiped.shown, swiped);

    await page.click('label[for="sdThemeNight"]');
    const night = await state(() => document.documentElement.getAttribute("data-theme"));
    await page.click('label[for="sdThemeAuto"]');
    const auto = await state(() => [document.documentElement.getAttribute("data-theme-mode"), localStorage.getItem("bp-theme-choice")]);
    record("design", "the testing-only theme switch sets Night, then back to Auto", night === "dark" && auto[0] === "auto" && auto[1] === null, { night, auto });
  } catch (err) {
    record("design", "the style guide checks ran", false, String((err && err.message) || err).slice(0, 300));
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- main
(async () => {
  const chrome = E.findChrome();
  if (!chrome) {
    console.error("No Chrome or Edge found: set E2E_CHROME to the browser's executable.");
    process.exit(2);
  }
  console.log(`smoke test: app ${E.BASE}, data ${E.RUN}, browser ${chrome}`);
  // The first start creates the database; the data is seeded while the app is stopped (the app
  // caches singers and the catalogue), then the app starts again on the seeded database.
  await server.stop(await server.start());
  const data = await server.seed();
  const { dates } = data;
  const app = await server.start({ fresh: false });
  console.log(`app ready after ${app.bootMs} ms`);
  const profiles = [];
  const launch = (extraArgs = []) => {
    const userDataDir = fs.mkdtempSync(path.join(E.RUN, "chrome-"));
    profiles.push(userDataDir);
    return puppeteer.launch({
      executablePath: chrome,
      headless: true,
      userDataDir,
      protocolTimeout: 180000,
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        "--mute-audio",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--host-resolver-rules=MAP *.r2.cloudflarestorage.com 127.0.0.1:9, MAP pub-e2e.example 127.0.0.1:9",
        ...extraArgs
      ]
    });
  };
  let browser;
  try {
    browser = await launch();
    await stallProbe(browser);

    const visitor = await newPage(browser, DESKTOP);
    let eventStreams = 0;
    visitor.on("request", (r) => {
      if (r.url().includes("/api/live-stream/events")) eventStreams++;
    });
    const pages = routes(data);
    await crawl(visitor, "public", pages.public);
    // Q1: an event stream only while a stream is live (none is during the smoke test).
    record("stall", "no live-stream event stream is opened while nothing is live", eventStreams === 0, { requests: eventStreams });
    await visitor.close();

    await headerFits(browser);
    await tabTaps(browser);
    await fontsAndWarmLoad(browser);

    const { page: singerPage, sessionDate } = await singerJourney(browser, data);
    await crawl(singerPage, "singer", pages.singer);
    await singerPage.goto(E.BASE + "/submit-form", { waitUntil: "load" });

    const adminPage = await newPage(browser, DESKTOP);
    record("admin", "login", await adminLogin(adminPage), adminPage.url());
    const adminRoutes = [...pages.admin];
    // The studio page connects to the local audio bridge; never touch a real one.
    if (await portOpen(BRIDGE_PORT)) record("crawl", `admin ${pages.studio} skipped: a real audio bridge is running`, true);
    else adminRoutes.push(pages.studio);
    await crawl(adminPage, "admin", adminRoutes);
    await adminDock(browser, adminPage);
    await analyticsChecks(browser, adminPage);
    await veilChecks(browser);
    await recordingChecks(browser);
    await bhajanPageChecks(browser);
    await phoneReports(browser, data);
    await designGuide(browser);
    await dockChecks(browser);
    await promptChecks(browser);
    await languageChecks(browser);
    await markInGujarati(browser, data);
    await songbookInHindi(browser, data);
    await bhajanLettersInHindi(browser);
    await bhajanFitsSmallPhones(browser);
    await crawlInLanguages(browser, data);
    await welcomeScreen(browser, data);
    await homeChecks(browser);
    await launchScreen(browser);
    await offlineChecks(browser, data);
    await liveStream(browser, adminPage);
    // (Before the journey, which ends by signing out.)
    await diwaliJourney(adminPage);
    await awayByName(adminPage, data);
    await sessionConsole(adminPage, sessionDate || dates.next);
    await adminJourney(adminPage, singerPage, sessionDate || dates.next);
  } catch (err) {
    record("smoke", "the run finished", false, String((err && err.stack) || err).slice(0, 600));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await server.stop(app);
    for (const dir of profiles) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }

  const count = (s) => checks.filter((c) => c.status === s).length;
  fs.writeFileSync(path.join(E.RUN, "smoke-report.json"), JSON.stringify(checks, null, 1));
  console.log(`\n${count("PASS")} passed, ${count("KNOWN")} known issues, ${count("FAIL")} failed. Report: ${path.join(E.RUN, "smoke-report.json")}`);
  process.exit(count("FAIL") ? 1 : 0);
})();
