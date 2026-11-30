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

// native.css polishes today's pages, so it comes after their sheets; after it come only the bridge that lets those
// pages live in the new frame (/css/legacy-bridge.css) and, in the app shell, the frame's own sheets (redesign R1).
test("Native Layer: native.css comes after today's sheets in both layouts; only the bridge and the frame follow", () => {
  const mainLayout = fs.readFileSync(path.join(__dirname, "../views/layouts/main.ejs"), "utf8");
  const appShell = fs.readFileSync(path.join(__dirname, "../views/app-shell.ejs"), "utf8");

  function sheetsAfterNative(content, layoutName) {
    const cssLinks = Array.from(content.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]*>/gi)).map((m) => m[0]);
    const nativeAt = cssLinks.findIndex((l) => l.includes("/css/native.css"));
    assert.ok(nativeAt >= 0, `${layoutName} loads native.css`);
    return cssLinks.slice(nativeAt + 1).map((l) => (l.match(/href="([^"?]+)/) || [])[1]);
  }

  // Redesign R2: pages rebuilt on Sandhya also render here (a page opened on its own, the tests).
  assert.deepStrictEqual(sheetsAfterNative(mainLayout, "views/layouts/main.ejs"), [
    "/css/legacy-bridge.css",
    "/css/sandhya/fonts.css",
    "/css/sandhya/tokens.css",
    "/css/sandhya/base.css",
    "/css/sandhya/components.css",
    "/css/sandhya/pages/singer.css"
  ]);
  assert.deepStrictEqual(sheetsAfterNative(appShell, "views/app-shell.ejs"), [
    "/css/legacy-bridge.css",
    "/css/sandhya/tokens.css",
    "/css/sandhya/base.css",
    "/css/sandhya/components.css",
    "/css/sandhya/shell.css",
    "/css/sandhya/pages/singer.css"
  ]);
});

// Q2: Google Fonts failed for every returning visitor (the service worker fetched them under a CSP
// without the font hosts). The fonts are self-hosted now.
test("Native Layer: fonts are self-hosted; no page, stylesheet, script or CSP uses Google's font hosts", async () => {
  const root = path.join(__dirname, "..");
  const mainLayout = fs.readFileSync(path.join(root, "views/layouts/main.ejs"), "utf8");
  const appShell = fs.readFileSync(path.join(root, "views/app-shell.ejs"), "utf8");
  for (const content of [mainLayout, appShell]) {
    assert.ok(content.includes('<link rel="preload" href="/fonts/inter-v20-latin.woff2" as="font" type="font/woff2" crossorigin>'));
    assert.ok(content.includes('<link rel="stylesheet" href="/css/fonts.css?v='));
  }
  // Admin pages use Fraunces for their titles; the app shell's frame uses Plus Jakarta Sans (redesign R1).
  assert.ok(mainLayout.includes('<link rel="preload" href="/fonts/fraunces-v38-latin.woff2" as="font" type="font/woff2" crossorigin>'));
  assert.ok(appShell.includes('<link rel="preload" href="/fonts/plus-jakarta-sans-v12-latin.woff2" as="font" type="font/woff2" crossorigin>'));
  assert.ok(appShell.includes('<link rel="stylesheet" href="/css/sandhya/fonts.css?v='));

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

  const fontsCss = fs.readFileSync(path.join(root, "public/css/fonts.css"), "utf8");
  const faces = fontsCss.match(/@font-face\s*\{[^}]+\}/g) || [];
  assert.equal(faces.length, 6, "Fraunces, Fraunces italic and Inter, latin and latin-ext");
  for (const face of faces) {
    assert.match(face, /font-display: swap;/);
    const file = (face.match(/url\("\/fonts\/([^"]+)"\)/) || [])[1];
    const bytes = fs.readFileSync(path.join(root, "public/fonts", file));
    assert.equal(bytes.subarray(0, 4).toString("latin1"), "wOF2", `${file} is WOFF2`);
  }
  for (const license of ["Inter-OFL.txt", "Fraunces-OFL.txt"]) {
    assert.match(fs.readFileSync(path.join(root, "public/fonts", license), "utf8"), /SIL OPEN FONT LICENSE/i);
  }

  const res = await request(app).get("/");
  const csp = res.headers["content-security-policy"] || "";
  assert.match(csp, /font-src 'self'(;|$)/, "fonts only from this site");
  const font = await request(app).get("/fonts/inter-v20-latin.woff2");
  assert.equal(font.status, 200);
  assert.match(font.headers["content-type"], /font\/woff2/);
  assert.match(font.headers["cache-control"], /max-age=31536000, immutable/, "versioned font files are cached for good");
});

test("Native Layer: Service Worker precache list includes native.css and native-ui.js", () => {
  const swCode = fs.readFileSync(path.join(__dirname, "../public/sw.js"), "utf8");
  // (the version numbers agree with the views: cssPhase5's P5.11 check; none pinned here, audit P8.1)
  assert.match(swCode, /"\/css\/native\.css\?v=[\d.]+"/, "Service Worker should precache native.css");
  assert.match(swCode, /"\/js\/native-ui\.js\?v=[\d.]+"/, "Service Worker should precache native-ui.js");
  assert.ok(
    !swCode.includes("compatibility"),
    "Service Worker should have removed CACHE_VERSION compatibility comment"
  );
});

// The browser bar takes the page's own background (Day; Night once the theme script runs), so on a phone the status
// bar runs into the app bar (redesign R1): the manifest (installed app, splash) and every layout start with Day's.
test("Native Layer: Manifest and meta theme-color are the Day page colour", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../public/manifest.json"), "utf8")
  );
  const devManifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../public/manifest.dev.json"), "utf8"));
  const mainLayout = fs.readFileSync(path.join(__dirname, "../views/layouts/main.ejs"), "utf8");
  const tokens = fs.readFileSync(path.join(__dirname, "../public/css/sandhya/tokens.css"), "utf8");
  const day = (tokens.match(/--sd-theme-color:\s*(#[0-9a-f]{6})/) || [])[1];
  assert.strictEqual(day, (tokens.match(/--sd-bg:\s*(#[0-9a-f]{6})/) || [])[1], "the bar colour is the page colour");

  for (const m of [manifest, devManifest]) {
    assert.strictEqual(m.theme_color, day);
    assert.strictEqual(m.background_color, day);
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

  assert.ok(cardTablesFound >= 9, `Expected at least 9 data-mobile-cards tables, found ${cardTablesFound}`);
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
  assert.ok(
    masterBankEjs.includes("<% if (isAdmin) { %>") && masterBankEjs.includes("adminEditBhajanModal"),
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
  const singerLoginEjs = fs.readFileSync(path.join(__dirname, "../views/singer-login.ejs"), "utf8");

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

test("Native Layer: Quick lyrics modal locks background scroll and dismisses on backdrop click", () => {
  const masterBankEjs = fs.readFileSync(path.join(__dirname, "../views/master-bank.ejs"), "utf8");
  const nativeCss = fs.readFileSync(path.join(__dirname, "../public/css/native.css"), "utf8");
  const nativeJs = fs.readFileSync(path.join(__dirname, "../public/js/native-ui.js"), "utf8");

  // Backdrop dismiss
  assert.ok(
    masterBankEjs.includes('id="quickLyricsModal"') && masterBankEjs.includes("closeQuickLyrics"),
    "quickLyricsModal must support backdrop close"
  );
  assert.ok(
    masterBankEjs.includes("bp-sheet-lock") && masterBankEjs.includes("modal-open"),
    "openQuickLyrics and closeQuickLyrics must toggle bp-sheet-lock and modal-open"
  );

  // CSS rules freeze underlying scroll containers
  assert.ok(
    nativeCss.includes("html.bp-sheet-lock .shell-pane") || nativeCss.includes("body.modal-open .shell-pane"),
    "native.css must freeze .shell-pane under modal-open / bp-sheet-lock"
  );
  assert.ok(
    nativeCss.includes("touch-action: none !important"),
    "native.css must disable touch-action on frozen containers"
  );

  // native-ui handles modal scroll lock and backdrop touch prevention
  assert.ok(
    nativeJs.includes("modalLockObserver") || nativeJs.includes("openModals"),
    "native-ui.js must observe and sync scroll locks for open modals"
  );
});

test("Native Layer: Quick lyrics modal collapses on navigation to full page or route change", () => {
  const masterBankEjs = fs.readFileSync(path.join(__dirname, "../views/master-bank.ejs"), "utf8");
  const routerJs = fs.readFileSync(path.join(__dirname, "../public/js/app-shell-router.js"), "utf8");

  // quickFullPageBtn and quickScheduleBtn must trigger modal close
  assert.ok(
    masterBankEjs.includes('id="quickFullPageBtn"') && masterBankEjs.includes("closeQuickLyrics"),
    "quickFullPageBtn must close quick lyrics modal"
  );
  assert.ok(
    masterBankEjs.includes('id="quickScheduleBtn"') && masterBankEjs.includes("closeQuickLyrics"),
    "quickScheduleBtn must close quick lyrics modal"
  );

  // Router dismisses active modals on route navigation
  assert.ok(
    routerJs.includes("dismissActiveModals") && routerJs.includes("closeQuickLyrics"),
    "app-shell-router must dismiss quick lyrics modal on route transitions"
  );
  assert.ok(
    routerJs.includes("openDetailSheetDom") && routerJs.includes("dismissActiveModals"),
    "openDetailSheetDom must dismiss active modals"
  );
});

test("Native Layer: Admin panel maintains persistent mobile capsule navbar and desktop navigation", () => {
  const mainLayout = fs.readFileSync(path.join(__dirname, "../views/layouts/main.ejs"), "utf8");
  const topbarPartial = fs.readFileSync(path.join(__dirname, "../views/partials/topbar.ejs"), "utf8");
  const capsulePartial = fs.readFileSync(path.join(__dirname, "../views/partials/mobile-capsule-nav.ejs"), "utf8");
  const nativeCss = fs.readFileSync(path.join(__dirname, "../public/css/native.css"), "utf8");

  // Admin layout in main.ejs must include mobile capsule navbar
  assert.ok(
    mainLayout.includes("mobile-capsule-nav"),
    "main.ejs must include mobile-capsule-nav in admin layout"
  );

  // Desktop topbar in admin must include desktop navigation
  assert.ok(
    topbarPartial.includes("adminDesktopNav") || topbarPartial.includes("desktop-nav"),
    "topbar.ejs must include desktop primary navigation"
  );

  // Capsule partial contains all 6 navigation tabs including admin
  assert.ok(
    capsulePartial.includes('id="tab-btn-home"') &&
    capsulePartial.includes('id="tab-btn-bank"') &&
    capsulePartial.includes('id="tab-btn-admin"'),
    "mobile-capsule-nav must contain home, bank, and admin tabs"
  );

  // CSS ensures capsule nav is fixed, responsive, and has admin page padding
  assert.ok(
    nativeCss.includes(".mobile-bottom-capsule") &&
    nativeCss.includes(".admin-desktop-nav") &&
    nativeCss.includes("body.admin-page"),
    "native.css must style mobile capsule nav, admin desktop nav, and admin page bottom padding"
  );

  assert.ok(
    nativeCss.includes("body.admin-page #mobileBottomCapsule.native-bottom-nav") &&
    nativeCss.includes("#capsuleTrack.native-nav-inner") &&
    nativeCss.includes("flex: 0 0 auto !important") &&
    nativeCss.includes("overflow-x: auto !important"),
    "Admin mobile capsule must reuse the public app's horizontally scrollable pill navigation"
  );
});
