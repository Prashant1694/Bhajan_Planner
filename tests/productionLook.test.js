// 2026-12-25: the first release of the new app was blank on the live site only. theme-init.js marks <html> with
// data-theme-switch="off" there, and ui.js hid whatever carried the mark. The browser test of the production look is
// tests/e2e/production.js; this one catches the same mistake with any mark, without a browser.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const JS = path.join(__dirname, "..", "public", "js");
const files = fs
  .readdirSync(JS, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".js") && !f.startsWith("vendor"))
  .map((f) => ({ name: f, code: fs.readFileSync(path.join(JS, f), "utf8") }));

// The selectors in a script that look for a mark and would find <html> too.
function findsTheWholePage(code, mark) {
  const found = [];
  for (const m of code.matchAll(/\b(?:querySelector(?:All)?|closest|matches)\(\s*(?:[\w.]+,\s*)?(["'`])((?:(?!\1).)*)\1|=\s*(["'`])((?:(?!\3).)*)\3;/g)) {
    for (const part of (m[2] || m[4] || "").split(",")) {
      if (new RegExp(`\\[${mark}[\\]=~^$*|]`).test(part) && !/^\s*(html|:root)\b|:not\(html\)|:not\(:root\)/.test(part)) found.push(part.trim());
    }
  }
  return found;
}

test("no script looks for a mark that <html> carries without leaving <html> out", () => {
  const marks = new Set();
  for (const { code } of files) for (const m of code.matchAll(/\b(?:html|documentElement)\.(?:setAttribute|toggleAttribute)\(\s*"(data-[\w-]+)"/g)) marks.add(m[1]);
  assert.ok(marks.has("data-theme-switch") && marks.has("data-text-size"), [...marks].join(", "));
  const wrong = [];
  for (const mark of marks) for (const { name, code } of files) for (const s of findsTheWholePage(code, mark)) wrong.push(`${name}: ${s}`);
  assert.deepEqual(wrong, []);
  // The mistake itself, both ways it was written.
  assert.deepEqual(findsTheWholePage('var a = scope.querySelectorAll("[data-theme-switch]");', "data-theme-switch"), ["[data-theme-switch]"]);
  assert.deepEqual(findsTheWholePage('var S = "[data-theme-switch]";', "data-theme-switch"), ["[data-theme-switch]"]);
});
