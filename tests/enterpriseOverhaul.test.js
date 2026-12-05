const test = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const { setupTestDb } = require("./setup");

test.before(async () => {
  await setupTestDb();
});

const { app } = require("../app");
const Singer = require("../models/Singer");
const PinRules = require("../services/singerPinService");

// A first PIN needs the one-time setup code a coordinator issues (audit P2.6).
async function issueSetupCode(singerId) {
  const issued = PinRules.newSetupCode();
  await Singer.update(
    { setup_code_hash: issued.hash, setup_code_expires_at: issued.expiresAt },
    { where: { id: singerId } }
  );
  return issued.code;
}

test("First-login PIN: rejects mismatched confirm_pin", async () => {
  const agent = request.agent(app);
  const getRes = await agent.get("/singer/login");
  const csrfMatch = getRes.text.match(/name="csrf-token" content="([^"]+)"/);
  const csrfToken = csrfMatch ? csrfMatch[1] : "";
  const setupCode = await issueSetupCode(2);

  // Unclaimed Singer (id: 2) has pin: null
  const res = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfToken).send({
    singer_id: 2,
    setup_code: setupCode,
    pin: "5823",
    confirm_pin: "9999"
  });

  assert.strictEqual(res.status, 400);
  assert.ok(res.body.error.includes("PINs do not match"));
});

test("First-login PIN: successfully creates PIN on first login and authenticates", async () => {
  const agent = request.agent(app);
  const getRes = await agent.get("/singer/login");
  const csrfMatch = getRes.text.match(/name="csrf-token" content="([^"]+)"/);
  const csrfToken = csrfMatch ? csrfMatch[1] : "";

  // Without the setup code the name cannot be claimed.
  const unclaimed = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfToken).send({
    singer_id: 2,
    pin: "5823",
    confirm_pin: "5823"
  });
  assert.strictEqual(unclaimed.status, 403);
  assert.strictEqual(unclaimed.body.needsSetupCode, true);

  const res = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfToken).send({
    singer_id: 2,
    setup_code: await issueSetupCode(2),
    pin: "5823",
    confirm_pin: "5823"
  });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.success, true);
  assert.strictEqual(res.body.singer.id, 2);
  assert.strictEqual(res.body.singer.name, "Unclaimed Singer");

  // Verify PIN is now hashed in database
  const updated = await Singer.scope("withSecrets").findByPk(2);
  assert.ok(updated.pin && updated.pin.startsWith("$2b$"));
  assert.ok(updated.pin_set_at);

  // Subsequent login with same PIN succeeds
  const loginRes = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfToken).send({
    singer_id: 2,
    pin: "5823"
  });
  assert.strictEqual(loginRes.status, 200);
  assert.strictEqual(loginRes.body.success, true);

  // Login with wrong PIN now returns 403
  const wrongRes = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfToken).send({
    singer_id: 2,
    pin: "1234"
  });
  assert.strictEqual(wrongRes.status, 403);
  assert.ok(wrongRes.body.error.includes("Incorrect"));
});

test("App-Shell Fragment: X-App-Shell: 1 header sets X-Shell-Url and returns chromeless fragment", async () => {
  const res = await request(app)
    .get("/master-bank")
    .set("X-App-Shell", "1");

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers["x-shell-url"], "/master-bank");
  // Fragment must not contain full outer HTML skeleton with head/app-shell
  assert.ok(!res.text.includes('<div id="appShellRoot">'));
  assert.ok(res.text.includes("data-bank-root"));
});

test("API: GET /api/bhajan/:id/lyrics returns JSON lyrics without full page overhead", async () => {
  // Test with first catalog entry or placeholder if bank is initialized
  const res = await request(app).get("/api/bhajan/1/lyrics");
  if (res.status === 200) {
    assert.ok(res.body.id);
    assert.ok("title" in res.body);
    assert.ok("lyrics" in res.body);
  } else {
    assert.strictEqual(res.status, 404);
  }
});

test("Route Audit: /singers and /singer-dictionary safely redirect without 404/500", async () => {
  const r1 = await request(app).get("/singers");
  assert.ok(r1.status === 302 || r1.status === 200);

  const r2 = await request(app).get("/singer-dictionary");
  assert.ok(r2.status === 302 || r2.status === 200);
});

  test("Service Worker: cache version and network-first CSS/JS strategy configured", async () => {
    const fs = require("fs");
    const path = require("path");
    const swCode = fs.readFileSync(path.join(__dirname, "../public/sw.js"), "utf8");
    const match = swCode.match(/const\s+CACHE_VERSION\s*=\s*["']([^"']+)["']/);
    assert.ok(match && /^v\d+(\.\d+)*$/.test(match[1]), "CACHE_VERSION should match ^v\\d+(\\.\\d+)*$");
    assert.ok(swCode.includes("request.destination === \"style\""));
    assert.ok(swCode.includes("request.destination === \"script\""));
  });

  test("Session Audio Player: close() applies immediate display: none and removes is-visible", async () => {
    const fs = require("fs");
    const path = require("path");
    const jsCode = fs.readFileSync(
      path.join(__dirname, "../public/js/session-audio-player.js"),
      "utf8"
    );
    assert.ok(jsCode.includes('bar.style.setProperty("display", "none", "important")'));
    assert.ok(jsCode.includes('bar.classList.remove("is-visible")'));
    assert.ok(!jsCode.includes('setTimeout(function () { if (bar && !bar.classList.contains("is-visible"))'));
  });

  test("App shell navigation (redesign R1): the router's globals, and the frame navigates by data attributes", async () => {
    const fs = require("fs");
    const path = require("path");
    const routerCode = fs.readFileSync(path.join(__dirname, "../public/js/app-shell-router.js"), "utf8");
    // Today's pages still call these.
    assert.ok(routerCode.includes("window.handleNavClick ="));
    assert.ok(routerCode.includes("window.handleDeepLink ="));
    assert.ok(routerCode.includes("window.AppShell ="));

    // The tabs, the Mark button, the rail and the brand carry data-nav-tab / data-nav-route (no inline handlers).
    const shellTemplate = fs.readFileSync(path.join(__dirname, "../views/app-shell.ejs"), "utf8");
    assert.ok(shellTemplate.includes("data-nav-tab=\"<%= tab.key %>\""));
    assert.ok(shellTemplate.includes("data-nav-tab=\"singer\""));
    assert.ok(shellTemplate.includes("data-nav-route=\"/database\""));
    assert.doesNotMatch(shellTemplate, /\son(click|change|input|submit)=/);
    assert.ok(routerCode.includes("closest(\"[data-nav-tab]\")"));
    assert.ok(routerCode.includes("closest(\"[data-nav-route]\")"));
  });

  test("Home View: Renders complete dashboard and sacred stage", async () => {
    const res = await request(app).get("/").set("Accept", "text/html");
    assert.strictEqual(res.status, 200);
    assert.ok(res.text.includes("zen-glass-stage") || res.text.includes("Bhajan Planner"));
    assert.ok(res.text.includes("Bhajan"));
  });

  test("Theme Architecture: one theme module manages data-theme and the .dark class (audit P4.11, redesign R0.5)", async () => {
    const fs = require("fs");
    const path = require("path");
    const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

    // 1. One copy, loaded in <head> of every layout before the style sheets.
    const theme = read("public/js/ui/theme-init.js");
    assert.ok(theme.includes("win.applyTheme = function"));
    assert.ok(theme.includes("win.toggleTheme = function"));
    assert.ok(theme.includes("el.setAttribute(\"data-theme\", theme)"));
    assert.ok(theme.includes("el.classList.add(\"dark\")"));
    assert.ok(theme.includes("el.classList.remove(\"dark\")"));
    for (const rel of ["views/layouts/main.ejs", "views/app-shell.ejs", "views/layouts/sandhya.ejs"]) {
      const layout = read(rel);
      assert.match(layout, /<script src="\/js\/ui\/theme-init\.js\?v=\d+"><\/script>/, rel);
      assert.ok(layout.indexOf("/js/ui/theme-init.js") < layout.indexOf("rel=\"stylesheet\""), `${rel}: before the style sheets`);
      assert.ok(!layout.includes("partials/theme-init"), rel);
    }
    assert.ok(!fs.existsSync(path.join(__dirname, "..", "views/partials/theme-init.ejs")), "the old inline copy is gone");

    // 2. No competing copies, and nothing else stores a theme (Auto for everyone; only testers pick, on dev).
    for (const rel of [
      "public/js/app-shell-router.js",
      "public/js/script.js",
      "views/layouts/main.ejs",
      "views/app-shell.ejs",
      "views/dashboard.ejs"
    ]) {
      const code = read(rel);
      assert.doesNotMatch(code, /window\.applyTheme\s*=(?!=)/, rel);
      assert.doesNotMatch(code, /window\.toggleTheme\s*=(?!=)/, rel);
      assert.doesNotMatch(code, /["']bp-theme["']/, rel);
    }

    // 3. The app shell has no theme toggle: the switch is the testing one (development site only).
    const appShell = read("views/app-shell.ejs");
    assert.ok(!appShell.includes("shellThemeToggle"));
    assert.ok(appShell.includes("<meta name=\"bp-theme-switch\" content=\"1\">"));

    // 4. The admin top bar has the testing switch (Day / Night / Auto), shown only where testers may switch
    //    (redesign R4.1: public/js/ui/ui.js shows it when BPTheme.switchOn).
    const topbar = fs.readFileSync(path.join(__dirname, "../views/partials/topbar.ejs"), "utf8");
    assert.ok(topbar.includes("data-theme-switch hidden"));
    assert.ok(!topbar.includes("onclick="), "no inline handler");
    // The old toggles are gone with the old sheets (redesign R6.2); the studio's own hides where switching is off.
    assert.ok(read("public/css/live-stream-studio.css").includes("html[data-theme-switch=\"off\"] .ls-theme-quick-btn {"));
  });

