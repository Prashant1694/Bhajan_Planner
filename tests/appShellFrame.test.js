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

// The frame only: what comes before the first pane and after the viewport that holds the panes (a page's own markup,
// which may have a <main> of its own, sits in its pane).
function frameOf(html) {
  const start = html.indexOf('<section id="pane-home"');
  const end = html.lastIndexOf("</main>");
  assert.ok(start > 0 && end > start, "the panes are there");
  return html.slice(0, start) + html.slice(end);
}

test("R1: the app bar names the organisation and holds the LIVE badge, the bell and the avatar", async () => {
  const res = await request(app).get("/");
  assert.equal(res.status, 200);
  const frame = frameOf(res.text);
  assert.match(frame, /<header class="sd-shell-bar sd-chrome shell-top-header" id="shellTopHeader" data-testid="app-header">/);
  // The organisation's name is the same in every language (marked English, so a reader speaks it as such).
  assert.match(frame, /<span class="sd-shell-bar__org" lang="en">SSSSO Gandhinagar<\/span>/);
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
  // A keyboard reaches the sheet's scrolling body, also when its page has nothing else to focus (redesign R6.2).
  assert.match(html, /<div class="sd-detail__body shell-detail-body" id="shellDetailBody" data-testid="detail-body" role="region" aria-labelledby="shellDetailTitle" tabindex="0"><\/div>/);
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
  // The whole frame: the shell template, the tanpura's controls, the notifications panel and the prompts.
  assert.doesNotMatch(frame, /\son(click|change|input|submit|keydown|load|error)=/);
  const order = ["/js/ui/ui.js", "/js/ui/prompts.js", "/js/tanpura.js", "/js/ui/tanpura-player.js", "/js/session-audio-player.js", "/js/live-stream-player.js", "/js/ui/now-playing.js", "/js/pwa.js", "/js/notifications.js", "/js/app-shell-router.js"];
  const at = order.map((src) => html.indexOf(`<script src="${src}?v=`));
  assert.ok(at.every((i) => i > 0), "every script is loaded");
  assert.deepEqual([...at].sort((a, b) => a - b), at, "in this order");
  // The tanpura's player is the player sheet's own (R2.6); the old floating widget is not in the app.
  assert.equal((html.match(/data-tanpura-root/g) || []).length, 1);
  assert.equal((html.match(/id="tanpuraFloatingWidget"/g) || []).length, 0);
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

test("R1.5: the install, reminders and what-is-new prompts are sheets in plain words; the old overlays are gone", async () => {
  const html = (await request(app).get("/")).text;
  const frame = frameOf(html);
  for (const [id, title] of [["pwaInstallOverlay", "pwaInstallTitle"], ["notifPromptOverlay", "notifPromptTitle"], ["whatsNewOverlay", "whatsNewTitle"]]) {
    assert.match(frame, new RegExp(`<dialog class="sd-sheet sd-chrome sd-prompt" id="${id}" aria-labelledby="${title}" data-testid="prompt-[a-z-]+">`), id);
    assert.match(frame, new RegExp(`<h2 class="sd-title-3" id="${title}" tabindex="-1" autofocus>`), `${id} is named by its heading, which takes focus`);
    assert.equal((frame.match(new RegExp(`id="${id}"`, "g")) || []).length, 1, `${id} once`);
  }
  assert.doesNotMatch(frame, /pwa-install-overlay|notif-prompt-overlay|whatsNewCard|pwaBannerSize|App size/, "the old overlays are gone");
  assert.doesNotMatch(html, /\/css\/pwa\.css/, "and their styles");
  assert.doesNotMatch(frame, /id="notifBellBtn"/, "the bell is the app bar's");
  const prompts = frame.slice(frame.indexOf('<dialog class="sd-sheet sd-chrome sd-prompt"'), frame.indexOf('<div class="sd-toasts'));
  // Plain words (audit Appendix A), not developer words, in what the prompts say (their text, not their markup).
  const text = prompts.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(text, /HTTPS|native app|notification bar|identity|one-time request|Enable Notifications|numeric|&mdash;/i);
  for (const words of [">Install<", ">Not now<", ">Turn on reminders<", ">Got it<", ">Open my Hub<", ">4 numbers<"]) assert.ok(prompts.includes(words), words);
  assert.match(prompts, /id="notifPromptEnableBtn" disabled>/, "reminders wait for a name and a PIN");
  assert.match(prompts, /id="notifPromptPinError" role="alert" hidden>/);
  assert.match(prompts, /<a class="sd-btn [^"]+" href="\/singer\/hub" id="whatsNewHubBtn">/);
  assert.match(prompts, /data-action="sheet-close" id="whatsNewDismissBtn" data-testid="prompt-whats-new-ok"/);
});

test("R1.5 and R6.2: off the shell only the install banner stays; the old bell, reminders and What's New are gone", async () => {
  const html = (await request(app).get("/?standalone=1")).text;
  assert.match(html, /<div class="pwa-install-overlay" id="pwaInstallOverlay">/);
  assert.doesNotMatch(html, /App size|pwaBannerSize/);
  assert.doesNotMatch(html, /id="notifPromptOverlay"|id="notifBellBtn"|id="notifPanel"|id="whatsNewOverlay"|whats-new\.js/);
  assert.doesNotMatch(html, /floating-theme-toggle|id="themeToggle"/, "the old floating theme toggle is gone");
  assert.match(html, /<div id="top-nav-bar" class="sd-nav-progress" aria-hidden="true">/, "the page-load bar is Sandhya's");
  assert.doesNotMatch(html, /<dialog[^>]+sd-prompt/);
});

test("R1.3: every page that opens in the detail sheet names itself (the sheet's title), none says only Bhajan Planner", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const bhajan = await MasterBhajan.create({ title: "R13 Title Bhajan", deity: "Sai", shruti: "5", is_active: true });
  require("../services/catalogCache").invalidateMasterCache();
  const singer = request.agent(app);
  const login = await singer.get("/singer/login");
  const ok = await singer.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(ok.status, 200);
  const titles = {};
  for (const route of ["/my-activity", "/my-reports", "/notification-settings", "/bulletins", "/database", `/bhajan/${bhajan.id}`]) {
    const res = await singer.get(route);
    assert.equal(res.status, 200, route);
    const m = res.text.match(/<div class="shell-fragment-root" data-page-title="([^"]*)"/);
    titles[route] = m ? m[1].replace(/\s*\|\s*Bhajan Planner.*$/i, "").trim() : null;
  }
  for (const [route, title] of Object.entries(titles)) assert.ok(title && title !== "Bhajan Planner", `${route}: ${title}`);
  assert.equal(titles["/my-activity"], "My activity");
});

test("R1: the bell opens the notifications as a sheet, with its tools; the old panel and its overlay are not in the shell", async () => {
  const frame = frameOf((await request(app).get("/")).text);
  assert.match(frame, /<dialog class="sd-sheet sd-chrome sd-notif-sheet" id="notifPanel" aria-labelledby="notifPanelTitle" data-testid="notifications-sheet">/);
  assert.match(frame, /<h2 class="sd-title-3" id="notifPanelTitle" tabindex="-1" autofocus>Notifications<\/h2>/);
  assert.match(frame, /<a class="sd-icon-btn" href="\/notification-settings" aria-label="Notification settings">/);
  assert.match(frame, /<a class="sd-icon-btn" href="\/my-reports" aria-label="Your reports and feedback">/);
  assert.match(frame, /id="notifCloseBtn" data-action="sheet-close" aria-label="Close"/);
  assert.match(frame, /<div class="sd-notif-sheet__body" id="notifPanelBody"><\/div>/);
  assert.match(frame, /id="notifPushBannerBtn">Turn on</);
  assert.doesNotMatch(frame, /class="notif-panel"|notif-overlay|id="notifOverlay"/);

  // Off the shell there is no bell: the old panel went with the old sheets (redesign R6.2).
  const standalone = (await request(app).get("/?standalone=1")).text;
  assert.doesNotMatch(standalone, /id="notifPanel"|notif-panel|sd-notif-sheet/);
});

test("R1: the notifications sheet draws only icons that are in the sprite, and says times in words", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { ICON_NAMES } = require("../services/icons");
  const js = fs.readFileSync(path.join(__dirname, "..", "public", "js", "notifications.js"), "utf8");
  const start = js.indexOf("const NOTIF_ICONS = {");
  assert.ok(start > 0);
  const names = [...js.slice(start, js.indexOf("};", start)).matchAll(/:\s*"([a-z0-9-]+)"/g)].map((m) => m[1]);
  for (const m of js.matchAll(/(?:spriteIcon|sheetNote)\(\s*"([a-z0-9-]+)"/g)) names.push(m[1]);
  names.push("bell"); // a type with no icon of its own
  assert.ok(names.length >= 7);
  for (const name of names) assert.ok(ICON_NAMES.has(name), `icon ${name}`);
  assert.doesNotMatch(js, /`\$\{diff(Min|Hr|Day)\}[mhd] ago`/, "no 5m / 2h / 3d");
  assert.doesNotMatch(js, /notification bar|bar notifications|like WhatsApp/i, "plain words for getting them on the phone");
});
