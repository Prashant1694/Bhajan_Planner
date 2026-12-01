// Redesign R0.3: one icon sprite (public/images/icons.svg) and the view helper that inserts an icon by name
// (services/icons.js, app.locals.icon). Every icon a view names must be in the sprite, and an icon is hidden from
// screen readers unless it is given a label.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SPRITE = fs.readFileSync(path.join(ROOT, "public", "images", "icons.svg"), "utf8");
const { icon, ICON_NAMES, SPRITE_URL } = require("../services/icons");

function viewFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) viewFiles(p, out);
    else if (p.endsWith(".ejs")) out.push(p);
  }
  return out;
}

test("R0.3: the sprite is one SVG of uniquely named 24 px symbols, with nothing that runs", () => {
  assert.match(SPRITE, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const symbols = [...SPRITE.matchAll(/<symbol\b([^>]*)>/g)].map((m) => m[1]);
  assert.ok(symbols.length >= 60, `${symbols.length} symbols`);
  assert.equal((SPRITE.match(/<\/symbol>/g) || []).length, symbols.length, "every symbol is closed");
  const ids = symbols.map((attrs) => (attrs.match(/\bid="([a-z0-9-]+)"/) || [])[1]);
  assert.ok(ids.every(Boolean), "every symbol has an id");
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  // All 24 px (Sai's tile is the user's own picture, an image file: services/deityTone.js DEITY_ART).
  for (const attrs of symbols) assert.match(attrs, /viewBox="0 0 24 24"/);
  assert.doesNotMatch(SPRITE, /<script|\son[a-z]+=|javascript:|xlink:href="http|href="http/i);
  assert.deepEqual([...ICON_NAMES], ids, "the helper knows the sprite's names");
  // A filled icon (the active tab) has its outline twin.
  for (const id of ids.filter((n) => n.endsWith("-fill"))) assert.ok(ids.includes(id.slice(0, -5)), `${id} has an outline twin`);
});

test("R0.3: every icon a view asks for is in the sprite", () => {
  const missing = [];
  let used = 0;
  for (const file of viewFiles(path.join(ROOT, "views"))) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/\bicon\(\s*["']([^"']+)["']/g)) {
      used += 1;
      if (!ICON_NAMES.has(m[1])) missing.push(`${path.relative(ROOT, file)}: ${m[1]}`);
    }
  }
  assert.ok(used > 0, "the views use the helper");
  assert.deepEqual(missing, []);
});

test("R0.3: an icon is decorative unless labelled, and a label is escaped", () => {
  const plain = icon("home");
  assert.match(plain, /^<svg class="sd-icon" width="22" height="22" aria-hidden="true" focusable="false"/);
  assert.ok(plain.includes(`<use href="${SPRITE_URL}#home"></use>`));
  assert.match(SPRITE_URL, /^\/images\/icons\.svg\?v=\d+$/);

  const named = icon("bell", { label: 'Alerts "new" <b>', size: 18, className: "sd-x" });
  assert.match(named, /^<svg class="sd-icon sd-x" width="18" height="18" role="img" aria-label="Alerts &quot;new&quot; &lt;b&gt;"/);
  assert.doesNotMatch(named, /aria-hidden/);
});

test("R0.3: an unknown icon renders nothing and warns once", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal(icon("no-such-icon"), "");
  assert.equal(icon("no-such-icon"), "");
  assert.equal(warn.mock.callCount(), 1);
});

test("the scripts that rebuild an icon fall back to the sprite's current address", () => {
  const dir = path.join(ROOT, "public", "js");
  const files = fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".js"));
  let seen = 0;
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, String(f)), "utf8");
    for (const m of src.matchAll(/\/images\/icons\.svg\?v=[0-9.]+/g)) {
      seen++;
      assert.equal(m[0], SPRITE_URL, String(f));
    }
  }
  assert.ok(seen >= 2, "notifications.js and songbook.js");
});
