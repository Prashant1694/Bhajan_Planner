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

test("P5.1: the details page's shades of the brand colours stay on the page", () => {
  const css = read("public/css/bhajan-details.css");
  const rootBlock = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")));
  for (const token of ["--saffron:", "--saffron-dk:", "--maroon:", "--ink:", "--ink-soft:", "--border-subtle:"]) {
    assert.ok(!rootBlock.includes(token), `${token} is not set on :root by bhajan-details.css`);
  }
  assert.match(css, /\.zen-detail-stage,\s*\.report-modal-overlay\s*\{\s*--saffron: #d97706;/);
  assert.match(css, /\[data-theme="dark"\] \.zen-detail-stage,[\s\S]{0,120}\{\s*--saffron: #f59e0b;[\s\S]{0,80}--maroon: #f0849c;/);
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
  const tile = read("views/partials/deity-cards-grid.ejs");
  assert.match(tile, /role="button"/);
  assert.match(tile, /tabindex="0"/);
  assert.match(tile, /onkeydown="if \(event\.key === 'Enter' \|\| event\.key === ' '\)/);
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
