// The service worker serves versioned CSS/JS (?v=) from its cache (audit Q3), so its precache list
// must name the versions the pages really use: a precached URL that no page requests is a dead
// download, and an outdated one is a stale file. Also checks the caching rules themselves.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const sw = fs.readFileSync(path.join(ROOT, "public/sw.js"), "utf8");

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(ejs|js)$/.test(e.name) ? [path.join(dir, e.name)] : []
  );
}

test("every versioned file in the precache list is the version the pages request", () => {
  // The views, the router, native-ui.js (it fetches the sheet window with the first sheet), and the installed app's
  // static launch screen (redesign R7.4).
  const others = ["public/js/app-shell-router.js", "public/js/native-ui.js", "public/launch.html"].map((f) => path.join(ROOT, f));
  const pages = [...walk(path.join(ROOT, "views")), ...others].map((f) => fs.readFileSync(f, "utf8"));
  const precached = [...sw.matchAll(/"(\/(?:css|js)\/[^"?]+)\?v=([^"]+)"/g)].map((m) => ({ file: m[1], v: m[2] }));
  assert.ok(precached.length > 10);
  for (const { file, v } of precached) {
    assert.ok(fs.existsSync(path.join(ROOT, "public", file)), `${file} exists`);
    const used = pages.some((text) => text.includes(`${file}?v=${v}`));
    assert.ok(used, `sw.js precaches ${file}?v=${v}, but no page requests that version`);
  }
  for (const url of [...sw.matchAll(/"(\/fonts\/[^"]+)"/g)].map((m) => m[1])) {
    assert.ok(fs.existsSync(path.join(ROOT, "public", url)), `${url} exists`);
  }
});

test("versioned CSS/JS come from the cache with background refresh; pages never do", () => {
  assert.match(sw, /url\.searchParams\.has\("v"\)/, "a branch for versioned assets");
  assert.match(sw, /REVALIDATE_AFTER_MS = 60 \* 60 \* 1000/);
  assert.match(sw, /navigationPreload\.enable\(\)/);
  assert.match(sw, /event\.preloadResponse/);
  assert.match(sw, /cache\.add\(new Request\(url, \{ cache: "no-cache" \}\)\)/, "precache revalidates");
  assert.ok(!/fonts\.(googleapis|gstatic)\.com/.test(sw), "no third-party font hosts");
});
