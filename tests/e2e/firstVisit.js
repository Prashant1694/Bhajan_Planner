// The first visit (tests/e2e/production.js runs it): on a phone the install card follows the language in the same visit,
// before "What is new"; Home's strip and the rail offer the app until it is installed (the user, 2026-12-26: on the new
// address the card never came up and there was no option to find). Every visitor is new: a browser context of its own.
// Chrome sends no install event in such a context, so the ones here are sent by the test (public/js/pwa.js cannot tell).
const puppeteer = require("puppeteer-core");
const E = require("./env");

const PHONE = { width: 360, height: 740, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const COMPUTER = { width: 1366, height: 768 };
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const DAY = 24 * 60 * 60 * 1000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// stored: what the device kept from an earlier visit. installed: the page runs as the installed app, in an app window of
// its own (Chrome says display-mode: standalone there; it cannot be emulated in a tab).
async function visitor(browser, { view = PHONE, ua = ANDROID, stored = {}, installed = false, at = "/" } = {}) {
  const app = installed && (await puppeteer.launch({ executablePath: E.findChrome(), headless: true, args: ["--no-first-run", "--mute-audio", `--app=${E.BASE}/healthz`] }));
  const context = app || (await browser.createBrowserContext());
  const page = app ? (await app.pages())[0] : await context.newPage();
  // Many tabs side by side: each counts as the one in front, or its sheets would not animate.
  await (await page.createCDPSession()).send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.setViewport(view);
  if (ua) await page.setUserAgent(ua);
  await E.skipLaunchScreen(page);
  await page.goto(E.BASE + "/healthz");
  await page.evaluate((kept) => Object.entries(kept).forEach(([k, v]) => localStorage.setItem(k, v)), stored);
  await page.goto(E.BASE + at, { waitUntil: "load", timeout: 60000 });
  return { page, close: () => context.close().catch(() => {}) };
}

const opened = (page, id, timeout = 9000) =>
  page.waitForFunction((t) => Boolean((document.querySelector(`dialog[data-testid="${t}"]`) || {}).open), { timeout }, id).then(() => true, () => false);

// The browser says it can install the app; answer: what the person then tells it.
const browserIsReady = (page, answer = "accepted") =>
  page.evaluate((outcome) => {
    const e = new Event("beforeinstallprompt", { cancelable: true });
    e.prompt = () => {
      window.__asked = (window.__asked || 0) + 1;
    };
    e.userChoice = Promise.resolve({ outcome });
    window.dispatchEvent(e);
  }, answer);

const look = (page) =>
  page.evaluate(() => {
    const seen = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden" && r.width > 0 && r.height > 0;
    };
    const strip = document.querySelector('[data-testid="home-install"]');
    return {
      open: [...document.querySelectorAll("dialog[open]")].map((d) => d.dataset.testid || d.id).join(),
      button: seen(document.getElementById("pwaBtnInstall")),
      steps: seen(document.getElementById("pwaManualInstructions")),
      share: seen(document.getElementById("pwaIosInstructions")),
      title: (document.getElementById("pwaInstallTitle") || {}).textContent,
      lang: document.documentElement.lang,
      strip: seen(strip),
      stripEnds: strip ? Math.round(strip.getBoundingClientRect().bottom + scrollY) : 0,
      rail: seen(document.querySelector('[data-testid="rail-install"]')),
      standalone: matchMedia("(display-mode: standalone)").matches,
      asked: window.__asked || 0,
      wide: document.documentElement.scrollWidth - innerWidth
    };
  });

const CHOSEN = { bp_language_asked: "1" };
const SEEN = { ...CHOSEN, bp_whats_new_2026_12_new_look: "true", bp_notif_prompt_shown: "dismissed" };

const CHECKS = {
  "a phone's first visit: the language, then the install card at once; its button asks the browser": async (browser) => {
    const { page, close } = await visitor(browser);
    const language = await opened(page, "prompt-language");
    await browserIsReady(page);
    await wait(1500);
    const first = await look(page);
    await page.click('[data-testid="prompt-language-en"]');
    const card = await opened(page, "prompt-install", 3000);
    await wait(500);
    const then = await look(page);
    await page.click("#pwaBtnInstall");
    await wait(600);
    const after = await look(page);
    await close();
    return [language && first.open === "prompt-language" && card && then.open === "prompt-install" && then.button && !then.steps && !then.share && after.asked === 1 && after.open === "", { language, first, card, then, after }];
  },

  "a phone's first visit in Hindi: the page opens again, and the card follows in Hindi": async (browser) => {
    const { page, close } = await visitor(browser);
    await opened(page, "prompt-language");
    await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 30000 }), page.click('[data-testid="prompt-language-hi"]')]);
    await browserIsReady(page);
    const card = await opened(page, "prompt-install");
    const s = await look(page);
    await close();
    return [card && s.open === "prompt-install" && s.lang === "hi" && /[\u0900-\u097f]/.test(s.title), s];
  },

  "an iPhone's first visit: the card tells how with Share, and has no button that does nothing": async (browser) => {
    const { page, close } = await visitor(browser, { ua: IPHONE });
    await opened(page, "prompt-language");
    await page.click('[data-testid="prompt-language-en"]');
    const card = await opened(page, "prompt-install", 3000);
    await wait(400);
    const s = await look(page);
    await close();
    return [card && s.share && !s.button && !s.steps, s];
  },

  "a browser that is not ready: the card comes with the steps, and the button takes their place when it is": async (browser) => {
    const { page, close } = await visitor(browser, { stored: CHOSEN });
    const card = await opened(page, "prompt-install");
    await wait(400);
    const before = await look(page);
    await browserIsReady(page);
    await wait(200);
    const ready = await look(page);
    await close();
    return [card && before.steps && !before.button && ready.button && !ready.steps, { before, ready }];
  },

  "a phone that has not seen What is new either: the install card goes first, alone, and Not now keeps it away": async (browser) => {
    const { page, close } = await visitor(browser, { stored: CHOSEN });
    await browserIsReady(page);
    const card = await opened(page, "prompt-install");
    await wait(1200);
    const first = await look(page);
    await page.click("#pwaBtnDismiss");
    await wait(600);
    const closed = await look(page);
    await page.reload({ waitUntil: "load" });
    await browserIsReady(page);
    await wait(3200);
    const same = await look(page);
    // Another visit: the browser was closed in between (a new session), so the turn is free again.
    await page.evaluate(() => sessionStorage.clear());
    await page.reload({ waitUntil: "load" });
    const news = await opened(page, "prompt-whats-new");
    await close();
    return [card && first.open === "prompt-install" && closed.open === "" && closed.strip && same.open === "" && same.strip && news, { first, closed, same, news }];
  },

  "after a week the card asks once more": async (browser) => {
    const { page, close } = await visitor(browser, { stored: { ...SEEN, "pwa-install-dismissed": String(Date.now() - 8 * DAY) } });
    await browserIsReady(page);
    const card = await opened(page, "prompt-install");
    await close();
    return [card, { card }];
  },

  "Home on a phone: the install strip is first, on the first screen; a tap asks the browser, and it goes once installed": async (browser) => {
    const { page, close } = await visitor(browser, { stored: { ...SEEN, "pwa-install-dismissed": String(Date.now()) } });
    const s = await look(page);
    // Where the browser is not ready, a tap opens the card with the steps.
    await page.click('[data-testid="home-install"] button');
    const steps = await opened(page, "prompt-install", 3000);
    await wait(500);
    await page.click("#pwaBtnDismiss");
    await wait(500);
    await browserIsReady(page);
    await page.click('[data-testid="home-install"] button');
    await wait(400);
    const asked = await look(page);
    await page.evaluate(() => window.dispatchEvent(new Event("appinstalled")));
    const gone = await look(page);
    await page.reload({ waitUntil: "load" });
    const later = await look(page);
    // Removed from the phone: the browser offers it again, and so does Home.
    await browserIsReady(page);
    const back = await look(page);
    await close();
    return [s.strip && !s.rail && s.stripEnds < 240 && s.wide <= 0 && steps && asked.asked === 1 && asked.open === "" && !gone.strip && !later.strip && back.strip, { s, steps, asked, gone, later, back }];
  },

  "a computer: no card by itself; the side menu has Install the app, and it asks the browser": async (browser) => {
    const { page, close } = await visitor(browser, { view: COMPUTER, ua: null, stored: SEEN });
    await browserIsReady(page);
    await wait(3000);
    const s = await look(page);
    await page.click('[data-testid="rail-install"]');
    await wait(400);
    const asked = await look(page);
    // The option works on every page of the app, not only on Home.
    await page.goto(E.BASE + "/master-bank", { waitUntil: "load" });
    await browserIsReady(page);
    await page.click('[data-testid="rail-install"]');
    await wait(400);
    const onSongbook = await look(page);
    await close();
    return [s.open === "" && s.rail && !s.strip && asked.asked === 1 && onSongbook.asked === 1, { s, asked, onSongbook }];
  },

  "the installed app: no card, no strip, no option in the side menu": async (browser) => {
    const phone = await visitor(browser, { installed: true, stored: SEEN });
    const computer = await visitor(browser, { installed: true, stored: SEEN, view: COMPUTER, ua: null });
    await wait(3200);
    const s = await look(phone.page);
    const c = await look(computer.page);
    await phone.close();
    await computer.close();
    return [s.standalone && c.standalone && s.open === "" && !s.strip && c.open === "" && !c.rail, { s, c }];
  },

  "a link to a page other than Home opens with nothing over it": async (browser) => {
    const { page, close } = await visitor(browser, { at: "/plan-view" });
    await browserIsReady(page);
    await wait(3000);
    const s = await look(page);
    await close();
    return [s.open === "", s];
  }
};

// The visitors come at the same time, five at once.
async function firstVisit(browser, record) {
  const queue = Object.entries(CHECKS);
  const worker = async () => {
    for (let next; (next = queue.shift()); ) {
      const [name, check] = next;
      try {
        const [ok, detail] = await check(browser);
        record(`first visit: ${name}`, ok, detail);
      } catch (err) {
        record(`first visit: ${name}`, false, String((err && err.message) || err).slice(0, 300));
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
}

module.exports = { firstVisit };
