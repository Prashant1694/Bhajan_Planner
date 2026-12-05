// Speed budgets (npm run perf; redesign R6.3). Starts the isolated app like the smoke test and loads the main pages
// as a mid-range Android phone over slow 4G would (Lighthouse's numbers: 1.6 Mbps down, 750 kbps up, 150 ms round
// trip; the processor slowed 4x), first as a first visit (no cache, no service worker), then as a return visit (a new
// tab once the service worker has the files). For each it reports Largest Contentful Paint, the layout shift, and the
// CSS, JS, fonts and images sent, and fails when a page is over its budget:
//   first visit: LCP at most 2.5 s (Google's "good"), layout shift at most 0.1, CSS at most 60 KB and JS at most
//   120 KB sent (compressed); return visit: LCP at most 1 s, nothing versioned sent again.
// The numbers depend on the computer it runs on (the slowdown is relative): use it to compare before and after a
// change, and check a real low-end phone now and then. Not part of `npm test` or CI.
//   npm run perf                  every page
//   npm run perf -- --route plan  only the pages whose path has "plan"
const fs = require("fs");
const path = require("path");
const E = require("./env");
const server = require("./server");

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";
const SLOW_4G = { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 };
const BUDGET = { lcp: 2500, cls: 0.1, css: 60 * 1024, js: 120 * 1024, warmLcp: 1000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pages(data) {
  return [
    { name: "Home", route: "/" },
    { name: "Mark", route: "/submit-form" },
    { name: "Live Plan", route: "/plan-view" },
    { name: "Songbook", route: "/master-bank" },
    { name: "A bhajan", route: `/bhajan/${data.bhajanId}` },
    // The admins' sign-in shows the old welcome splash once a session (its photo is the largest paint): 3 s for now
    // (plan question 6).
    { name: "Admin sign-in", route: "/admin-login", lcp: 3000 }
  ];
}

async function measure(page, url) {
  const client = await page.target().createCDPSession();
  await client.send("Network.enable");
  await client.send("Network.emulateNetworkConditions", SLOW_4G);
  await client.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await page.evaluateOnNewDocument(() => {
    window.__perf = { lcp: 0, lcpEl: "", cls: 0, shifts: [] };
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__perf.lcp = e.startTime;
          const n = e.element;
          window.__perf.lcpEl = n ? `${n.nodeName.toLowerCase()}.${String(n.className || "").split(" ")[0]}` : "";
        }
      }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.hadRecentInput) continue;
          window.__perf.cls += e.value;
          const what = (e.sources || []).map((s) => (s.node ? `${s.node.nodeName.toLowerCase()}.${String(s.node.className || "").split(" ")[0]}` : "?"));
          window.__perf.shifts.push(`${e.value.toFixed(3)} ${what.join(",")}`);
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch (_) {}
  });
  await page.goto(url, { waitUntil: "load", timeout: 120000 });
  await sleep(2500);
  const result = await page.evaluate(() => {
    const res = performance.getEntriesByType("resource");
    const sent = (re) => res.filter((x) => re.test(x.name)).reduce((a, x) => a + (x.transferSize || 0), 0);
    return {
      lcp: Math.round(window.__perf.lcp),
      lcpEl: window.__perf.lcpEl,
      cls: Number(window.__perf.cls.toFixed(4)),
      shifts: window.__perf.shifts.slice(0, 3),
      css: sent(/\.css(\?|$)/),
      js: sent(/\.js(\?|$)/),
      fonts: sent(/\.woff2(\?|$)/),
      images: sent(/\.(webp|avif|png|jpe?g|svg)(\?|$)/)
    };
  });
  await client.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  await client.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  return result;
}

async function newPhonePage(context) {
  const page = await context.newPage();
  await E.skipLaunchScreen(page);
  await page.setViewport(PHONE);
  await page.setUserAgent(MOBILE_UA);
  await page.evaluateOnNewDocument(() => {
    try {
      localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
      localStorage.setItem("pwa-install-dismissed", String(Date.now()));
      localStorage.setItem("bp_notif_prompt_shown", "dismissed");
      localStorage.setItem("bp_language_asked", "1");
    } catch (_) {}
  });
  return page;
}

const kb = (n) => `${Math.round(n / 1024)} KB`;

(async () => {
  let puppeteer;
  try {
    puppeteer = require("puppeteer-core");
  } catch (_) {
    throw new Error("puppeteer-core is not installed: run `npm install` (it is a dev dependency).");
  }
  const chrome = E.findChrome();
  if (!chrome) throw new Error("No Chrome or Edge found: set E2E_CHROME to the browser's executable.");
  await server.stop(await server.start());
  const data = await server.seed();
  const app = await server.start({ fresh: false });
  const profile = fs.mkdtempSync(path.join(E.RUN, "chrome-"));
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile, args: ["--no-first-run", "--mute-audio"] });
  const list = pages(data).filter((p) => !arg("route") || p.route.includes(arg("route")));
  const over = [];
  const rows = [];
  try {
    // The server compiles each page's template on its first request: warm it up first, unthrottled.
    const warmup = await browser.createBrowserContext();
    const w = await warmup.newPage();
    await E.skipLaunchScreen(w);
    for (const p of list) await w.goto(E.BASE + p.route, { waitUntil: "load" }).catch(() => {});
    await warmup.close();

    for (const p of list) {
      const context = await browser.createBrowserContext();
      const page = await newPhonePage(context);
      const cold = await measure(page, E.BASE + p.route);
      await page.evaluate(() => navigator.serviceWorker && navigator.serviceWorker.ready).catch(() => {});
      await sleep(1500);
      await page.reload({ waitUntil: "load" }); // the worker fills its cache with what the precache lacks
      await sleep(1500);
      const warm = await measure(await newPhonePage(context), E.BASE + p.route);
      await context.close();
      rows.push({ name: p.name, route: p.route, cold, warm });
      const lcpBudget = p.lcp || BUDGET.lcp;
      if (cold.lcp > lcpBudget) over.push(`${p.name}: first-visit LCP ${cold.lcp} ms > ${lcpBudget} ms`);
      if (cold.cls > BUDGET.cls) over.push(`${p.name}: layout shift ${cold.cls} > ${BUDGET.cls}`);
      if (cold.css > BUDGET.css) over.push(`${p.name}: CSS sent ${kb(cold.css)} > ${kb(BUDGET.css)}`);
      if (cold.js > BUDGET.js) over.push(`${p.name}: JS sent ${kb(cold.js)} > ${kb(BUDGET.js)}`);
      if (warm.lcp > BUDGET.warmLcp) over.push(`${p.name}: return-visit LCP ${warm.lcp} ms > ${BUDGET.warmLcp} ms`);
      if (warm.css + warm.js > 0) over.push(`${p.name}: a return visit sent ${kb(warm.css + warm.js)} of CSS and JS again`);
      process.stdout.write(
        `${p.name.padEnd(14)} first visit: LCP ${cold.lcp} ms (${cold.lcpEl}), shift ${cold.cls}, CSS ${kb(cold.css)}, JS ${kb(cold.js)}, ` +
          `fonts ${kb(cold.fonts)}, images ${kb(cold.images)} | return visit: LCP ${warm.lcp} ms\n`
      );
      if (cold.shifts.length) process.stdout.write(`${"".padEnd(15)}shifts: ${cold.shifts.join(" | ")}\n`);
    }
  } finally {
    await browser.close().catch(() => {});
    await server.stop(app);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
  fs.writeFileSync(path.join(E.RUN, "perf-report.json"), JSON.stringify({ budget: BUDGET, rows, over }, null, 1));
  if (over.length) {
    process.stdout.write(`\nOver budget:\n  ${over.join("\n  ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`\nEvery page within its budget. Report: ${path.join(E.RUN, "perf-report.json")}\n`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
