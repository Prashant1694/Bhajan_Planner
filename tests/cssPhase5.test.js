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

test("P5.2: the router puts a page's stylesheet before Sandhya's sheets, where a whole page load has it", () => {
  const router = read("public/js/app-shell-router.js");
  assert.match(router, /function insertPageStylesheet\(link\)/);
  assert.match(router, /link\[rel="stylesheet"\]\[href\*="\/css\/sandhya\/tokens\.css"\]/);
  assert.match(router, /frame\.parentNode\.insertBefore\(link, frame\)/);
  assert.doesNotMatch(router.slice(router.indexOf("function ensureStylesheet"), router.indexOf("function insertPageStylesheet")), /document\.head\.appendChild\(link\)/);
});

// Redesign R6.2: the old global sheets and fonts are gone; every page is on Sandhya's sheets.
const OLD_SHEETS = ["style.css", "native.css", "legacy-bridge.css", "fonts.css", "bulletin.css", "admin.css"];

test("P5.4 and P5.12: the old global sheets and the old fonts are gone, and nothing links them", () => {
  for (const sheet of OLD_SHEETS) assert.equal(fs.existsSync(path.join(ROOT, "public/css", sheet)), false, `${sheet} is gone`);
  for (const font of fs.readdirSync(path.join(ROOT, "public/fonts"))) {
    assert.doesNotMatch(font, /^(inter|fraunces)/i, `${font}: Inter and Fraunces are gone`);
  }
  const linked = new RegExp(`/css/(${OLD_SHEETS.map((x) => x.replace(".", "\\.")).join("|")})|/fonts/(inter|fraunces)`, "i");
  for (const rel of [...filesUnder("views", [".ejs"]), "public/sw.js", "public/js/app-shell-router.js"]) {
    const text = read(rel).replace(/<%#[\s\S]*?%>/g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(text, linked, rel);
  }
});

test("P5.13: keyboard focus is visible, and a taken deity tile can be reached and pressed with a keyboard", () => {
  // Sandhya's one ring for every control (the old sheets' !important rings went with them, redesign R6.2).
  const base = read("public/css/sandhya/base.css");
  assert.match(base, /\.sd-root :focus-visible,\s*\.sd-chrome :focus-visible \{\s*outline: 3px solid var\(--sd-focus\);/);
  // Redesign R2.3: the deity tiles are real buttons (a full one opens who sings it, from public/js/mark.js).
  const tile = read("views/partials/deity-cards-grid.ejs");
  assert.equal((tile.match(/<button type="button" class="sd-mark__deity/g) || []).length, 3, "open, full and blocked tiles");
  assert.doesNotMatch(tile, /\son(click|keydown)=|role="button"|tabindex=/);
});

test("P5.9: every colour name the remaining sheets use is defined: Sandhya's tokens or the sheet's own", () => {
  // The old names (--ink, --surface, --border ...) went with style.css (redesign R6.2); a sheet that still used one
  // would fall back to a fixed colour, the same by day and by night.
  const sandhya = filesUnder("public/css/sandhya", [".css"]).map(read).join("\n");
  const tokens = new Set([...sandhya.matchAll(/(--sd-[\w-]+)\s*:/g)].map((m) => m[1]));
  // Set by a script on the element (the studio's meters and handles).
  const scripted = new Set(["--d", "--s", "--x", "--y"]);
  const undefinedNames = [];
  // (Sandhya's own sheets are checked by sandhyaTokens.test.js, with the names its scripts set.)
  for (const rel of filesUnder("public/css", [".css"]).filter((f) => !f.includes("sandhya"))) {
    const text = read(rel);
    const own = new Set([...text.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
    for (const [, name] of text.matchAll(/var\((--[\w-]+)/g)) {
      if (!tokens.has(name) && !own.has(name) && !scripted.has(name)) undefinedNames.push(`${rel}: ${name}`);
    }
  }
  assert.deepEqual([...new Set(undefinedNames)], []);
});

test("P5.10: a table is one card per row on phones (Sandhya's .sd-table); admin pages fit the visible screen", () => {
  assert.match(read("public/css/sandhya/components.css"), /\.sd-table td::before \{/);
  // The admin frame fits the visible screen: its rules are Sandhya's since the old admin.css went (redesign R6.2).
  const admin = read("public/css/sandhya/pages/admin.css");
  assert.match(admin, /\.sd-admin \{\s*display: flex;\s*width: 100%;\s*height: 100vh;\s*height: 100dvh;\s*overflow: hidden;/);
});

test("P5.8: every dialog is a <dialog> (the top layer: nothing to move to <body>); the old modal handling is gone", () => {
  // native-ui.js used to move open old-style modals to <body>; none is left (redesign R6.2).
  assert.doesNotMatch(read("public/js/native-ui.js"), /function isOpenOverlay|_bpHomeMarker|window\.BPModal/);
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
  // The notifications are a <dialog> sheet in the app (redesign R1); the old panel, its overlay and their sheet are
  // gone (R6.2).
  assert.match(read("views/partials/notification-bell.ejs"), /<dialog class="sd-sheet sd-chrome sd-notif-sheet" id="notifPanel"/);
  assert.equal(fs.existsSync(path.join(ROOT, "public/css/notifications.css")), false);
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
  // The players' own bars are never fixed to the page's bottom in the app: they live in the player sheet (their own
  // sheets say so since redesign R6.2), and the old tanpura widget is not rendered in the app at all.
  for (const [rel, bar] of [["public/css/session-audio.css", "sticky-audio-bar"], ["public/css/live-stream.css", "sticky-live-bar"]]) {
    const css = read(rel);
    // (session-audio.css answers its own !important rules; live-stream.css has none, and the id outweighs its rules)
    assert.match(css, new RegExp(String.raw`html\.sd-shell body > \.${bar} \{\s*display: none( !important)?;`), rel);
    assert.match(css, new RegExp(String.raw`#sdPlayerSheet \.${bar} \{\s*position: static( !important)?;`), rel);
  }
  for (const rel of ["views/bhajan-details.ejs", "views/submit-form.ejs"]) {
    assert.match(read(rel), /<% if \(!locals\.isShellFragment\) \{ %>[\s\S]*?include\('partials\/tanpura-widget'\)/, rel);
  }
});

test("P5.7: on tablets the phone-only rules leave the live-stream studio alone", () => {
  // Since redesign R6.2 in Sandhya's base sheet: fields at 16 px on phones, and the press feedback on touch screens.
  const base = read("public/css/sandhya/base.css");
  assert.match(base, /:is\(input:not\(\[type="checkbox"\], \[type="radio"\]\), select, textarea\):not\(\.ls-studio-wrap \*\) \{\s*font-size: 16px;/);
  assert.match(base, /^\s*button:not\(:disabled\):not\(\.ls-studio-wrap \*\):active \{/m);
});

test("P5.4 and P5.9: the admin error page is a Sandhya state card (redesign R4.5); the old admin.css is gone (R6.2)", () => {
  const view = read("views/admin-error.ejs");
  assert.match(view, /<div class="sd-chrome sd-page sd-state" data-testid="admin-error">/);
  assert.match(view, /<h1 class="sd-title-3" data-role="error-title">/);
  assert.doesNotMatch(view, /\sstyle="|\son[a-z]+=/, "no inline style or handler");
  assert.equal(fs.existsSync(path.join(ROOT, "public/css/admin.css")), false, "the old admin.css is gone");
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
  // They went with the old sheets (redesign R6.2): no stylesheet defines them.
  for (const rel of filesUnder("public/css", [".css"])) {
    const css = read(rel);
    for (const gone of [".launcher-card", ".bank-top-nav", ".zen-devotee-bar", ".app-hero-banner", ".featured-card", ".conduct-header"]) {
      assert.ok(!css.includes(`${gone} {`) && !css.includes(`${gone},`), `${gone} is not in ${rel}`);
    }
  }
});

test("P5.4: the Activity page's rows are styled (Sandhya since redesign R4.4)", () => {
  const admin = read("public/css/sandhya/pages/admin.css");
  for (const cls of [".sd-activity-admin__row", ".sd-activity-admin__what", ".sd-activity-admin__when", ".sd-activity-admin__pages"]) {
    assert.ok(admin.includes(cls), `${cls} has a rule`);
  }
});

test("P5.5: on phones and touch tablets only .bp-blur surfaces are blurred, on every page", () => {
  // In Sandhya's base sheet, which every page loads (redesign R6.2): an id's weight, no !important.
  const base = read("public/css/sandhya/base.css");
  assert.match(base, /@media \(max-width: 1023px\), \(hover: none\) \{\s*html body \*:not\(\.bp-blur\):not\(#bp-keep-blur\) \{\s*-webkit-backdrop-filter: none;\s*backdrop-filter: none;/);
  for (const rel of ["public/css/sandhya/shell.css", "public/css/sandhya/components.css"]) {
    assert.doesNotMatch(read(rel), /\*:not\(\.bp-blur\)/, `one switch, in base.css: ${rel}`);
  }
  // The dock's glass bars are among the surfaces kept blurred (redesign R1).
  const shellView = read("views/app-shell.ejs");
  assert.match(shellView, /class="sd-tabbar bp-blur"/);
  assert.match(shellView, /class="sd-nowplaying sd-shell-np bp-blur"/);
});
