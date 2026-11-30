// Redesign R1: the app shell's frame. The app bar ("SSSSO Gandhinagar", the LIVE badge, the bell, the avatar), the dock
// (now playing, the four tabs, the Mark button), the desktop rail, the detail sheet over the tabs and the player sheet.
// Rendered with the shell on (BP_TEST_SHELL), as a visitor, a singer and an admin.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

process.env.BP_TEST_SHELL = "1";

let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}

// The frame only: what comes before the first pane and after the last one (a page's own markup sits in its pane).
function frameOf(html) {
  const start = html.indexOf('<section id="pane-home"');
  const end = html.indexOf("</main>", start);
  assert.ok(start > 0 && end > start, "the panes are there");
  return html.slice(0, start) + html.slice(end);
}

test("R1: the app bar names the organisation and holds the LIVE badge, the bell and the avatar", async () => {
  const res = await request(app).get("/");
  assert.equal(res.status, 200);
  const frame = frameOf(res.text);
  assert.match(frame, /<header class="sd-shell-bar sd-chrome shell-top-header" id="shellTopHeader" data-testid="app-header">/);
  assert.match(frame, /<span class="sd-shell-bar__org">SSSSO Gandhinagar<\/span>/);
  assert.match(frame, /id="shellLivePill" data-testid="live-pill" hidden/, "the LIVE badge waits for a stream");
  assert.match(frame, /id="shellNotifBtn" data-testid="header-notifications" aria-label="Notifications"/);
  assert.match(frame, /id="shellNotifBadge" hidden/);
  assert.match(frame, /<a class="sd-shell-avatar" id="shellSingerPill" href="\/singer\/login" aria-label="Sign in">/, "a visitor's avatar signs in");
  assert.doesNotMatch(frame, /shellThemeToggle|shellReportBtn|mobileBottomCapsule|shellSidebar|desktopNav/, "the old header buttons, capsule and sidebar are gone");
});

test("R1: the dock has the four tabs (the active one marked), the Mark button and a hidden now-playing bar", async () => {
  const frame = frameOf((await request(app).get("/master-bank")).text);
  const tabs = [...frame.matchAll(/<a class="sd-tab" href="([^"]+)" id="tab-btn-(\w+)" data-nav-tab="(\w+)" data-testid="([\w-]+)"( aria-current="page")?>/g)];
  assert.deepEqual(
    tabs.map((m) => [m[1], m[3], m[4], Boolean(m[5])]),
    [
      ["/", "home", "nav-home", false],
      ["/master-bank", "bank", "nav-songbook", true],
      ["/plan-view", "plan", "nav-plan", false],
      ["/singer/hub", "hub", "nav-hub", false]
    ]
  );
  assert.match(frame, /<a class="sd-fab" href="\/submit-form" id="tab-btn-singer" data-nav-tab="singer" data-testid="nav-mark">/);
  assert.match(frame, /class="sd-tabbar bp-blur" id="sdTabbar" aria-label="Tabs"/);
  assert.match(frame, /<div class="sd-nowplaying sd-shell-np bp-blur" id="sdNowPlaying" data-testid="now-playing" hidden>/);
  assert.match(frame, /data-action="player-toggle"/);
  assert.match(frame, /data-action="player-open"/);
});

test("R1: the desktop rail has the tabs, Mark and the other pages; the archives mark their entry", async () => {
  const frame = frameOf((await request(app).get("/database")).text);
  const rail = frame.slice(frame.indexOf('<nav class="sd-rail sd-shell-rail sd-chrome"'), frame.indexOf("</nav>", frame.indexOf("sd-shell-rail")));
  for (const label of ["Home", "Songbook", "Live Plan", "My Hub", "Mark a bhajan", "Archives", "Bulletins", "Report an issue", "Coordinator sign-in"]) {
    assert.ok(rail.includes(label), label);
  }
  assert.match(rail, /href="\/database" data-nav-route="\/database" aria-current="page"/);
  assert.doesNotMatch(rail, /data-nav-tab="plan" aria-current="page"/, "the tab is not marked while its own entry is");
});

test("R1: the detail sheet sits outside the panes, hidden, closes by data-action; the player sheet has a slot per source", async () => {
  const html = (await request(app).get("/")).text;
  const viewportEnd = html.indexOf("</main>");
  const sheetAt = html.indexOf('id="shellDetailSheet"');
  assert.ok(sheetAt > viewportEnd, "the sheet is outside the panes' box");
  assert.match(html, /<aside id="shellDetailSheet" data-testid="detail-sheet" class="sd-detail shell-detail-sheet" role="dialog" aria-modal="true" aria-labelledby="shellDetailTitle" aria-hidden="true" data-close-action="detail-close">/);
  assert.match(html, /<div class="sd-detail-scrim" data-action="detail-close" aria-hidden="true"><\/div>/);
  assert.match(html, /<h2 class="sd-detail__title" id="shellDetailTitle" tabindex="-1">/);
  assert.match(html, /<div class="sd-detail__body shell-detail-body" id="shellDetailBody" data-testid="detail-body"><\/div>/);
  assert.match(html, /<dialog class="sd-sheet sd-chrome sd-player-sheet" id="sdPlayerSheet"/);
  for (const id of ["sdPlayerLive", "sdPlayerSession", "sdPlayerTanpura"]) assert.match(html, new RegExp(`id="${id}"[^>]*hidden`), id);
  assert.match(html, /<div class="sd-toasts sd-chrome" role="status" aria-live="polite"><\/div>/, "one toast place");
});

test("R1: the frame has no inline handlers, sets the theme before the styles and loads its scripts before the router", async () => {
  const html = (await request(app).get("/")).text;
  const frame = frameOf(html);
  const head = html.slice(0, html.indexOf("</head>"));
  assert.ok(head.indexOf("/js/ui/theme-init.js") < head.indexOf('rel="stylesheet"'));
  assert.doesNotMatch(head, /<style/, "no inline style block (the old critical one is gone)");
  // The frame's own markup: the shell template and the tanpura's controls (prompts are restyled in R1.5).
  const own = frame.slice(0, frame.indexOf('<div class="pwa-install-overlay"')) + frame.slice(frame.indexOf('<div class="sd-toasts'));
  assert.doesNotMatch(own, /\son(click|change|input|submit|keydown)=/);
  const order = ["/js/ui/ui.js", "/js/tanpura.js", "/js/session-audio-player.js", "/js/live-stream-player.js", "/js/ui/now-playing.js", "/js/app-shell-router.js"];
  const at = order.map((src) => html.indexOf(`<script src="${src}?v=`));
  assert.ok(at.every((i) => i > 0), "every script is loaded");
  assert.deepEqual([...at].sort((a, b) => a - b), at, "in this order");
  assert.equal((html.match(/id="tanpuraFloatingWidget"/g) || []).length, 1);
});

test("R1: a signed-in singer's avatar shows their initial and opens My Hub; an admin also gets the admin portal", async () => {
  const singer = request.agent(app);
  const login = await singer.get("/singer/login");
  const ok = await singer.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(ok.status, 200);
  const frame = frameOf((await singer.get("/")).text);
  assert.match(frame, /<a class="sd-shell-avatar" id="shellSingerPill" href="\/singer\/hub" data-nav-tab="hub" aria-label="My Hub, [^"]+">/);
  assert.match(frame, /<span class="sd-avatar sd-tone-other" id="shellSingerPillInitial" aria-hidden="true">[A-Z]<\/span>/);
  assert.doesNotMatch(frame, /data-testid="nav-admin"/);

  const admin = request.agent(app);
  const form = await admin.get("/admin-login");
  await admin.post("/admin-login").type("form").send({ username: process.env.SUPER_ADMIN_USER, password: process.env.SUPER_ADMIN_PASS, _csrf: csrfOf(form.text) });
  const adminFrame = frameOf((await admin.get("/")).text);
  assert.match(adminFrame, /<a class="sd-icon-btn" href="\/admin" data-no-shell="1" data-testid="nav-admin">/);
  assert.match(adminFrame, /href="\/admin" data-no-shell="1">[\s\S]*?Admin portal<\/a>/, "the rail's foot opens the admin portal");
});

test("R1: the testing-only theme switch is offered on the development site only", async (t) => {
  assert.doesNotMatch((await request(app).get("/")).text, /bp-theme-switch/);
  const before = process.env.PWA_APP_VARIANT;
  process.env.PWA_APP_VARIANT = "development";
  t.after(() => {
    if (before === undefined) delete process.env.PWA_APP_VARIANT;
    else process.env.PWA_APP_VARIANT = before;
  });
  assert.match((await request(app).get("/")).text, /<meta name="bp-theme-switch" content="1">/);
});
