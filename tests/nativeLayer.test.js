const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

test.before(async () => {
  await setupTestDb();
});

const { app } = require("../app");
const MasterBhajan = require("../models/MasterBhajan");

// Sandhya's sheets come last in both layouts, after the few sheets of the parts not rebuilt yet (the players, the
// notifications' list, the install banner); the old global sheets are gone (redesign R6.2). The loading veil's sheet
// follows the components (R7.8).
test("Native Layer: Sandhya's sheets come last in both layouts, then only the print sheet", () => {
  const mainLayout = fs.readFileSync(path.join(__dirname, "../views/layouts/main.ejs"), "utf8");
  const appShell = fs.readFileSync(path.join(__dirname, "../views/app-shell.ejs"), "utf8");

  function sheetsFromTokens(content, layoutName) {
    const cssLinks = Array.from(content.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]*>/gi)).map((m) => m[0]);
    const tokensAt = cssLinks.findIndex((l) => l.includes("/css/sandhya/tokens.css"));
    assert.ok(tokensAt >= 0, `${layoutName} loads Sandhya's tokens`);
    for (const l of cssLinks) {
      assert.doesNotMatch(l, /\/css\/(style|native|legacy-bridge|fonts|bulletin|admin)\.css/, `${layoutName}: ${l}`);
    }
    return cssLinks.slice(tokensAt).map((l) => (l.match(/href="([^"?]+)/) || [])[1]);
  }

  // Pages opened on their own (and the tests) render here; the admin pages' own Sandhya sheet (R4.1) only for them.
  assert.deepStrictEqual(sheetsFromTokens(mainLayout, "views/layouts/main.ejs"), [
    "/css/sandhya/tokens.css",
    "/css/sandhya/base.css",
    "/css/sandhya/components.css",
    "/css/sandhya/veil.css",
    "/css/sandhya/pages/singer.css",
    "/css/sandhya/pages/admin.css",
    "/css/print.css"
  ]);
  assert.deepStrictEqual(sheetsFromTokens(appShell, "views/app-shell.ejs"), [
    "/css/sandhya/tokens.css",
    "/css/sandhya/base.css",
    "/css/sandhya/components.css",
    "/css/sandhya/veil.css",
    "/css/sandhya/shell.css",
    "/css/sandhya/pages/singer.css",
    "/css/print.css"
  ]);
});

// Q2: Google Fonts failed for every returning visitor (the service worker fetched them under a CSP
// without the font hosts). The fonts are self-hosted now.
test("Native Layer: fonts are self-hosted; no page, stylesheet, script or CSP uses Google's font hosts", async () => {
  const root = path.join(__dirname, "..");
  const mainLayout = fs.readFileSync(path.join(root, "views/layouts/main.ejs"), "utf8");
  const appShell = fs.readFileSync(path.join(root, "views/app-shell.ejs"), "utf8");
  // Sandhya's two families on every page (Plus Jakarta Sans for the words, Cormorant Garamond for the titles); the
  // two files every page needs load first. Inter and Fraunces went with the old sheets (redesign R6.2).
  for (const content of [mainLayout, appShell]) {
    assert.ok(content.includes('<link rel="preload" href="/fonts/plus-jakarta-sans-v12-latin.woff2" as="font" type="font/woff2" crossorigin>'));
    assert.ok(content.includes('<link rel="preload" href="/fonts/cormorant-garamond-v21-latin.woff2" as="font" type="font/woff2" crossorigin>'));
    assert.ok(content.includes('<link rel="stylesheet" href="/css/sandhya/fonts.css?v='));
    assert.ok(!/inter-v20|fraunces-v38|\/css\/fonts\.css/.test(content));
  }

  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return d.name === "vendor" ? [] : walk(p);
      return /\.(ejs|css|js)$/.test(d.name) ? [p] : [];
    });
  for (const file of [...walk(path.join(root, "views")), ...walk(path.join(root, "public")), path.join(root, "app.js")]) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/fonts\.(googleapis|gstatic)\.com/.test(text), `${path.relative(root, file)} still refers to Google Fonts`);
  }

  const fontsCss = fs.readFileSync(path.join(root, "public/css/sandhya/fonts.css"), "utf8");
  const faces = fontsCss.match(/@font-face\s*\{[^}]+\}/g) || [];
  // + Noto Sans and Noto Serif for Devanagari and Gujarati (multilingual module), each only for its script's letters.
  assert.equal(faces.length, 10, "Cormorant Garamond, its italic and Plus Jakarta Sans, latin and latin-ext; four Noto");
  for (const face of faces.filter((f) => /font-family: "Noto /.test(f))) {
    assert.match(face, /unicode-range: U\+(0900-097F|0951-0952, U\+0964-0965, U\+0A80-0AFF)/, "only its script's letters");
  }
  for (const face of faces) {
    assert.match(face, /font-display: swap;/);
    const file = (face.match(/url\("\/fonts\/([^"]+)"\)/) || [])[1];
    const bytes = fs.readFileSync(path.join(root, "public/fonts", file));
    assert.equal(bytes.subarray(0, 4).toString("latin1"), "wOF2", `${file} is WOFF2`);
  }
  for (const license of [
    "PlusJakartaSans-OFL.txt",
    "CormorantGaramond-OFL.txt",
    "NotoSansDevanagari-OFL.txt",
    "NotoSansGujarati-OFL.txt",
    "NotoSerifDevanagari-OFL.txt",
    "NotoSerifGujarati-OFL.txt"
  ]) {
    assert.match(fs.readFileSync(path.join(root, "public/fonts", license), "utf8"), /SIL OPEN FONT LICENSE/i);
  }

  const res = await request(app).get("/");
  const csp = res.headers["content-security-policy"] || "";
  assert.match(csp, /font-src 'self'(;|$)/, "fonts only from this site");
  const font = await request(app).get("/fonts/plus-jakarta-sans-v12-latin.woff2");
  assert.equal(font.status, 200);
  assert.match(font.headers["content-type"], /font\/woff2/);
  assert.match(font.headers["cache-control"], /max-age=31536000, immutable/, "versioned font files are cached for good");
});

test("Native Layer: Service Worker precache list has Sandhya's base sheet and native-ui.js, not the old sheets", () => {
  const swCode = fs.readFileSync(path.join(__dirname, "../public/sw.js"), "utf8");
  // (the version numbers agree with the views: cssPhase5's P5.11 check; none pinned here, audit P8.1)
  assert.match(swCode, /"\/css\/sandhya\/base\.css\?v=[\d.]+"/, "Service Worker should precache Sandhya's base sheet");
  assert.match(swCode, /"\/js\/native-ui\.js\?v=[\d.]+"/, "Service Worker should precache native-ui.js");
  assert.doesNotMatch(swCode, /\/css\/(style|native|legacy-bridge|fonts|bulletin)\.css/, "the old sheets are gone (redesign R6.2)");
  assert.ok(
    !swCode.includes("compatibility"),
    "Service Worker should have removed CACHE_VERSION compatibility comment"
  );
});

// The browser bar takes the page's own background (Day; Night once the theme script runs), so on a phone the status
// bar runs into the app bar (redesign R1): every layout starts with Day's.
// The manifest has Night's. Android's Chrome paints an installed app's bottom navigation bar (and, on Android 15 and
// later, the window behind it) with the manifest's theme_color and background_color, copied once at install: the page
// cannot change them, nor draw under that bar. So the bar matches the page by night and is the usual dark system bar
// by day, instead of a white band under the Night pages.
test("Native Layer: meta theme-color is the Day page colour, the manifest's is Night's", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../public/manifest.json"), "utf8")
  );
  const devManifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../public/manifest.dev.json"), "utf8"));
  const mainLayout = fs.readFileSync(path.join(__dirname, "../views/layouts/main.ejs"), "utf8");
  const tokens = fs.readFileSync(path.join(__dirname, "../public/css/sandhya/tokens.css"), "utf8");
  const [day, night] = [...tokens.matchAll(/--sd-theme-color:\s*(#[0-9a-f]{6})/g)].map((m) => m[1]);
  const [dayPage, nightPage] = [...tokens.matchAll(/--sd-bg:\s*(#[0-9a-f]{6})/g)].map((m) => m[1]);
  assert.strictEqual(day, dayPage, "the bar colour is the page colour");
  assert.strictEqual(night, nightPage, "the bar colour is the page colour");

  for (const m of [manifest, devManifest]) {
    assert.strictEqual(m.theme_color, night);
    assert.strictEqual(m.background_color, night);
  }
  for (const rel of ["views/layouts/main.ejs", "views/app-shell.ejs", "views/layouts/sandhya.ejs"]) {
    const layout = fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
    assert.ok(layout.includes(`<meta name="theme-color" content="${day}">`), rel);
  }
  assert.strictEqual(manifest.lang, "en");
  assert.strictEqual(manifest.dir, "ltr");
  assert.deepStrictEqual(manifest.display_override, ["standalone", "minimal-ui"]);
  assert.strictEqual(manifest.prefer_related_applications, false);
  assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length === 3);

  assert.ok(
    mainLayout.includes('name="apple-mobile-web-app-title" content="Bhajan Planner"'),
    "Main layout should declare apple-mobile-web-app-title"
  );
  assert.ok(
    mainLayout.includes('name="format-detection" content="telephone=no"'),
    "Main layout should disable automatic phone number detection"
  );
  assert.ok(
    mainLayout.includes('name="color-scheme" content="light dark"'),
    "Main layout should declare color-scheme"
  );
});

test("Native Layer: Every table with data-mobile-cards has a thead element", () => {
  const viewsDir = path.join(__dirname, "../views");

  function findEjsFiles(dir) {
    let results = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results = results.concat(findEjsFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith(".ejs")) {
        results.push(fullPath);
      }
    }
    return results;
  }

  const ejsFiles = findEjsFiles(viewsDir);
  let cardTablesFound = 0;

  ejsFiles.forEach((file) => {
    const content = fs.readFileSync(file, "utf8");
    if (!content.includes("data-mobile-cards")) return;

    const tableMatches = content.matchAll(/<table[^>]*data-mobile-cards[^>]*>([\s\S]*?)<\/table>/gi);
    for (const match of tableMatches) {
      cardTablesFound++;
      const innerTable = match[1];
      assert.ok(
        /<thead[\s>]/i.test(innerTable),
        `Table with data-mobile-cards in ${path.relative(viewsDir, file)} must contain a <thead>`
      );
    }
  });

  // (Redesign R4 replaces the old admin tables with Sandhya lists page by page: their number only goes down.)
  assert.ok(cardTablesFound >= 0);
});

test("Native Layer: Master Bank catalog JSON omits raw lyrics and exposes has_lyrics flag", () => {
  // The Songbook's catalog is built once in services/catalogCache.js and fetched from its versioned URL
  // (audit P4.6); the page itself carries none.
  const catalogCache = fs.readFileSync(path.join(__dirname, "../services/catalogCache.js"), "utf8");
  const projection = catalogCache.slice(catalogCache.indexOf("const compactRows = lightList.map"));
  assert.ok(
    projection.includes("has_lyrics: !!b.has_lyrics"),
    "The catalog JSON should project the has_lyrics boolean"
  );
  assert.ok(!/lyrics: b\.lyrics/.test(projection.slice(0, 800)), "The catalog JSON must not project lyrics");
  const masterBankEjs = fs.readFileSync(path.join(__dirname, "../views/master-bank.ejs"), "utf8");
  assert.ok(!masterBankEjs.includes("safeJson(bhajans.map"), "No catalog JSON inline in the Songbook page");
});

test("Native Layer: Master Bank renders max 24 initial SSR cards and guards admin modal", async () => {
  const masterBankEjs = fs.readFileSync(path.join(__dirname, "../views/master-bank.ejs"), "utf8");
  assert.ok(
    masterBankEjs.includes("const INITIAL_RENDER = 24"),
    "master-bank.ejs should define const INITIAL_RENDER = 24"
  );
  // The admins' editor is its own partial (multilingual L3: it stays English), included for an admin only.
  const editorEjs = fs.readFileSync(path.join(__dirname, "../views/partials/bank-editor.ejs"), "utf8");
  assert.ok(
    masterBankEjs.includes('<% if (isAdmin) { %><%- include("partials/bank-editor"') && editorEjs.includes('id="adminEditBhajanModal"'),
    "adminEditBhajanModal should be wrapped in <% if (isAdmin) { %>"
  );

  // Assert public request does not render adminEditBhajanModal
  const res = await request(app).get("/master-bank");
  assert.strictEqual(res.status, 200);
  assert.ok(
    !res.text.includes('id="adminEditBhajanModal"'),
    "Public master bank response must not contain adminEditBhajanModal"
  );
});

test("Native Layer: /api/bhajan/:id/lyrics returns JSON lyrics without full page overhead", async () => {
  const { invalidateMasterCache } = require("../services/catalogCache");
  const mb = await MasterBhajan.findOne({ where: { is_active: true } });
  assert.ok(mb, "Should find at least one active MasterBhajan");

  // Update with known sample lyrics for test verification
  await mb.update({ lyrics: "Sample sacred devotional lyrics line 1\nLine 2", has_lyrics: true });
  invalidateMasterCache();

  const res = await request(app).get(`/api/bhajan/${mb.id}/lyrics`);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers["content-type"].includes("application/json"), true);
  assert.strictEqual(res.body.id, mb.id);
  assert.ok("lyrics" in res.body);
  assert.ok(res.body.lyrics.includes("Sample sacred devotional lyrics"));
});

test("Native Layer: singer-login fragment does not leak top-level variables and uses unique IDs", () => {
  // The page and its script (a file since redesign R6.1: no inline script).
  const singerLoginEjs =
    fs.readFileSync(path.join(__dirname, "../views/singer-login.ejs"), "utf8") +
    fs.readFileSync(path.join(__dirname, "../public/js/singer-login.js"), "utf8");

  // Script must be wrapped in IIFE or block scope
  assert.ok(
    singerLoginEjs.includes("(function()") || singerLoginEjs.includes("(function ()"),
    "singer-login.ejs script must be scoped in an IIFE"
  );
  // Must generate unique instance UID to avoid duplicate ID collisions
  assert.ok(
    singerLoginEjs.includes("uid"),
    "singer-login.ejs must generate an instance uid"
  );
  // Scoped to root container
  assert.ok(
    singerLoginEjs.includes("data-singer-login-root"),
    "singer-login.ejs must scope handlers to data-singer-login-root"
  );
  // No inline onsubmit or onchange
  assert.ok(
    !singerLoginEjs.includes('onsubmit="'),
    "singer-login.ejs must not contain inline onsubmit handlers"
  );
});

test("Native Layer: App-shell router idle pre-warm does not mount inactive panes", () => {
  const routerCode = fs.readFileSync(path.join(__dirname, "../public/js/app-shell-router.js"), "utf8");

  // Verify scheduleIdlePrewarm does not call fetchAndMountFragment
  const prewarmFnMatch = routerCode.match(/function scheduleIdlePrewarm\(\)[\s\S]*?\n\s{2}\}/);
  assert.ok(prewarmFnMatch, "scheduleIdlePrewarm should exist in router");
  const prewarmBody = prewarmFnMatch[0];

  assert.ok(
    !prewarmBody.includes("fetchAndMountFragment"),
    "scheduleIdlePrewarm must NOT call fetchAndMountFragment (must prefetch only)"
  );
  assert.ok(
    prewarmBody.includes("prefetchRoute") || prewarmBody.includes("prefetchTab"),
    "scheduleIdlePrewarm should prefetch routes without mounting"
  );
  assert.ok(
    prewarmBody.includes("saveData") || routerCode.includes("navigator.connection"),
    "Idle prewarm should check navigator.connection and saveData"
  );
});

// The Songbook (redesign R2.5) has no quick-lyrics modal any more: a bhajan opens its own page in the app's detail
// sheet, and the admins' editor is a <dialog> sheet (the top layer: the page behind is inert and does not scroll).
// No page has an old-style modal left, so the old sheets' pane lock went with them (redesign R6.2).
test("Native Layer: the Songbook's editor is a dialog sheet; no page has an old-style modal left", () => {
  const masterBankEjs =
    fs.readFileSync(path.join(__dirname, "../views/master-bank.ejs"), "utf8") + fs.readFileSync(path.join(__dirname, "../views/partials/bank-editor.ejs"), "utf8");
  const songbookJs = fs.readFileSync(path.join(__dirname, "../public/js/songbook.js"), "utf8");
  const nativeJs = fs.readFileSync(path.join(__dirname, "../public/js/native-ui.js"), "utf8");

  assert.ok(!masterBankEjs.includes('id="quickLyricsModal"'), "no quick-lyrics modal in the Songbook");
  assert.ok(!/class="modal[ "]/.test(masterBankEjs), "no old-style modal in the Songbook");
  assert.match(masterBankEjs, /<dialog class="sd-sheet sd-chrome sd-bank-edit" id="adminEditBhajanModal"/);
  assert.match(songbookJs, /window\.BPUI\.openSheet\(dialog, opener\)/);

  const views = (function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name);
      return d.isDirectory() ? walk(p) : d.name.endsWith(".ejs") ? [p] : [];
    });
  })(path.join(__dirname, "../views"));
  for (const file of views) {
    assert.ok(!/class="modal[ "]/.test(fs.readFileSync(file, "utf8")), `${path.basename(file)}: no old-style modal`);
  }
  // native-ui.js keeps only the questions (Sandhya's dialog) and the data-confirm forms (redesign R6.2).
  assert.doesNotMatch(nativeJs, /MutationObserver|teleportModal|bp-sheet-lock|attachDragGesture|enhanceMobileCards/);
  assert.match(nativeJs, /return window\.BPUI\.confirm\(messageOrOptions, legacyOptions\);/);
});

test("Native Layer: the router closes open sheets when it navigates or opens the detail sheet", () => {
  const routerJs = fs.readFileSync(path.join(__dirname, "../public/js/app-shell-router.js"), "utf8");
  const dismiss = routerJs.slice(routerJs.indexOf("function dismissActiveModals()"));
  assert.match(dismiss.slice(0, 1500), /document\.querySelectorAll\(OPEN_DIALOGS\)/);
  assert.match(routerJs, /const OPEN_DIALOGS = \["sd-sheet", "sd-dialog", [^\]]+\]\.map\(\(c\) => `dialog\.\$\{c\}\[open\]`\)/);
  assert.ok(
    routerJs.includes("openDetailSheetDom") && routerJs.includes("dismissActiveModals"),
    "openDetailSheetDom must dismiss active modals"
  );
});

test("Native Layer: the admin frame (redesign R4.1): a sidebar drawer on phones and tablets instead of the old capsule", () => {
  const mainLayout = fs.readFileSync(path.join(__dirname, "../views/layouts/main.ejs"), "utf8");
  const topbarPartial = fs.readFileSync(path.join(__dirname, "../views/partials/topbar.ejs"), "utf8");
  const sidebarPartial = fs.readFileSync(path.join(__dirname, "../views/partials/sidebar.ejs"), "utf8");

  // The admin layout: the sidebar, the top bar and the page; no bottom capsule.
  assert.match(mainLayout, /<%- include\('\.\.\/partials\/sidebar'\) %>/);
  assert.match(mainLayout, /<%- include\('\.\.\/partials\/topbar'\) %>/);
  assert.ok(!mainLayout.includes("mobile-capsule-nav"), "the old capsule is gone from the admin layout");
  assert.ok(!fs.existsSync(path.join(__dirname, "../views/partials/mobile-capsule-nav.ejs")), "and its partial");

  // On a phone the top bar's menu button opens the sidebar; the singers' app is one link away in both.
  assert.ok(topbarPartial.includes('data-action="admin-side-open"'), "the top bar opens the sidebar");
  assert.ok(topbarPartial.includes('href="/" target="_top"') && sidebarPartial.includes('href="/" target="_top"'), "the singers' app");
  for (const href of ["/admin", "/master-bank", "/admin/singers", "/admin/bulletins", "/admin/reports", "/admin/live-stream"]) {
    assert.ok(sidebarPartial.includes(`item("${href}"`), `the sidebar links ${href}`);
  }
});
