// Visual and accessibility baseline (npm run visual; redesign R0.7). Starts the isolated app like the smoke test and,
// for every page of the crawl (tests/e2e/routes.js: visitor, singer and admin pages), takes a screenshot at phone
// and desktop width, by day and by night, and scans the page for accessibility problems (axe-core, WCAG 2.2 A/AA)
// in both modes.
//   npm run visual -- --label before-r1        shots and scan into <E2E_RUN>/visual/before-r1/
//   npm run visual -- --label after-r1 --compare <E2E_RUN>/visual/before-r1
//   npm run visual -- --compare <dir> --against <dir>     compare two saved runs without starting the app
//   --only public|singer|admin, --route <part of a path>, --width phone|desktop: a smaller run
//   --lang hi|gu|en: the pages in that language (the device's choice, the bp_lang cookie; multilingual module L10)
// Writes shots/<who>__<page>__<phone|desktop>__<day|night>.png and axe.json; with --compare also report.html (each
// screenshot beside the earlier one, with the share of pixels that changed) and compare.json. text.json (L10), at
// phone width: the page's language, any phrase key shown as text instead of its words, and the text cut off by its
// box (an ellipsis or a clipped box), to compare one language's run with another's.
// The mode is forced for both kinds of page: today's pages follow the system setting or a stored "bp-theme"; the
// redesigned ones read the session's choice (what ?theme= sets). Animations are stopped, and the window is made as
// tall as the page (up to 12,000 px), so a shot shows all of it, also where the page scrolls inside a pane. Not part
// of `npm test`, CI or the smoke test; nothing fails the run except an error, because today's app is the baseline the
// redesign is measured against.
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const E = require("./env");
const server = require("./server");
const { routes } = require("./routes");

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const VIEWPORTS = {
  phone: { width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 }
};
const MODES = { day: "light", night: "dark" };
const MAX_HEIGHT = 12000;
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";
const STILL = "*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition:none!important;caret-color:transparent!important}";

const BRIDGE_PORT = 17940;
const LANG = arg("lang");
if (LANG && !["en", "hi", "gu"].includes(LANG)) throw new Error(`--lang ${LANG}: en, hi or gu`);
// The phrase keys, to find one shown as text where its words should be (tests/e2e/textScan.js).
const { phraseKeys, textScan } = require("./textScan");
const KEYS = phraseKeys();

const slug = (route) => route.replace(/^\//, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "home";

// The studio page connects to the local audio bridge: it is visited only when no real one is running.
function portOpen(port) {
  return new Promise((resolve) => {
    const socket = require("net").connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
    socket.setTimeout(1000, () => (socket.destroy(), resolve(false)));
  });
}

// How tall the window must be to show the whole page without scrolling: the document's height, or, where the page
// scrolls inside a box (today's app shell scrolls inside its tab pane), that box's content plus everything around it.
function neededHeight() {
  let need = document.scrollingElement ? document.scrollingElement.scrollHeight : 0;
  for (const el of document.querySelectorAll("body *")) {
    const style = getComputedStyle(el);
    if (!/(auto|scroll)/.test(style.overflowY) || el.clientHeight < 200 || el.scrollHeight <= el.clientHeight + 4) continue;
    const box = el.getBoundingClientRect();
    if (box.width < innerWidth / 2 || style.visibility === "hidden") continue;
    need = Math.max(need, Math.ceil(el.scrollHeight + (innerHeight - el.clientHeight)));
  }
  return need;
}

async function signIn(context, who, data) {
  const page = await context.newPage();
  await E.skipLaunchScreen(page);
  if (who === "singer") {
    await page.goto(E.BASE + "/singer/login", { waitUntil: "load" });
    const status = await page.evaluate(async (body) => {
      const r = await fetch("/api/singer/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return r.status;
    }, { singer_id: data.singerIds["Bhavesh Patel"], pin: E.SINGER_PIN, confirm_pin: E.SINGER_PIN });
    if (status !== 200) throw new Error(`singer sign-in answered ${status}`);
  } else if (who === "admin") {
    await page.goto(E.BASE + "/admin-login", { waitUntil: "load" });
    await page.type('input[name="username"]', E.SUPER_ADMIN.username);
    await page.type('input[name="password"]', E.SUPER_ADMIN.password);
    await Promise.all([page.waitForNavigation({ waitUntil: "load", timeout: 60000 }), page.keyboard.press("Enter")]);
    if (!/\/admin/.test(page.url())) throw new Error("admin sign-in failed");
  }
  await page.close();
}

async function preparePage(context, viewportName, mode) {
  const page = await context.newPage();
  await E.skipLaunchScreen(page);
  const viewport = VIEWPORTS[viewportName];
  await page.setViewport(viewport);
  if (viewport.isMobile) await page.setUserAgent(MOBILE_UA);
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: MODES[mode] }]);
  await page.evaluateOnNewDocument((m, old) => {
    try {
      sessionStorage.setItem("bp-theme-session", m);
      localStorage.setItem("bp-theme", old);
      localStorage.setItem("bp-theme-v2", "1");
      localStorage.setItem("bp_whats_new_2026_12_new_look", "true");
      localStorage.setItem("pwa-install-dismissed", String(Date.now()));
      localStorage.setItem("bp_notif_prompt_shown", "dismissed");
      localStorage.setItem("bp_language_asked", "1");
    } catch (_) {}
  }, mode, MODES[mode]);
  page.on("dialog", (d) => d.dismiss().catch(() => {}));
  if (LANG) await page.setCookie({ name: "bp_lang", value: LANG, url: E.BASE });
  return page;
}

async function shootRun(out) {
  let puppeteer;
  try {
    puppeteer = require("puppeteer-core");
  } catch (_) {
    throw new Error("puppeteer-core is not installed: run `npm install` (it is a dev dependency).");
  }
  const axeSource = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
  const chrome = E.findChrome();
  if (!chrome) throw new Error("No Chrome or Edge found: set E2E_CHROME to the browser's executable.");

  await server.stop(await server.start());
  const data = await server.seed();
  const app = await server.start({ fresh: false });
  const profile = fs.mkdtempSync(path.join(E.RUN, "chrome-"));
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    userDataDir: profile,
    protocolTimeout: 180000,
    args: [
      "--no-first-run",
      "--no-default-browser-check",
      "--mute-audio",
      "--hide-scrollbars",
      "--host-resolver-rules=MAP *.r2.cloudflarestorage.com 127.0.0.1:9, MAP pub-e2e.example 127.0.0.1:9"
    ]
  });
  const pages = routes(data);
  if (await portOpen(BRIDGE_PORT)) console.log(`${pages.studio} skipped: a real audio bridge is running`);
  else pages.admin.push(pages.studio);
  const groups = ["public", "singer", "admin"].filter((g) => !arg("only") || arg("only") === g);
  const widths = Object.keys(VIEWPORTS).filter((w) => !arg("width") || arg("width") === w);
  // A smaller run into the same folder (--only, --route) adds to the scans already there.
  let axe = {};
  try {
    axe = JSON.parse(fs.readFileSync(path.join(out, "axe.json"), "utf8"));
  } catch (_) {}
  let text = {};
  try {
    text = JSON.parse(fs.readFileSync(path.join(out, "text.json"), "utf8"));
  } catch (_) {}
  const shots = path.join(out, "shots");
  fs.mkdirSync(shots, { recursive: true });
  let count = 0;
  try {
    for (const who of groups) {
      const list = pages[who]
        .map((e) => (typeof e === "string" ? { route: e } : e))
        .filter((e) => !arg("route") || e.route.includes(arg("route")));
      for (const mode of Object.keys(MODES)) {
        const context = await browser.createBrowserContext();
        await signIn(context, who, data);
        for (const width of widths) {
          const page = await preparePage(context, width, mode);
          for (const { route, name: pageName } of list) {
            const name = `${who}__${pageName || slug(route)}__${width}__${mode}`;
            try {
              await page.goto(E.BASE + route, { waitUntil: "load", timeout: 60000 });
              await page.waitForNetworkIdle({ idleTime: 500, timeout: 8000, concurrency: 1 }).catch(() => {});
              await page.evaluate(() => document.fonts && document.fonts.ready);
              await page.addStyleTag({ content: STILL });
              if (width === "phone") {
                // The scan runs once per mode, at phone width (the app's main form).
                await page.evaluate(axeSource);
                const result = await page.evaluate(() =>
                  window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, resultTypes: ["violations"] })
                );
                axe[`${who} ${pageName || route} ${mode}`] = result.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help }));
                if (mode === "day") text[`${who} ${pageName || route}`] = await page.evaluate(textScan, KEYS);
              }
              // A window as tall as the page (twice: the layout can change once it has the room), then one shot of it.
              let height = VIEWPORTS[width].height;
              for (let i = 0; i < 2; i++) {
                const need = Math.min(await page.evaluate(neededHeight), MAX_HEIGHT);
                if (need <= height) break;
                height = need;
                await page.setViewport({ ...VIEWPORTS[width], height });
                await new Promise((r) => setTimeout(r, 300));
              }
              await page.screenshot({ path: path.join(shots, `${name}.png`) });
              if (height !== VIEWPORTS[width].height) await page.setViewport(VIEWPORTS[width]);
              count += 1;
              process.stdout.write(`shot ${name}\n`);
            } catch (err) {
              process.stdout.write(`FAILED ${name}: ${String(err.message || err).slice(0, 200)}\n`);
            }
          }
          await page.close();
        }
        await context.close();
      }
    }
  } finally {
    await browser.close().catch(() => {});
    await server.stop(app);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
  fs.writeFileSync(path.join(out, "axe.json"), JSON.stringify(axe, null, 1));
  fs.writeFileSync(path.join(out, "text.json"), JSON.stringify(text, null, 1));
  const keysShown = Object.entries(text).filter(([, v]) => v.keys.length);
  const wrongLang = Object.entries(text).filter(([, v]) => LANG && v.lang !== LANG);
  console.log(`text: ${keysShown.length} pages show a phrase key as text${keysShown.length ? " (" + keysShown.map(([k, v]) => `${k}: ${v.keys.join(", ")}`).join("; ") + ")" : ""}`);
  if (LANG) console.log(`text: ${wrongLang.length} pages not in ${LANG}${wrongLang.length ? " (" + wrongLang.map(([k, v]) => `${k}: ${v.lang}`).join("; ") + ")" : ""}`);
  const totals = {};
  for (const list of Object.values(axe)) for (const v of list) totals[v.impact] = (totals[v.impact] || 0) + v.nodes;
  console.log(`\n${count} screenshots in ${shots}`);
  console.log(`accessibility: ${Object.keys(axe).length} scans; elements with problems by impact: ${JSON.stringify(totals)}`);
}

// Pixel comparison of two runs, and the accessibility problems that are new.
async function compareRuns(before, after) {
  const { PNG } = require("pngjs");
  const pixelmatch = (await import("pixelmatch")).default;
  const diffs = path.join(after, "diff");
  fs.mkdirSync(diffs, { recursive: true });
  const rows = [];
  const names = fs.readdirSync(path.join(after, "shots")).filter((f) => f.endsWith(".png"));
  for (const file of names) {
    const a = path.join(before, "shots", file);
    const b = path.join(after, "shots", file);
    if (!fs.existsSync(a)) {
      rows.push({ file, changed: 1, note: "new page" });
      continue;
    }
    const pa = PNG.sync.read(fs.readFileSync(a));
    const pb = PNG.sync.read(fs.readFileSync(b));
    const width = Math.min(pa.width, pb.width);
    const height = Math.min(pa.height, pb.height);
    const crop = (png) => {
      if (png.width === width && png.height === height) return png.data;
      const outData = Buffer.alloc(width * height * 4);
      for (let y = 0; y < height; y++) png.data.copy(outData, y * width * 4, y * png.width * 4, y * png.width * 4 + width * 4);
      return outData;
    };
    const diff = new PNG({ width, height });
    const differing = pixelmatch(crop(pa), crop(pb), diff.data, width, height, { threshold: 0.1 });
    const area = Math.max(pa.width * pa.height, pb.width * pb.height);
    const changed = (differing + (area - width * height)) / area;
    fs.writeFileSync(path.join(diffs, file), PNG.sync.write(diff));
    rows.push({ file, changed, before: `${pa.width}x${pa.height}`, after: `${pb.width}x${pb.height}` });
  }
  rows.sort((x, y) => y.changed - x.changed);

  const readAxe = (dir) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, "axe.json"), "utf8"));
    } catch (_) {
      return {};
    }
  };
  const axeBefore = readAxe(before);
  const axeAfter = readAxe(after);
  const axeChanges = {};
  for (const [pageKey, list] of Object.entries(axeAfter)) {
    const old = new Set((axeBefore[pageKey] || []).map((v) => v.id));
    const added = list.filter((v) => !old.has(v.id)).map((v) => `${v.id} (${v.impact}, ${v.nodes})`);
    const gone = (axeBefore[pageKey] || []).filter((v) => !list.some((n) => n.id === v.id)).map((v) => v.id);
    if (added.length || gone.length) axeChanges[pageKey] = { added, gone };
  }
  fs.writeFileSync(path.join(after, "compare.json"), JSON.stringify({ before, rows, axe: axeChanges }, null, 1));

  const url = (p) => pathToFileURL(p).href;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const html = [
    '<!doctype html><meta charset="utf-8"><title>Visual comparison</title>',
    "<style>body{font:14px system-ui;margin:24px}td{vertical-align:top;padding:8px;border-top:1px solid #ccc}img{width:260px;border:1px solid #ddd}</style>",
    `<h1>Visual comparison</h1><p>Before: ${esc(before)}<br>After: ${esc(after)}</p>`,
    "<h2>Accessibility changes</h2><ul>",
    ...Object.entries(axeChanges).map(([k, v]) => `<li><b>${esc(k)}</b>: new ${esc(v.added.join(", ") || "none")}; fixed ${esc(v.gone.join(", ") || "none")}</li>`),
    "</ul><h2>Screenshots, most changed first</h2><table>",
    ...rows.map(
      (r) =>
        `<tr><td><b>${esc(r.file)}</b><br>${(r.changed * 100).toFixed(1)}% changed<br>${esc(r.note || `${r.before} to ${r.after}`)}</td>` +
        `<td>${r.note ? "" : `<img src="${url(path.join(before, "shots", r.file))}">`}</td>` +
        `<td><img src="${url(path.join(after, "shots", r.file))}"></td>` +
        `<td>${r.note ? "" : `<img src="${url(path.join(diffs, r.file))}">`}</td></tr>`
    ),
    "</table>"
  ].join("\n");
  fs.writeFileSync(path.join(after, "report.html"), html);
  const moved = rows.filter((r) => r.changed > 0.01).length;
  console.log(`compared ${rows.length} screenshots: ${moved} changed by more than 1%; ${Object.keys(axeChanges).length} pages with accessibility changes`);
  console.log(`report: ${path.join(after, "report.html")}`);
}

(async () => {
  const compare = arg("compare");
  const against = arg("against");
  if (compare && against) {
    await compareRuns(path.resolve(compare), path.resolve(against));
    return;
  }
  const label = arg("label") || new Date().toISOString().replace(/[:.]/g, "-");
  const out = path.join(E.RUN, "visual", label);
  fs.mkdirSync(out, { recursive: true });
  console.log(`visual kit: app ${E.BASE}, output ${out}`);
  await shootRun(out);
  if (compare) await compareRuns(path.resolve(compare), out);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
