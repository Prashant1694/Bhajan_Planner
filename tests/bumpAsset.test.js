// Audit P4.10 (decided 2026-11-30: no build step, the safest choice): scripts/bump-asset.js bumps a changed file's
// ?v= everywhere it is linked and the service worker's CACHE_VERSION. Run on a copy of the views and sw.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { bump, nextVersion } = require("../scripts/bump-asset");

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bump-"));
  fs.mkdirSync(path.join(root, "views", "layouts"), { recursive: true });
  fs.mkdirSync(path.join(root, "public"), { recursive: true });
  fs.writeFileSync(path.join(root, "views", "app-shell.ejs"), '<script src="/js/notifications.js?v=6.11"></script>\n<link href="/css/<%= initialPageCss %>?v=6.13">\n');
  fs.writeFileSync(path.join(root, "views", "layouts", "main.ejs"), '<script src="/js/notifications.js?v=6.11"></script>\n');
  fs.writeFileSync(path.join(root, "public", "sw.js"), 'const CACHE_VERSION = "v6.33";\nconst PRECACHE = ["/js/notifications.js?v=6.11", "/js/other.js?v=1.9"];\n');
  return root;
}

test("P4.10: a file's version goes up by one everywhere it is linked, with the cache version", () => {
  const root = fixture();
  const lines = [];
  try {
    assert.equal(bump(["public/js/notifications.js"], (l) => lines.push(l), root), 0);
    const shell = fs.readFileSync(path.join(root, "views", "app-shell.ejs"), "utf8");
    const main = fs.readFileSync(path.join(root, "views", "layouts", "main.ejs"), "utf8");
    const sw = fs.readFileSync(path.join(root, "public", "sw.js"), "utf8");
    assert.match(shell, /notifications\.js\?v=6\.12"/);
    assert.match(main, /notifications\.js\?v=6\.12"/);
    assert.match(sw, /notifications\.js\?v=6\.12"/);
    assert.match(sw, /const CACHE_VERSION = "v6\.34";/);
    assert.match(sw, /other\.js\?v=1\.9"/, "other files keep their version");
    assert.match(shell, /initialPageCss %>\?v=6\.13/, "the page stylesheets' version is not touched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("P4.10: --check changes nothing; an unlinked file is named, not guessed", () => {
  const root = fixture();
  const before = fs.readFileSync(path.join(root, "public", "sw.js"), "utf8");
  const lines = [];
  try {
    assert.equal(bump(["--check", "public/js/notifications.js"], (l) => lines.push(l), root), 0);
    assert.equal(fs.readFileSync(path.join(root, "public", "sw.js"), "utf8"), before);
    assert.ok(lines.some((l) => /6\.11 -> 6\.12/.test(l)) && lines.some((l) => /nothing was written/.test(l)));
    const out = [];
    assert.equal(bump(["public/css/admin-page.css"], (l) => out.push(l), root), 1);
    assert.match(out.join("\n"), /not linked/);
    assert.equal(fs.readFileSync(path.join(root, "public", "sw.js"), "utf8"), before, "nothing bumped when nothing matched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("P4.10: the next version", () => {
  assert.equal(nextVersion("6.9"), "6.10");
  assert.equal(nextVersion("10.4"), "10.5");
  assert.equal(nextVersion("2"), "3");
});
