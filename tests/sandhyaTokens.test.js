// Redesign R0.1: the Sandhya colour tokens pass WCAG contrast in both modes (text 4.5:1, large text and icons 3:1),
// and the new style sheets keep to the system's rules. The values are read from public/css/sandhya/tokens.css, so a
// later colour change cannot quietly break contrast.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const DIR = path.join(__dirname, "..", "public", "css", "sandhya");
// Every line ending is read as LF: a Windows checkout has CRLF.
const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
const TOKENS = read(path.join(DIR, "tokens.css"));

function block(selectorStart) {
  const start = TOKENS.indexOf(selectorStart);
  assert.ok(start >= 0, `tokens.css has ${selectorStart}`);
  const open = TOKENS.indexOf("{", start);
  const close = TOKENS.indexOf("}", open);
  const vars = {};
  for (const [, name, value] of TOKENS.slice(open + 1, close).matchAll(/(--sd-[a-z0-9-]+):\s*([^;]+);/g)) vars[name] = value.trim();
  return vars;
}
const shared = block(":root {");
const MODES = { Day: { ...shared, ...block(':root,\n[data-theme="light"]') }, Night: { ...shared, ...block('[data-theme="dark"]') } };

const hexes = (value) => [...String(value).matchAll(/#[0-9a-f]{6}\b/gi)].map((m) => m[0]);
const rgba = (value) => {
  const m = String(value).match(/rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : null;
};
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (c) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
// A translucent colour laid over a solid one (glass over the page, a status tint over a card).
const over = (translucent, solid) => {
  const [r, g, b, a] = rgba(translucent);
  const base = rgb(solid);
  return toHex([r, g, b].map((v, i) => a * v + (1 - a) * base[i]));
};
const lum = (hex) =>
  rgb(hex)
    .map((v) => v / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

for (const [mode, t] of Object.entries(MODES)) {
  test(`R0.1: ${mode} text and backgrounds pass contrast`, () => {
    const one = (name) => hexes(t[name])[0];
    const failures = [];
    const check = (label, fg, bg, need) => {
      const r = ratio(fg, bg);
      if (r < need) failures.push(`${label}: ${r.toFixed(2)}:1 (needs ${need})`);
    };
    const glass = over(t["--sd-glass"], one("--sd-bg"));
    for (const bg of ["--sd-bg", "--sd-surface", "--sd-surface-2"]) {
      check(`ink on ${bg}`, one("--sd-ink"), one(bg), 4.5);
      check(`secondary text on ${bg}`, one("--sd-ink-2"), one(bg), 4.5);
      check(`link on ${bg}`, one("--sd-link"), one(bg), 4.5);
    }
    check("secondary text on the glass bars", one("--sd-ink-2"), glass, 4.5);
    check("primary as text on a card", one("--sd-primary"), one("--sd-surface"), 4.5);
    for (const stop of hexes(t["--sd-primary-grad"])) check(`text on primary ${stop}`, one("--sd-on-primary"), stop, 4.5);
    for (const stop of hexes(t["--sd-gold-grad"])) check(`text on the Mark button ${stop}`, one("--sd-on-gold"), stop, 4.5);
    for (const stop of hexes(t["--sd-you-grad"])) check(`text on the "you" card ${stop}`, one("--sd-on-you"), stop, 4.5);
    check("text on the LIVE badge", one("--sd-on-live"), one("--sd-live-fill"), 4.5);
    check("live dot on a card", one("--sd-live"), one("--sd-surface"), 3);
    // A status pill or a danger button sits on a card or straight on the page: its tint is checked over all three.
    for (const s of ["ok", "warn", "danger"]) {
      check(`${s} text on a card`, one(`--sd-${s}`), one("--sd-surface"), 4.5);
      for (const bg of ["--sd-bg", "--sd-surface", "--sd-surface-2"]) {
        check(`${s} text on its tint over ${bg}`, one(`--sd-${s}`), over(t[`--sd-${s}-bg`], one(bg)), 4.5);
      }
    }
    for (const bg of ["--sd-bg", "--sd-surface", "--sd-surface-2"]) {
      check(`primary text on its soft tint over ${bg}`, one("--sd-primary"), over(t["--sd-primary-soft"], one(bg)), 4.5);
    }
    check("text on a danger fill (swipe Remove)", one("--sd-on-danger"), one("--sd-danger"), 4.5);
    check("done tick on its green", one("--sd-surface"), one("--sd-ok"), 3);
    check("toast text (page colours swapped)", one("--sd-bg"), one("--sd-ink"), 4.5);
    check("primary text on its soft tint", one("--sd-primary"), over(t["--sd-primary-soft"], one("--sd-surface")), 4.5);
    check("focus ring against the page", one("--sd-focus"), one("--sd-bg"), 3);
    for (const stop of hexes(t["--sd-sky"]).slice(0, 3)) {
      check(`text on the sky ${stop}`, one("--sd-on-sky"), stop, 4.5);
      check(`accent text on the sky ${stop}`, one("--sd-on-sky-accent"), stop, 4.5);
    }
    // The admin sidebar (R4.1): its words on each of its stops, the current page's words on its highlight.
    for (const stop of hexes(t["--sd-side"])) {
      check(`sidebar words on ${stop}`, one("--sd-side-ink"), stop, 4.5);
      check(`sidebar secondary words on ${stop}`, one("--sd-side-ink-2"), stop, 4.5);
      check(`current page's words on its highlight over ${stop}`, one("--sd-side-active-ink"), over(t["--sd-side-active"], stop), 4.5);
      check(`a card's secondary words in the sidebar over ${stop}`, one("--sd-side-ink-2"), over(t["--sd-side-card"], stop), 4.5);
    }
    // An admin page's banner (R4.2): its words and its accent on each of its stops.
    for (const stop of hexes(t["--sd-banner"])) {
      check(`text on the banner ${stop}`, one("--sd-on-sky"), stop, 4.5);
      check(`accent text on the banner ${stop}`, one("--sd-on-sky-accent"), stop, 4.5);
    }
    // Only icons and large letters (19 px bold and up: tile letters, avatar initials) sit on the deity colours.
    for (const deity of ["sai", "krishna", "shiva", "devi", "rama", "ganesha", "other"]) {
      for (const stop of hexes(t[`--sd-deity-${deity}`])) check(`white icon on the ${deity} tile ${stop}`, one("--sd-on-tile"), stop, 3);
      // A bhajan's emblem (R7.2): the deity's ink on its tint, and the tint apart from the card it sits on.
      check(`${deity} emblem on its tint`, one(`--sd-deity-${deity}-ink`), one(`--sd-deity-${deity}-tint`), 3);
    }
    assert.deepEqual(failures, [], `${mode}:\n${failures.join("\n")}`);
  });
}

test("R0.1: both modes define the same colour tokens", () => {
  const colour = (vars) => Object.keys(vars).filter((k) => !(k in shared)).sort();
  assert.deepEqual(colour(MODES.Night), colour(MODES.Day));
});

test("R0.1: the new style sheets keep to the system's rules", () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith(".css")) files.push(path.join(dir, e.name));
    }
  };
  walk(DIR);
  const problems = [];
  for (const file of files) {
    const rel = path.relative(DIR, file).replace(/\\/g, "/");
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, "");
    // Colours come from tokens.css only (fonts.css has none).
    if (rel !== "tokens.css" && /#[0-9a-f]{3,8}\b|rgba?\(\s*\d/i.test(css)) problems.push(`${rel}: a raw colour; use a token`);
    // The font shorthand would reset the lining numbers that the base sets once.
    if (/(^|[;{\s])font\s*:/m.test(css)) problems.push(`${rel}: the font shorthand; use font-size, font-weight, font-family`);
    // Layers come from the scale.
    if (/z-index\s*:\s*-?\d/.test(css)) problems.push(`${rel}: a raw z-index; use a --sd-z-* token`);
    // !important only inside the reduced-motion rule.
    const withoutReducedMotion = css.replace(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\}\s*\}/g, "");
    if (/!important/.test(withoutReducedMotion)) problems.push(`${rel}: !important`);
  }
  assert.deepEqual(problems, []);
});

test("R4.6: every --sd-* name a style sheet uses is a token, or is set by a script (an undefined one draws nothing)", () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith(".css")) files.push(path.join(dir, e.name));
    }
  };
  walk(DIR);
  const sheets = files.map((f) => ({ rel: path.relative(DIR, f).split(path.sep).join("/"), css: read(f).replace(/\/\*[\s\S]*?\*\//g, "") }));
  const defined = new Set(sheets.flatMap((s) => [...s.css.matchAll(/(--sd-[a-z0-9-]+)\s*:/g)].map((m) => m[1])));
  const scripts = [];
  const walkJs = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walkJs(path.join(dir, e.name));
      else if (e.name.endsWith(".js")) scripts.push(fs.readFileSync(path.join(dir, e.name), "utf8"));
    }
  };
  walkJs(path.join(__dirname, "..", "public", "js"));
  const setByScript = (name) => scripts.some((js) => js.includes(`setProperty("${name}"`));
  const problems = [];
  for (const s of sheets) {
    for (const [, name] of s.css.matchAll(/var\(\s*(--sd-[a-z0-9-]+)/g)) {
      if (!defined.has(name) && !setByScript(name)) problems.push(`${s.rel}: ${name}`);
    }
  }
  assert.deepEqual([...new Set(problems)], []);
});
