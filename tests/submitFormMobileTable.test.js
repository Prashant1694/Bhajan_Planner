const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

// Redesign R2.3: the Mark page shows the session's lineup as a list of rows (it was a six-column table that had to
// scroll sideways on a phone). Rows keep to the page's width: the list contains its own width (.sd-list). Since R7.7
// it is "Already marked", first on the page, each row with its deity's emblem.
test("views/submit-form.ejs: the lineup so far is a list of rows, in the plan's order", () => {
  const view = fs.readFileSync(path.join(__dirname, "../views/submit-form.ejs"), "utf8");
  const section = (view.match(/<aside class="sd-mark__side"[\s\S]*?<\/aside>/) || [])[0];
  assert.ok(section, "the lineup section");
  assert.ok(view.indexOf('<aside class="sd-mark__side"') < view.indexOf('<form method="post" action="/submit-form"'), "before the form");
  assert.match(section, /<ol class="sd-list sd-mark__lineup-list" role="list">/);
  assert.match(section, /<span class="sd-tile-icon sd-deity sd-deity--<%= deityTone\(row\.deity\) %>" aria-hidden="true"><%- deityEmblem\(row\.deity\) %><\/span>/);
  assert.doesNotMatch(section, /<table|<thead/, "no table");
  assert.match(section, /<span class="sd-row__title"><%= row\.title %><\/span>/);
  assert.match(section, /<%= row\.singer_name %>/);
  const components = fs.readFileSync(path.join(__dirname, "../public/css/sandhya/components.css"), "utf8");
  assert.match(components, /\.sd-list \{[^}]*contain: inline-size;/, "a list never widens the page");
  assert.ok(!fs.existsSync(path.join(__dirname, "../public/css/submit-glass.css")), "the old Mark styles are gone");
});

test("Cache busting: asset versions synchronized and sw.js revalidates CSS/JS fetches", () => {
  const appShell = fs.readFileSync(path.join(__dirname, "../views/app-shell.ejs"), "utf8");
  const mainLayout = fs.readFileSync(path.join(__dirname, "../views/layouts/main.ejs"), "utf8");
  const routerJs = fs.readFileSync(
    path.join(__dirname, "../public/js/app-shell-router.js"),
    "utf8"
  );
  const swJs = fs.readFileSync(path.join(__dirname, "../public/sw.js"), "utf8");

  // The versions agree (no number pinned: a bump does not break this test; audit P8.1).
  const v = (src, re) => (src.match(re) || [])[1];
  // Sandhya's base sheet is on every page (the old style.css is gone: redesign R6.2).
  const base = v(swJs, /"\/css\/sandhya\/base\.css\?v=([\d.]+)"/);
  const router = v(swJs, /"\/js\/app-shell-router\.js\?v=([\d.]+)"/);
  assert.ok(base && router, "the service worker precaches Sandhya's base sheet and the router");
  assert.equal(v(appShell, /\/css\/sandhya\/base\.css\?v=([\d.]+)"/), base);
  assert.equal(v(mainLayout, /\/css\/sandhya\/base\.css\?v=([\d.]+)"/), base);
  assert.equal(v(appShell, /\/js\/app-shell-router\.js\?v=([\d.]+)"/), router);
  // A page's stylesheet has the same version whether the layout or the router links it.
  const pageCss = v(routerJs, /const ASSET_VERSION = "([\d.]+)";/);
  assert.ok(pageCss);
  assert.equal(v(appShell, /\/css\/<%= initialPageCss %>\?v=([\d.]+)/), pageCss);
  assert.equal(v(mainLayout, /\/css\/<%= pageCSS %>\?v=([\d.]+)/), pageCss);
  assert.match(swJs, /const CACHE_VERSION = "v\d+\.\d+";/);
  assert.ok(swJs.includes('fetch(request, { cache: "no-cache" })'));
});
