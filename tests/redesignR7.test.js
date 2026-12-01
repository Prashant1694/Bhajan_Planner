// Redesign R7: after the user's review of the new look on a phone (2026-12-01).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("R7.4: the installed app opens on the launch screen, kept by the service worker, with no inline script", () => {
  const html = read("public/launch.html");
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/, "no inline script");
  assert.doesNotMatch(html, /\son[a-z]+=|\sstyle="/, "no inline handlers or styles");
  assert.match(html, /<div class="sd-launch__mark" role="img" aria-label="Bhajan Planner is opening">/);
  assert.match(html, /<main class="sd-launch__stage" aria-busy="true">/);

  // Every file it links is in the precache list at the same version, so it shows at once, offline too.
  const sw = read("public/sw.js");
  const links = [...html.matchAll(/(?:href|src)="(\/[^"]+\?v=[^"]+)"/g)].map((m) => m[1]);
  assert.ok(links.length >= 5, links.join(" "));
  for (const link of links) assert.ok(sw.includes(`"${link}",`), `${link} is precached`);
  assert.ok(sw.includes('  "/launch.html",'), "the launch screen is precached");
  assert.match(sw, /request\.mode === "navigate" && url\.pathname === "\/launch\.html"\) \{\s*event\.respondWith\(caches\.match\("\/launch\.html"\)/);
  // ... and the layouts link the same versions of the shared files.
  const shell = read("views/app-shell.ejs");
  for (const link of links.filter((l) => /tokens|fonts|theme-init/.test(l))) assert.ok(shell.includes(link), `${link} as in the app`);

  for (const file of ["public/manifest.json", "public/manifest.dev.json"]) {
    const m = JSON.parse(read(file));
    assert.equal(m.start_url, "/launch.html", file);
    assert.match(m.id, /^bhajan-planner-(dev-)?ssso-gn$/, "the app keeps its identity (an id, so a new start_url is the same app)");
    for (const s of m.shortcuts) assert.match(s.url, /^\/launch\.html\?to=\/[a-z-]+$/, `${file}: ${s.url}`);
  }
});

test("R7.4: the launch screen goes on to a page of this app only, after its first frame, without a Back entry", () => {
  const src = read("public/js/launch.js");
  const go = (search) => {
    let replaced = null;
    let frame = null;
    const sandbox = {
      URLSearchParams,
      window: {
        location: { search, replace: (u) => (replaced = u) },
        requestAnimationFrame: (fn) => (frame = fn),
        setTimeout: (fn) => fn()
      }
    };
    vm.runInNewContext(src, sandbox);
    assert.equal(replaced, null, "nothing before the first frame");
    frame();
    return replaced;
  };
  assert.equal(go(""), "/");
  assert.equal(go("?to=/master-bank"), "/master-bank");
  assert.equal(go("?to=/plan-view?date=2026-12-03"), "/plan-view?date=2026-12-03");
  assert.equal(go("?to=//elsewhere.example"), "/", "never another site");
  assert.equal(go("?to=https://elsewhere.example/"), "/");
  assert.equal(go("?to=/\\elsewhere.example"), "/");
  assert.equal(go("?to=javascript:alert(1)"), "/");
});

test("R7.4: the old splash is gone (photo, quote, timer), and nothing loads it", () => {
  for (const gone of ["views/partials/loading.ejs", "public/css/loading.css", "public/js/loading.js", "public/js/loading-init.js", "public/images/loading/image_1_bg.png"]) {
    assert.equal(fs.existsSync(path.join(ROOT, gone)), false, `${gone} is gone`);
  }
  const main = read("views/layouts/main.ejs");
  assert.doesNotMatch(main, /showLoader|loading\.css|loading\.js|partials\/loading/);
  assert.doesNotMatch(read("public/sw.js"), /\/css\/loading\.css|\/js\/loading\.js/);
  for (const file of fs.readdirSync(path.join(ROOT, "controllers"))) {
    assert.doesNotMatch(read(path.join("controllers", file)), /showLoader/, file);
  }
  // The launch screen moves only transform and opacity, and stands still with reduced motion.
  const css = read("public/css/sandhya/launch.css");
  for (const m of css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g)) {
    for (const prop of m[1].matchAll(/^\s+([a-z-]+):/gm)) assert.ok(["transform", "opacity"].includes(prop[1]), `animates ${prop[1]}`);
  }
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.sd-launch__halo,[\s\S]*?animation: none !important;/);
});
