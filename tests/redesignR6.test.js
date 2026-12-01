// Redesign R6.1: no inline script or handler anywhere, so the strict script policy can be switched on. The pages'
// scripts are files (data stays in JSON blocks); the strict policy is reported, not enforced, on the development site
// first, and what a browser would block reaches /csp-report.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n?/g, "\n");

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function views() {
  const out = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith(".ejs")) out.push(path.join(dir, e.name));
    }
  })(path.join(ROOT, "views"));
  return out;
}

test("R6.1: no view has an inline script (JSON data blocks aside) or an inline handler", () => {
  const found = [];
  for (const file of views()) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/<script\b([^>]*)>/g)) {
      if (/\bsrc=/.test(m[1]) || /type="application\/(ld\+)?json"/.test(m[1])) continue;
      found.push(`${path.relative(ROOT, file)}: <script${m[1]}>`);
    }
    const handler = text.match(/<[a-z][^>]*\son(click|change|input|submit|load|error|keydown|keyup|focus|blur|mouse\w+|touch\w+)=["']/i);
    if (handler) found.push(`${path.relative(ROOT, file)}: ${handler[0].slice(0, 80)}`);
  }
  assert.deepEqual(found, []);
});

test("R6.1: the pages' scripts are files the shell sets up; the shell's start-up data is a JSON block", () => {
  const script = read("public/js/script.js");
  for (const name of ["BPHome", "BPPlanView", "BPSingerLogin"]) {
    assert.match(script, new RegExp(`window\\.${name}\\.init\\(root\\)`), `${name} runs when the shell mounts its page`);
  }
  assert.match(read("views/dashboard.ejs"), /<script src="\/js\/home\.js\?v=\d+"><\/script>/);
  assert.match(read("views/plan-view.ejs"), /<script type="application\/json" data-role="plan-data">/);
  assert.match(read("views/singer-login.ejs"), /<script src="\/js\/singer-login\.js\?v=\d+"><\/script>/);
  const shell = read("views/app-shell.ejs");
  assert.ok(shell.indexOf('id="shellBoot"') < shell.indexOf('<script src="/js/ui/shell-boot.js'), "the data before its script");
  assert.ok(shell.indexOf("/js/ui/shell-boot.js") < shell.indexOf("/js/ui/ui.js"), "and both before every other script");
  const boot = read("public/js/ui/shell-boot.js");
  assert.match(boot, /localStorage\.setItem\("bp_singer_id"/);
  assert.match(boot, /window\.__SHELL_BOOT__ = \{/);
  // The old Songbook's row editor built buttons with inline handlers; nothing used it any more.
  assert.doesNotMatch(script, /function editMasterRow|onclick=/);
});

test("R6.1: the strict script policy is reported (not enforced) on the development site, and its reports are taken", async () => {
  const dev = await request(app).get("/about").set("Host", "bhajanschedular-development.up.railway.app");
  assert.equal(dev.headers["content-security-policy-report-only"], "script-src 'self' https://accounts.google.com; script-src-attr 'none'; report-uri /csp-report");
  assert.ok(dev.headers["content-security-policy"], "the enforced policy stays");
  const live = await request(app).get("/about").set("Host", "bhajans.example.org");
  assert.equal(live.headers["content-security-policy-report-only"], undefined, "not on the live site yet");

  const report = await request(app)
    .post("/csp-report")
    .set("Content-Type", "application/csp-report")
    .send(JSON.stringify({ "csp-report": { "document-uri": "https://x/", "violated-directive": "script-src-attr", "blocked-uri": "inline" } }));
  assert.equal(report.status, 204);
});

test("R6.2: a list row whose title is a link keeps its buttons above that link", () => {
  // The link covers the whole row (components.css .sd-row__link::after); the row's other buttons sit in a raised
  // group, .sd-row__trail or .sd-admin-list__actions (the admins' bulletin list had Pin, Publish and Archive under it).
  assert.match(read("public/css/sandhya/components.css"), /\.sd-row__trail \{[^}]*position: relative;[^}]*z-index: var\(--sd-z-raised\);/);
  assert.match(read("public/css/sandhya/pages/admin.css"), /\.sd-admin-list__actions \{\s*position: relative;\s*z-index: var\(--sd-z-raised\);/);
  const bad = [];
  for (const file of views()) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/<li class="sd-row[^"]*"[^>]*>([\s\S]*?)<\/li>/g)) {
      const row = m[1];
      // (A button may itself be the row's link: Home's "Add the app" row.)
      const control = /<button(?![^>]*sd-row__link)|<form/;
      if (!/sd-row__link/.test(row) || !control.test(row)) continue;
      const group = row.search(/sd-row__trail|sd-admin-list__actions/);
      const firstControl = row.search(control);
      if (group < 0 || firstControl < group) bad.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual([...new Set(bad)], []);
});

test("R6.4: a keyboard can skip the rail and the app bar to the page, in the app and on the admin pages", () => {
  const firstLink = (html) => (html.slice(html.indexOf("<body")).match(/<(a|button|input|select|textarea)\b[^>]*>/) || [""])[0];
  const shell = read("views/app-shell.ejs");
  assert.equal(firstLink(shell), '<a class="sd-skip" href="#shellViewport" data-action="skip-to-page">', "the shell's first stop");
  assert.match(shell, /<main class="[^"]*sd-skip-target" id="shellViewport" tabindex="-1">/);
  const main = read("views/layouts/main.ejs");
  const frame = main.slice(main.indexOf("<%# The admin frame"));
  // (past the top bar too: it is inside <main>; the page's own part takes focus)
  assert.equal(firstLink(frame.replace(/^[\s\S]*?%>/, "<body>")), '<a class="sd-skip" href="#adminPage" data-action="skip-to-page">', "the admin frame's first stop");
  assert.match(main, /<div class="page-body sd-skip-target" id="adminPage" tabindex="-1"><%- body %><\/div>/);
  // The link moves focus without a #hash in the address (public/js/ui/ui.js), and shows only while it has focus.
  assert.match(read("public/js/ui/ui.js"), /on\("skip-to-page", function \(el, e\) \{[\s\S]*?e\.preventDefault\(\);\s*target\.focus\(\);/);
  assert.match(read("public/css/sandhya/components.css"), /\.sd-skip \{[\s\S]*?transform: translateY\(-200%\);[\s\S]*?\.sd-skip:focus \{\s*transform: none;/);
});

test("R6.4: the studio's muted text and the admin page body pass the scan (contrast; no empty scroll box)", () => {
  assert.match(read("public/css/live-stream-studio.css"), /--studio-text-muted: #6a6490;/);
  assert.match(read("public/css/sandhya/pages/admin.css"), /\.sd-admin__main \.page-body \{[^}]*overflow-x: clip;/);
  // ... so the page scrolls in the frame's column, where the top bar keeps its own height (it was squeezed 7 px).
  assert.match(read("public/css/sandhya/pages/admin.css"), /\.sd-admin-top \{[^}]*flex: none;/);
});
