// Redesign R4: the admin side on Sandhya. R4.1: the frame (the sidebar with the next session, the top bar with the
// search) and the search page. Rendered as an admin gets them and checked for their parts, their words and the
// pages each kind of admin sees, with no inline handler or style.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}

async function signedInAdmin(username, password, ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username, password, _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  return agent;
}

const superAdmin = () => signedInAdmin(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.41.0.1");
const regularAdmin = () => signedInAdmin("regular_admin", "AdminPass#12345", "10.41.0.2");

// The frame's own markup: from the sidebar to the end of the top bar.
function frameOf(page) {
  const from = page.indexOf('<aside class="sd-chrome sd-admin-side"');
  assert.ok(from > 0, "the sidebar");
  const to = page.indexOf("</header>", page.indexOf('<header class="sd-chrome sd-admin-top"', from));
  assert.ok(to > from, "the top bar");
  return page.slice(from, to + "</header>".length);
}

function noInline(markup, what) {
  assert.doesNotMatch(markup, /\son[a-z]+=/, `${what}: no inline handlers`);
  assert.doesNotMatch(markup, /\sstyle="/, `${what}: no inline styles`);
}

test("R4.1: the admin frame: the sidebar's groups with the current page, the counts, the next session, who is signed in", async () => {
  const agent = await superAdmin();
  const res = await agent.get("/admin");
  assert.equal(res.status, 200);
  const frame = frameOf(res.text);
  noInline(frame, "the admin frame");
  assert.match(res.text, /<link rel="stylesheet" href="\/css\/sandhya\/pages\/admin\.css\?v=\d+">/);
  assert.match(res.text, /<script src="\/js\/ui\/admin-shell\.js\?v=\d+"><\/script>/);
  assert.match(frame, /<a class="sd-admin-side__item" href="\/admin" aria-current="page">/, "Sessions is the current page");
  // The pages used every week in one list, the rest under More (folded on the dashboard).
  const [list, folded] = frame.split('<details class="sd-admin-side__more">');
  assert.ok(folded, "More is folded on the dashboard");
  for (const label of ["Sessions", "Live Studio", "Songbook", "Singers", "Bulletins", "Notifications", "Reports", "Missing bhajans", "Diwali"]) {
    assert.ok(list.includes(`<span class="sd-admin-side__label">${label}</span>`), label);
  }
  for (const label of ["New entry", "Live Plan", "Copy a session", "Import sessions", "Deity rules", "Analytics", "Administrators", "Activity", "Audit log", "Download a backup", "Reset history"]) {
    assert.ok(folded.includes(`<span class="sd-admin-side__label">${label}</span>`), label);
  }
  assert.match(frame, /<a class="sd-admin-side__next" href="\/admin\/date\/\d{4}-\d{2}-\d{2}" data-testid="admin-next-session">/);
  assert.match(frame, /<span class="sd-admin-side__next-state sd-admin-side__label">(Marking open|Marking opens soon|Marking closed|Locked|Today|Live now) · \d+ marked<\/span>/);
  assert.match(frame, /<span class="sd-admin-side__me-name">Test Super Admin<\/span>/);
  assert.match(frame, /<span class="sd-admin-side__me-role">Super admin<\/span>/);
  assert.match(frame, /<input type="hidden" name="_csrf" value="[^"]+">/, "the sign-out form carries its token");
  // The top bar: the menu, the search, the testing switch (hidden until the theme script allows it), the app.
  assert.match(frame, /<form class="sd-search sd-admin-top__search" role="search" action="\/admin\/search" method="get">/);
  assert.match(frame, /<label for="adminSearchInput" class="sd-visually-hidden">Search singers, bhajans and sessions<\/label>/);
  assert.match(frame, /role="radiogroup" aria-label="Day or Night \(testing only\)" data-theme-switch hidden>/);
  assert.doesNotMatch(res.text, /mobileBottomCapsule|id="adminSidebar"|id="adminTopBar"/, "the old frame is gone");

  // A page in "More" opens it, and is the current page.
  const audit = await agent.get("/admin/audit-log");
  assert.equal(audit.status, 200);
  const auditFrame = frameOf(audit.text);
  assert.match(auditFrame, /<details class="sd-admin-side__more" open>/);
  assert.match(auditFrame, /<a class="sd-admin-side__item" href="\/admin\/audit-log" aria-current="page">/);
});

test("R4.1: an admin who is not a super admin sees only the pages they may open", async () => {
  const agent = await regularAdmin();
  const res = await agent.get("/admin");
  assert.equal(res.status, 200);
  const frame = frameOf(res.text);
  for (const label of ["Sessions", "Live Studio", "Singers", "Analytics", "Notifications", "Deity rules"]) {
    assert.ok(frame.includes(`<span class="sd-admin-side__label">${label}</span>`), label);
  }
  for (const label of ["Import sessions", "Diwali", "Administrators", "Audit log", "Download a backup", "Reset history"]) {
    assert.ok(!frame.includes(`<span class="sd-admin-side__label">${label}</span>`), `no ${label}`);
  }
  assert.match(frame, /<span class="sd-admin-side__me-role">Admin<\/span>/);
});

test("R4.1: the search finds sessions by their date's words, singers by name, bhajans by title", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const MasterBhajan = require("../models/MasterBhajan");
  const { invalidateMasterCache, invalidateSingerCache } = require("../services/catalogCache");
  const Singer = require("../models/Singer");
  const singer = await Singer.create({ name: "R41 Zubin Searchable", gender: "Male", preferred_scale: "5" });
  const bhajan = await MasterBhajan.create({ title: "R41 Govinda Searchable", deity: "Krishna", raga: "Yaman", is_active: true });
  for (const day of ["2026-12-03", "2026-12-13"]) {
    await BhajanSubmission.create({ session_date: day, singer_name: "R41 Zubin Searchable", gender: "Male", title: "R41 Govinda Searchable", deity: "Krishna", scale: "5", speed: "Medium" });
  }
  invalidateMasterCache();
  invalidateSingerCache();
  const agent = await superAdmin();

  const words = await agent.get("/admin/search?q=" + encodeURIComponent("3 dec 2026"));
  assert.equal(words.status, 200);
  const page = words.text.slice(words.text.indexOf('<div class="sd-chrome sd-page sd-admin-search"'));
  assert.match(page, /<h1 class="sd-title-2">“3 dec 2026”<\/h1>/);
  assert.match(page, /<a class="sd-row__main sd-row__link" href="\/admin\/date\/2026-12-03">/);
  assert.match(page, /<span class="sd-row__title">Thursday 3 December 2026<\/span><span class="sd-row__meta">1 bhajan<\/span>/);
  assert.doesNotMatch(page, /href="\/admin\/date\/2026-12-13"/, "3 is a whole day, not part of 13");
  const thirteenth = await agent.get("/admin/search?q=" + encodeURIComponent("13 december"));
  assert.match(thirteenth.text, /href="\/admin\/date\/2026-12-13"/);
  assert.match(words.text, /<input type="search" id="adminSearchInput" name="q" placeholder="Search singers, bhajans, sessions" value="3 dec 2026"/, "the bar keeps the words");
  noInline(page.slice(0, page.indexOf("</div>\n</div>") > 0 ? page.indexOf("</div>\n</div>") : 4000), "the search page");

  const byName = await agent.get("/admin/search?q=zubin");
  assert.match(byName.text, /<a class="sd-row__main sd-row__link" href="\/admin\/singers\?search=R41%20Zubin%20Searchable">/);
  assert.match(byName.text, /<span class="sd-row__title">R41 Zubin Searchable<\/span><span class="sd-row__meta">Gents · usual pitch 5<\/span>/);

  const byTitle = await agent.get("/admin/search?q=govinda+searchable");
  assert.match(byTitle.text, new RegExp(`<a class="sd-row__main sd-row__link" href="/bhajan/${bhajan.id}">`));
  assert.match(byTitle.text, /<span class="sd-tile-icon sd-tone-krishna" aria-hidden="true">K<\/span>/);
  assert.match(byTitle.text, /<span class="sd-row__meta">Krishna · Yaman<\/span>/);

  const none = await agent.get("/admin/search?q=" + encodeURIComponent("<zzqx>"));
  assert.equal(none.status, 200);
  assert.match(none.text, /<p class="sd-subheading">Nothing found<\/p>/);
  assert.match(none.text, /“&lt;zzqx&gt;”/, "the words are shown as text");

  const empty = await agent.get("/admin/search");
  assert.match(empty.text, /Search singers, bhajans and sessions from the bar above \(Ctrl\+K\)\./);

  const visitor = await request(app).get("/admin/search?q=x");
  assert.equal(visitor.status, 302, "admins only");

  // A singer's row opens the Singers page filtered to the name.
  const singers = await agent.get("/admin/singers?search=" + encodeURIComponent("R41 Zubin"));
  assert.equal(singers.status, 200);
  assert.match(singers.text, /id="singerSearchInput" class="workspace-search-input"\s+value="R41 Zubin"/);

  await BhajanSubmission.destroy({ where: { title: "R41 Govinda Searchable" } });
  await bhajan.destroy();
  await singer.destroy();
  invalidateMasterCache();
  invalidateSingerCache();
});
