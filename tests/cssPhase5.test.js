// Phase 5 (CSS architecture and theme consistency) checks: each test names the audit task it proves. How pages
// look is checked in a real browser with before/after screenshots (see the plan).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function filesUnder(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(rel, exts));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(rel);
  }
  return out;
}

test("P5.11: every stylesheet and script is linked with one version everywhere (views and the service worker)", () => {
  const versions = new Map();
  const sources = [...filesUnder("views", [".ejs"]), "public/sw.js"];
  for (const rel of sources) {
    // Comments may name a file without a version; only real links count.
    const text = read(rel).replace(/<!--[\s\S]*?-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of text.matchAll(/["'](\/(?:css|js)\/[A-Za-z0-9_.-]+\.(?:css|js))(\?v=[0-9.]+)?["']/g)) {
      const [, file, version = "(none)"] = m;
      if (!versions.has(file)) versions.set(file, new Map());
      const seen = versions.get(file);
      seen.set(version, [...(seen.get(version) || []), rel]);
    }
  }
  const mixed = [];
  for (const [file, seen] of versions) {
    if (seen.size > 1) mixed.push(`${file}: ${[...seen].map(([v, where]) => `${v} in ${[...new Set(where)].join(", ")}`).join("; ")}`);
  }
  assert.deepEqual(mixed, [], "one version per file");
});

test("P5.11: My Activity does not load style.css a second time", () => {
  const controller = read("controllers/activityController.js");
  assert.doesNotMatch(controller, /pageCSS:\s*["']style\.css["']/);
});

// P5.1 in the redesign (R2.5): a bhajan's page has no stylesheet of its own any more (its shades of the brand colours
// set :root for every page once); it is built on the Sandhya tokens, which every page shares.
test("P5.1: a bhajan's page sets no colours of its own: it uses the Sandhya tokens", () => {
  assert.ok(!fs.existsSync(path.join(__dirname, "..", "public", "css", "bhajan-details.css")));
  const controller = read("controllers/masterBankController.js");
  const render = controller.slice(controller.indexOf('res.render("bhajan-details"'));
  assert.match(render.slice(0, 300), /pageCSS: null/);
});

test("P5.2: the router puts a page's stylesheet before native.css", () => {
  const router = read("public/js/app-shell-router.js");
  assert.match(router, /function insertPageStylesheet\(link\)/);
  assert.match(router, /native\.parentNode\.insertBefore\(link, native\)/);
  assert.doesNotMatch(router.slice(router.indexOf("function ensureStylesheet"), router.indexOf("function insertPageStylesheet")), /document\.head\.appendChild\(link\)/);
});

test("P5.4: the bhajan info pills are styled where the Songbook's quick lyrics use them", () => {
  const style = read("public/css/style.css");
  for (const rule of [".hero-pill {", ".hero-pill.deity-pill {", ".hero-pill.tempo-pill {", ".hero-pill.raga-pill {"]) {
    assert.ok(style.includes(rule), `style.css has ${rule}`);
  }
});

test("P5.13: keyboard focus is visible, and a taken deity tile can be reached and pressed with a keyboard", () => {
  const native = read("public/css/native.css");
  assert.match(native, /html body :is\([\s\S]*?\):focus-visible\s*\{\s*outline: 2px solid/);
  // Redesign R2.3: the deity tiles are real buttons (a full one opens who sings it, from public/js/mark.js).
  const tile = read("views/partials/deity-cards-grid.ejs");
  assert.equal((tile.match(/<button type="button" class="sd-mark__deity/g) || []).length, 3, "open, full and blocked tiles");
  assert.doesNotMatch(tile, /\son(click|keydown)=|role="button"|tabindex=/);
});

test("P5.9: the names admin.css defines for text and surfaces are defined for shell pages too, in both themes", () => {
  const style = read("public/css/style.css");
  const light = style.slice(style.indexOf(":root {"), style.indexOf("}", style.indexOf(":root {")));
  const darkStart = style.indexOf('[data-theme="dark"],\n.dark,') >= 0 ? style.indexOf('[data-theme="dark"],\n.dark,') : style.indexOf('[data-theme="dark"],\r\n.dark,');
  const dark = style.slice(darkStart, style.indexOf("}", darkStart));
  for (const [token, lightValue, darkValue] of [["--text", "#221e2a", "#f5f0e8"], ["--text-light", "#8b8394", "#a89f94"], ["--surface-raised", "#f7f3eb", "#26221e"]]) {
    assert.ok(light.includes(`${token}: ${lightValue};`), `${token} in :root`);
    assert.ok(dark.includes(`${token}: ${darkValue};`), `${token} in the dark block`);
  }
  assert.ok(light.includes("--border-color: var(--border);"));
});

test("P5.10: a table cell without a label has no empty label gutter on phones; admin pages fit the visible screen", () => {
  const style = read("public/css/style.css");
  assert.match(style, /td:where\(:not\(\[data-label\]\)\)\s*\{\s*padding-left: 0;/);
  const admin = read("public/css/admin.css");
  assert.match(admin, /\.admin-layout \{\s*display: flex;\s*height: 100vh;\s*height: 100dvh;/);
  assert.match(admin, /height: 100vh;\s*height: 100dvh;\s*min-width: 0;/);
});

test("P5.8: dialogs that open by display move to <body> when they open, and count as open while they show", () => {
  const nativeUi = read("public/js/native-ui.js");
  assert.match(nativeUi, /function isOpenOverlay\(m\)/);
  assert.match(nativeUi, /!m\._bpHomeMarker\.isConnected && !isOpenOverlay\(m\)/);
  // The Mark page's dialogs are <dialog> sheets since redesign R2.3, the Songbook's and a bhajan page's since R2.5:
  // the top layer, nothing to move.
  // My Hub's since R2.7.
  for (const rel of ["views/submit-form.ejs", "views/master-bank.ejs", "views/bhajan-details.ejs", "views/singer-hub.ejs"]) {
    assert.doesNotMatch(read(rel), /window\.BPModal\.teleport\(/, rel);
  }
  assert.match(read("views/bhajan-details.ejs"), /<dialog class="sd-sheet sd-chrome sd-bhajan-sheet" id="reportModal"/);
  const hub = read("views/singer-hub.ejs");
  for (const id of ["hubScaleSheet", "hubPinSheet", "hubSongbookSheet", "hubSwitchSheet"]) {
    assert.match(hub, new RegExp(`<dialog class="sd-sheet sd-chrome sd-hub-sheet" id="${id}"`), id);
  }
  const notifications = read("public/css/notifications.css");
  assert.match(notifications, /\.notif-panel \{[\s\S]*?z-index: 9996;/);
  assert.match(notifications, /\.notif-overlay \{[\s\S]*?z-index: 9995;/);
});

// P5.6, in the new frame (redesign R1): the panes keep the dock's height free at their end (the tab bar, its gap and,
// while something plays, the now-playing bar), short messages sit above it, and nothing else is fixed to the bottom.
test("P5.6: the panes keep the dock's height free, with the now-playing bar's when it shows; toasts sit above it", () => {
  const shell = read("public/css/sandhya/shell.css");
  assert.match(shell, /--sd-dock-space: calc\(var\(--sd-tabbar-h\) \+ var\(--sd-np-h\) \+ var\(--sd-dock-gap\) \* 2 \+ env\(safe-area-inset-bottom, 0px\) \+ 12px\);/);
  assert.match(shell, /html\.sd-shell\.has-now-playing \{\s*--sd-np-h: 70px;/);
  assert.match(shell, /\.sd-shell \.shell-pane \{[\s\S]*?padding-bottom: var\(--sd-dock-space\);/);
  assert.match(shell, /\.sd-shell \.sd-toasts \{\s*bottom: calc\(var\(--sd-dock-space\)/);
  assert.match(read("public/js/ui/now-playing.js"), /root\.classList\.add\("has-now-playing"\)/);
  // The players' own bars are never fixed to the page's bottom in the app: they live in the player sheet.
  const bridge = read("public/css/legacy-bridge.css");
  assert.match(bridge, /html\.sd-shell body > \.sticky-audio-bar,\s*html\.sd-shell body > \.sticky-live-bar \{\s*display: none !important;/);
  assert.match(bridge, /html\.sd-shell #tanpuraFloatingWidget,/);
});

test("P5.7: on tablets the phone-only rules leave the live-stream studio alone", () => {
  const native = read("public/css/native.css");
  assert.match(native, /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\.ls-studio-wrap \*\)/);
  assert.match(native, /^\s*button:not\(:disabled\):not\(\.ls-studio-wrap \*\):active,/m);
  assert.match(native, /html body:has\(\.ls-studio-wrap\) #mobileBottomCapsule\.native-bottom-nav\.mobile-bottom-capsule/);
});

test("P5.4 and P5.9: the admin error page is a Sandhya state card (redesign R4.5), and admin.css's --adm-* names exist", () => {
  const view = read("views/admin-error.ejs");
  assert.match(view, /<div class="sd-chrome sd-page sd-state" data-testid="admin-error">/);
  assert.match(view, /<h1 class="sd-title-3" data-role="error-title">/);
  assert.doesNotMatch(view, /\sstyle="|\son[a-z]+=/, "no inline style or handler");
  const admin = read("public/css/admin.css");
  for (const token of ["--adm-ink: var(--text);", "--adm-muted: var(--ink-soft);", "--adm-border: var(--border);", "--adm-card-bg: var(--surface);"]) {
    assert.ok(admin.includes(token), token);
  }
});

test("P5.3: literal colours in inline styles do not grow (they ignore dark mode; move them to classes with tokens)", () => {
  // 413 on 2026-11-30, 411 after the Activity Monitor's account cards. Lower it when you move some to classes; a
  // new inline colour fails here.
  const CEILING = 411;
  let count = 0;
  for (const rel of filesUnder("views", [".ejs"])) {
    for (const m of read(rel).matchAll(/style="([^"]*)"/g)) {
      count += (m[1].match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g) || []).length;
    }
  }
  assert.ok(count <= CEILING, `${count} literal colours in style="" (at most ${CEILING})`);
});

test("P5.12: the dead rules of old designs are gone and stay gone", () => {
  const style = read("public/css/style.css");
  for (const gone of [".launcher-card", ".bank-top-nav", ".zen-devotee-bar", ".app-hero-banner", ".featured-card", ".conduct-header"]) {
    assert.ok(!style.includes(`${gone} {`) && !style.includes(`${gone},`), `${gone} is not in style.css`);
  }
  const admin = read("public/css/admin.css");
  assert.ok(!admin.includes(".admin-user-cell {"), ".admin-user-cell is not in admin.css");
  assert.ok(!admin.includes(".adm-missing-match-lbl"), "the Missing Catcher's old match rows are not in admin.css");
});

test("P5.4: the Activity Monitor's table cells are styled", () => {
  const admin = read("public/css/admin.css");
  for (const cls of [".adm-act-avatar", ".adm-act-role-pill", ".adm-act-method", ".adm-act-section-badge", ".adm-act-ip"]) {
    assert.ok(admin.includes(`body.admin-page ${cls} {`), `${cls} has a rule`);
  }
});

test("P5.5: on phones and touch tablets only .bp-blur surfaces are blurred, on every page", () => {
  const native = read("public/css/native.css");
  assert.match(native, /@media \(max-width: 1023px\), \(hover: none\) \{\s*html body \*:not\(\.bp-blur\):not\(#bp-keep-blur\) \{\s*backdrop-filter: none !important;/);
  for (const rel of ["public/css/sandhya/shell.css", "public/css/sandhya/components.css", "public/css/legacy-bridge.css"]) {
    assert.doesNotMatch(read(rel), /\*:not\(\.bp-blur\) \{\s*backdrop-filter: none !important;/, `one switch, in native.css (admin pages load it too): ${rel}`);
  }
  // The dock's glass bars are among the surfaces kept blurred (redesign R1).
  const shellView = read("views/app-shell.ejs");
  assert.match(shellView, /class="sd-tabbar bp-blur"/);
  assert.match(shellView, /class="sd-nowplaying sd-shell-np bp-blur"/);
});
