// Redesign R0.4: the style guide (/admin/design) is for super admins, shows every component by day and by night in
// the Sandhya frame (views/layouts/sandhya.ejs), runs no inline script, and its references all resolve. The theme
// switch is offered on the development site only.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function csrfOf(html) {
  const m = html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/) || html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/);
  return m ? m[1] : "";
}

async function adminAgent(username, password) {
  const agent = request.agent(app);
  const form = await agent.get("/admin-login");
  await agent.post("/admin-login").type("form").send({ username, password, _csrf: csrfOf(form.text) });
  return agent;
}

const superAdmin = () => adminAgent(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS);

test("R0.4: only a super admin sees the style guide", async () => {
  const visitor = await request(app).get("/admin/design");
  assert.notEqual(visitor.status, 200);
  assert.doesNotMatch(visitor.text, /sd-guide/);

  const regular = await adminAgent("regular_admin", "AdminPass#12345");
  const refused = await regular.get("/admin/design");
  assert.notEqual(refused.status, 200);
  assert.doesNotMatch(refused.text, /sd-guide/);

  const res = await (await superAdmin()).get("/admin/design");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/html/);
});

test("R0.4: the page is in the Sandhya frame, both modes side by side, with no inline script", async () => {
  const html = (await (await superAdmin()).get("/admin/design")).text;
  const head = html.slice(0, html.indexOf("</head>"));
  for (const href of [
    "/css/sandhya/fonts.css?v=",
    "/css/sandhya/tokens.css?v=",
    "/css/sandhya/base.css?v=",
    "/css/sandhya/components.css?v=",
    "/css/sandhya/pages/design.css?v="
  ]) {
    assert.ok(head.includes(`<link rel="stylesheet" href="${href}`), `${href} in <head>`);
  }
  assert.ok(head.indexOf("/js/ui/theme-init.js") < head.indexOf("/css/sandhya/tokens.css"), "the theme is set before the styles");
  assert.match(html, /<body class="sd-root">/);
  assert.match(html, /<section class="sd-root sd-guide__col" data-theme="light"/);
  assert.match(html, /<section class="sd-root sd-guide__col" data-theme="dark"/);
  assert.doesNotMatch(html, /&&<>&&/, "the head block was taken out of the body");
  // Today's sheets carry versions like ?v=6.13; Sandhya's count 1, 2, 3 (tokens.css reached 6 in R7.2).
  assert.doesNotMatch(html, /\.css\?v=6\.\d|app-shell|native\.css/, "none of today's style sheets");

  // Every script is a file: the frame's own (/js/ui/) and the page language's phrases (/i18n/<lang>.js, multilingual module).
  for (const tag of html.match(/<script\b[^>]*>/g) || []) assert.match(tag, /\ssrc="\/(js\/ui|i18n)\//, `no inline script: ${tag}`);
  assert.doesNotMatch(html, /\son(click|change|input|submit|load)=/i, "no inline handlers");
});

test("R0.4: ids are unique and every reference to one resolves", async () => {
  const html = (await (await superAdmin()).get("/admin/design")).text;
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(dupes, [], "duplicate ids");
  const known = new Set(ids);
  const refs = [
    ...[...html.matchAll(/\s(?:for|aria-labelledby|aria-describedby|data-target)="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)),
    ...[...html.matchAll(/\shref="#([^"]+)"/g)].map((m) => m[1])
  ];
  assert.ok(refs.length > 40);
  assert.deepEqual(refs.filter((r) => !known.has(r)), [], "references to missing ids");
});

test("R0.4: every component and every icon is on the page", async () => {
  const html = (await (await superAdmin()).get("/admin/design")).text;
  const components = [
    "sd-btn--primary", "sd-btn--ghost", "sd-btn--danger", "sd-btn--gold", "sd-icon-btn--glass", "sd-chip", "sd-key",
    "sd-tempo", "sd-status--open", "sd-status--locked", "sd-status--live", "sd-status--published", "sd-live-badge",
    "sd-badge", "sd-avatar", "sd-avatars", "sd-tile-icon", "sd-tiles", "sd-card--glass", "sd-datebox", "sd-countdown",
    "sd-offer", "sd-you", "sd-stat", "sd-empty", "sd-list", "sd-row__actions", "sd-az", "sd-timeline", "sd-drag",
    "sd-search", "sd-input", "sd-select", "sd-toggle", "sd-segmented", "sd-dial", "sd-pin", "sd-pad", "sd-appbar",
    "sd-large-title", "sd-tabbar", "sd-fab", "sd-rail", "sd-nowplaying", "sd-wave", "sd-sheet", "sd-dialog",
    "sd-skeleton", "sd-sky", "sd-banner", "sd-flow", "sd-table", "sd-checklist", "sd-topbar", "sd-sidebar", "sd-toasts"
  ];
  const missing = components.filter((c) => !new RegExp(`class="[^"]*\\b${c}\\b`).test(html));
  assert.deepEqual(missing, []);
  // Twice each: once by day, once by night.
  assert.equal((html.match(/class="sd-sheet"/g) || []).length, 2);

  const { ICON_NAMES } = require("../services/icons");
  for (const name of ICON_NAMES) assert.ok(html.includes(`#${name}"></use>`), `icon ${name}`);
});

test("Swami's photo is gone from the app: no page, style or script names it, and its address answers 404 (the user's wish, 2026-12-25)", async () => {
  const root = path.join(__dirname, "..");
  assert.equal(fs.existsSync(path.join(root, "public/images/swami")), false, "its folder");
  const named = [];
  const look = (file) => {
    if (/images\/swami|brindavan-\d|swamiHero|sd-hero-art__photo|sd-sky__photo/.test(fs.readFileSync(path.join(root, file), "utf8"))) named.push(file);
  };
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${dir}/${e.name}`);
      else if (/\.(ejs|html|css|js|json)$/.test(e.name)) look(`${dir}/${e.name}`);
    }
  };
  look("app.js");
  ["config", "controllers", "locales", "middleware", "public", "routes", "services", "views"].forEach(walk);
  assert.deepEqual(named, []);
  assert.equal((await request(app).get("/images/swami/brindavan-640.webp")).status, 404);
  // The two pages that showed it last: the coordinators' console (its art is the mandir and the lotus) and this guide.
  const agent = await superAdmin();
  const dash = (await agent.get("/admin")).text;
  const at = dash.indexOf('class="sd-hero-art sd-console__art"');
  assert.ok(at > 0, "the console's banner has its art");
  const art = dash.slice(at, dash.indexOf("</section>", at));
  assert.equal((art.match(/<svg class="sd-hero-art__(mandir|lotus)"/g) || []).length, 2);
  assert.doesNotMatch(art, /<picture|<img/);
  assert.doesNotMatch((await agent.get("/admin/design")).text, /<picture|Swami.{1,6}s photo/);
});

test("R0.4: the Day / Night / Auto switch is offered on the development site only", async (t) => {
  const agent = await superAdmin();
  const prod = (await agent.get("/admin/design")).text;
  assert.doesNotMatch(prod, /bp-theme-switch/);
  assert.doesNotMatch(prod, /data-theme-switch/);

  const before = process.env.PWA_APP_VARIANT;
  process.env.PWA_APP_VARIANT = "development";
  t.after(() => {
    if (before === undefined) delete process.env.PWA_APP_VARIANT;
    else process.env.PWA_APP_VARIANT = before;
  });
  const dev = (await agent.get("/admin/design")).text;
  assert.match(dev, /<meta name="bp-theme-switch" content="1">/);
  assert.ok(dev.indexOf('name="bp-theme-switch"') < dev.indexOf("/js/ui/theme-init.js"), "the meta comes before the theme script reads it");
  assert.match(dev, /data-theme-switch hidden/);
});

test("R0.4: the files the frame links are served", async () => {
  const files = [
    ["/css/sandhya/components.css?v=1", /text\/css/],
    ["/css/sandhya/pages/design.css?v=1", /text\/css/],
    ["/js/ui/theme-init.js?v=1", /javascript/],
    ["/js/ui/ui.js?v=1", /javascript/],
    ["/images/icons.svg?v=9", /image\/svg\+xml/],
    ["/fonts/plus-jakarta-sans-v12-latin.woff2", /font\/woff2/],
    ["/fonts/cormorant-garamond-v21-latin.woff2", /font\/woff2/]
  ];
  for (const [url, type] of files) {
    const res = await request(app).get(url);
    assert.equal(res.status, 200, url);
    assert.match(res.headers["content-type"], type, url);
  }
});
