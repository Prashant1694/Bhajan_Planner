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
  assert.match(byTitle.text, /<span class="sd-tile-icon sd-deity sd-deity--krishna" aria-hidden="true"><img class="sd-icon sd-deity__art" src="\/images\/deities\/krishna\.webp\?v=\d+" alt="" width="64" height="64" decoding="async"><\/span>/);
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
  assert.match(singers.text, /<input type="search" id="singerSearchInput" value="R41 Zubin"/);

  await BhajanSubmission.destroy({ where: { title: "R41 Govinda Searchable" } });
  await bhajan.destroy();
  await singer.destroy();
  invalidateMasterCache();
  invalidateSingerCache();
});

test("R4.2: the session console: banner, numbers, the lineup in order, the checks, the sheets, no inline code", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const Singer = require("../models/Singer");
  const { getLocalDateStr } = require("../services/helpers");
  // A coming date, so marking is open; the week before has the same bhajan (sung recently). Not a Thursday: marking
  // for a Thursday opens at 8 PM the Thursday before, so a Thursday 9 days ahead would still be "opens soon".
  let day = new Date(Date.now() + 9 * 86400000);
  if (new Date(`${getLocalDateStr(day)}T12:00:00Z`).getUTCDay() === 4) day = new Date(day.getTime() + 86400000);
  const date = getLocalDateStr(day);
  const before = getLocalDateStr(new Date(day.getTime() - 7 * 86400000));
  const away = await Singer.create({ name: "R42 Away Singer", gender: "Female", unavailable_dates: JSON.stringify([date]) });
  const rows = await BhajanSubmission.bulkCreate([
    { session_date: date, singer_name: "R42 Ravi <Kumar>", gender: "Male", title: "R42 Gajanana", deity: "Ganesha", scale: "4.5P", speed: "Medium", list_order: 1 },
    { session_date: date, singer_name: "R42 Away Singer", gender: "Female", title: "R42 Sai Ram", deity: "Sai", scale: "5", speed: "Fast", list_order: 2 },
    { session_date: date, singer_name: "R42 Ravi <Kumar>", gender: "Male", title: "R42 Hari Om", deity: "Shiva", scale: "4.5P", speed: "Slow", list_order: 3 },
    { session_date: before, singer_name: "R42 Earlier", gender: "Male", title: "R42 Hari Om", deity: "Shiva", scale: "5", speed: "Slow" }
  ]);
  const agent = await superAdmin();
  const res = await agent.get(`/admin/date/${date}`);
  assert.equal(res.status, 200);
  const start = res.text.indexOf('<div class="sd-chrome sd-page sd-console" data-console-root data-testid="session-console">');
  assert.ok(start > 0, "the console");
  const page = res.text.slice(start, res.text.indexOf('<script src="/js/admin-session.js', start));
  const markup = page.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<template[\s\S]*?<\/template>/g, "");
  noInline(markup, "the session console");
  assert.doesNotMatch(page, /<script>/, "no inline script");
  assert.match(res.text, /<script src="\/js\/admin-session\.js\?v=\d+"><\/script>/);

  // The banner: the date, where marking stands, Print, Share, Lock.
  assert.match(page, /<h1 class="sd-console__date" id="consoleDate">\d{1,2} [A-Z][a-z]+ \d{4}<\/h1>/);
  assert.match(page, /<span class="sd-status sd-status--open" id="sessionLockBadge" data-locked="0">Marking open<\/span>/);
  assert.match(page, new RegExp(`href="/plan-view\\?session_date=${date}&amp;autoprint=1" target="_blank" rel="noopener">`));
  assert.match(page, /data-action="console-share" id="openShareLineupBtn">/);
  assert.match(page, /data-action="console-lock" id="toggleLockBtn">.*<span id="toggleLockBtnText">Lock marking<\/span>/);
  // The numbers and where the session is.
  assert.match(page, /<span class="sd-console__stat-value sd-num">3<\/span><span class="sd-console__stat-label">bhajans marked<\/span>/);
  assert.match(page, /<span class="sd-console__stat-value sd-num">2<\/span><span class="sd-console__stat-label">singers<\/span>/);
  assert.match(page, /data-voice="gents" aria-pressed="false">Gents 2<\/button>/);
  assert.match(page, /data-voice="ladies" aria-pressed="false">Ladies 1<\/button>/);
  assert.match(page, /<li class="sd-flow__step" aria-current="step"><span class="sd-flow__num">1<\/span>Marking<\/li>/);

  // The lineup in its saved order, each row with its place, its moves, its links and its delete form.
  const ids = [...page.matchAll(/<li class="sd-console__row" data-id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(ids, rows.slice(0, 3).map((r) => r.id));
  assert.match(page, /data-singer="r42 ravi &lt;kumar&gt;"/, "names are escaped");
  assert.match(page, /<span class="sd-console__name">R42 Ravi &lt;Kumar&gt;<\/span>/);
  assert.match(page, /<button type="button" class="sd-console__arrow" data-action="console-up" disabled>/, "the first row cannot move up");
  assert.match(page, /<span class="sd-tile-icon sd-console__tile sd-deity sd-deity--ganesha" aria-hidden="true"><img class="sd-icon sd-deity__art" src="\/images\/deities\/ganesha\.webp\?v=\d+" alt="" width="64" height="64" decoding="async"><\/span>/);
  assert.match(page, /<span class="sd-key sd-key--soft sd-console__key">4\.5P · [A-G]#?<\/span>/);
  assert.equal((page.match(/<form action="\/admin\/delete\/\d+" method="POST" data-confirm="Delete this bhajan from the session\?"/g) || []).length, 3);
  assert.match(page, /<div class="sd-console__savebar" id="sequencerSaveBar" role="region" aria-label="The changed order" hidden>/);

  // Before you lock: what passes, and what to look at.
  assert.match(page, /<li class="is-done">.*Ganesha opens the session/);
  assert.match(page, /<li class="is-warn">.*Sung recently: “R42 Hari Om” \(/);
  assert.match(page, /<li class="is-warn">.*Away that day: R42 Away Singer \(“R42 Sai Ram”\)/);

  // The sheets: share, copy (confirmed on the form), move to a place, the recording; the row template.
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-console-sheet" id="shareModal" aria-labelledby="shareTitle">/);
  assert.match(page, /<form action="\/admin\/copy-session" method="POST" class="sd-console__copy-form" data-confirm="[^"]+">/);
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-console-sheet" id="moveSheet" aria-labelledby="moveTitle">/);
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-console-sheet sd-console-sheet--wide" id="sessionAudioModal" aria-labelledby="audioTitle">/);
  assert.match(page, /<template id="stampRowTemplate">/);
  const data = JSON.parse(page.match(/<script id="consoleData" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(data.date, date);
  assert.deepEqual(data.lineup.map((b) => b.id), rows.slice(0, 3).map((r) => r.id));
  assert.equal(data.audio, null);

  // A past session says so.
  const past = await agent.get("/admin/date/2025-01-02");
  assert.match(past.text, /<span class="sd-status sd-status--published" id="sessionLockBadge" data-locked="0">Past session<\/span>/);

  await BhajanSubmission.destroy({ where: { id: rows.map((r) => r.id) } });
  await away.destroy();
});

test("R4.3: the Sessions page: the month's calendar, what each day holds, a day's sheet and the copy sheet", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SessionPermission = require("../models/SessionPermission");
  const rows = await BhajanSubmission.bulkCreate([
    { session_date: "2027-03-04", singer_name: "R43 One", gender: "Male", title: "R43 First", deity: "Ganesha", scale: "5", speed: "Medium" },
    { session_date: "2027-03-04", singer_name: "R43 Two", gender: "Female", title: "R43 Second", deity: "Sai", scale: "5", speed: "Fast" }
  ]);
  const special = await SessionPermission.create({ date: "2027-03-13", type: "special", description: "R43 <Akhanda> bhajan" });
  const agent = await superAdmin();
  const res = await agent.get("/admin?month=3&year=2027");
  assert.equal(res.status, 200);
  const start = res.text.indexOf('<div class="sd-chrome sd-page sd-dash" data-dashboard-root data-testid="admin-dashboard">');
  assert.ok(start > 0, "the Sessions page");
  const page = res.text.slice(start, res.text.indexOf('<script src="/js/admin-dashboard.js', start));
  noInline(page, "the Sessions page");
  assert.match(res.text, /<script src="\/js\/admin-dashboard\.js\?v=\d+"><\/script>/);
  assert.match(page, /<h1 class="sd-console__date" id="dashTitle">March 2027<\/h1>/);
  assert.match(page, /Open-Slot Reminder \(\d+\)/);
  assert.match(page, /<span class="sd-console__stat-value sd-num">1<\/span><span class="sd-console__stat-label">session this month<\/span>/);
  assert.match(page, /<span class="sd-console__stat-value sd-num">2<\/span><span class="sd-console__stat-label">bhajans marked this month<\/span>/);
  assert.match(page, /href="\/admin\?month=2&amp;year=2027">/, "the month before");
  assert.match(page, /href="\/admin\?month=4&amp;year=2027">/, "the month after");

  // Every day of March is a button naming its whole date and what it holds (its visible words, with the rest of
  // the date unseen); the weekdays are for the eye.
  assert.equal((page.match(/data-action="dash-day" data-date="2027-03-\d\d"/g) || []).length, 31);
  assert.equal((page.match(/sd-dash__day--empty/g) || []).length, 1, "March 2027 starts on a Monday");
  assert.match(page, /<div class="sd-dash__week" aria-hidden="true">/);
  assert.doesNotMatch(page, /<button[^>]*aria-label=/, "no names that differ from the words shown");
  const nameOf = (date) => {
    const at = page.indexOf(`data-date="${date}"`);
    const button = page.slice(page.lastIndexOf("<button", at), page.indexOf("</button>", at));
    return button.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  };
  assert.equal(nameOf("2027-03-04"), "Thursday 4 March 2027: 2 bhajans");
  assert.equal(nameOf("2027-03-13"), "Saturday 13 March 2027: Special (R43 &lt;Akhanda&gt; bhajan)");
  assert.equal(nameOf("2027-03-11"), "Thursday 11 March 2027: Thursday");
  assert.equal(nameOf("2027-03-02"), "Tuesday 2 March 2027");
  assert.match(page, /class="sd-dash__day sd-dash__day--marked" data-action="dash-day" data-date="2027-03-04" data-perm="" data-desc="" data-count="2" data-label="Thursday 4 March 2027">/);
  assert.match(page, /class="sd-dash__day sd-dash__day--special" data-action="dash-day" data-date="2027-03-13" data-perm="special" data-desc="R43 &lt;Akhanda&gt; bhajan"/);
  assert.match(page, /class="sd-dash__day sd-dash__day--thursday" data-action="dash-day" data-date="2027-03-11"/, "a coming Thursday");

  // A day's sheet and the copy sheet (a real form, confirmed, with its token).
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-console-sheet" id="daySheet" aria-labelledby="daySheetTitle">/);
  assert.match(page, /data-action="dash-kind" data-kind="special">/);
  assert.match(page, /data-action="dash-kind" data-kind="festival">/);
  assert.match(page, /data-action="dash-kind" data-kind="clear" id="daySheetClear">/);
  assert.match(page, /<form class="sd-console__copy-form" method="POST" action="\/admin\/copy-session" data-confirm="[^"]+">\s*<input type="hidden" name="_csrf" value="[^"]+">/);
  assert.match(page, /<input type="date" class="sd-input" id="copySourceDate" name="source_date" required>/);
  assert.match(page, /<input type="date" class="sd-input" id="copyTargetDate" name="target_date" required>/);
  assert.doesNotMatch(res.text, /missingBhajanModal|adminDateModal|copySessionModal/, "the old modals are gone");

  await BhajanSubmission.destroy({ where: { id: rows.map((r) => r.id) } });
  await special.destroy();
});

// A page's own part: from its root to the end of the page body (the frame and the layout around it are checked
// elsewhere).
function partOf(text, rootStart) {
  const from = text.indexOf(rootStart);
  assert.ok(from > 0, rootStart);
  return text.slice(from, text.indexOf("</main>", from));
}

test("R4.3: the bulletins for the admins: each with its state, pin, publish and archive; the editor is a plain form", async () => {
  const Bulletin = require("../models/Bulletin");
  const [pinned, draft] = await Bulletin.bulkCreate([
    { title: "R43 Pinned <News>", content: "Words", category: "event", status: "published", is_pinned: true, published_at: new Date() },
    { title: "R43 A draft", content: "Later", category: "update", status: "draft", is_pinned: false }
  ]);
  const agent = await superAdmin();
  const list = await agent.get("/admin/bulletins");
  assert.equal(list.status, 200);
  const page = partOf(list.text, '<div class="sd-chrome sd-page sd-admin-list" data-bulletins-root data-testid="admin-bulletins">');
  noInline(page.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/bulletins");
  assert.match(page, /<script src="\/js\/admin-bulletins\.js\?v=\d+"><\/script>/);
  const rowOf = (b) => {
    const at = page.indexOf(`href="/admin/bulletins/${b.id}/edit"`);
    return page.slice(page.lastIndexOf("<li", at), page.indexOf("</li>", at));
  };
  const one = rowOf(pinned);
  assert.match(one, /<span class="sd-tile-icon sd-tone-devi" aria-hidden="true">/);
  assert.match(one, /<span class="sd-status sd-status--published">Published<\/span>/);
  assert.match(one, /R43 Pinned &lt;News&gt;/);
  assert.match(one, new RegExp(`data-action="bulletin-pin" data-id="${pinned.id}" aria-pressed="true">.*Unpin</button>`));
  assert.match(one, new RegExp(`data-action="bulletin-publish" data-id="${pinned.id}">Unpublish</button>`));
  assert.match(one, new RegExp(`<form method="POST" action="/admin/bulletins/${pinned.id}/delete" data-confirm="[^"]+">\\s*<input type="hidden" name="_csrf" value="[^"]+">`));
  assert.match(rowOf(draft), /<span class="sd-status sd-status--locked">Draft<\/span>/);
  assert.match(rowOf(draft), new RegExp(`data-action="bulletin-publish" data-id="${draft.id}">Publish</button>`));

  for (const url of ["/admin/bulletins/new", `/admin/bulletins/${pinned.id}/edit`]) {
    const form = await agent.get(url);
    assert.equal(form.status, 200, url);
    const part = partOf(form.text, '<div class="sd-chrome sd-page sd-admin-form" data-testid="admin-bulletin-form">');
    noInline(part, url);
    assert.doesNotMatch(part, /<script/, `${url}: no script`);
    for (const [id, label] of [["bulletinTitle", "Title"], ["bulletinContent", "The words"], ["bulletinCategory", "Category"], ["bulletinStatus", "Shown to everyone?"], ["bulletinExpiry", "Shown until (optional)"]]) {
      assert.ok(part.includes(`<label class="sd-field__label" for="${id}">${label}</label>`), `${url}: ${label}`);
    }
    assert.match(part, /<input type="hidden" name="_csrf" value="[^"]+">/);
  }
  await Bulletin.destroy({ where: { id: [pinned.id, draft.id] } });
});

test("R4.3: notifications for the admins: send (everyone for super admins only), a test to this device, sent and devices", async () => {
  const agent = await superAdmin();
  const res = await agent.get("/admin/notifications");
  assert.equal(res.status, 200);
  const page = partOf(res.text, '<div class="sd-chrome sd-page sd-admin-list sd-notify" data-notify-root data-testid="admin-notifications">');
  noInline(page.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/notifications");
  assert.match(page, /<script src="\/js\/admin-notifications\.js\?v=\d+"><\/script>/);
  assert.match(page, /data-action="notify-new" id="btnToggleCustomNotif">/);
  assert.match(page, /data-action="notify-test" id="btnQuickTest"/);
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-console-sheet" id="customNotifSheet" aria-labelledby="customNotifTitle">/);
  assert.match(page, /<input type="radio" name="custTarget" value="all" checked><span>Everyone<\/span>/);
  assert.match(page, /<div class="sd-field" id="singerSelectWrap" hidden>/);
  assert.match(page, /<label class="sd-field__label" for="custSingerId">Which singer<\/label>/);
  assert.match(page, /<h2 class="sd-console__heading" id="sentTitle">Sent<\/h2>/);
  assert.match(page, /<h2 class="sd-console__heading" id="devicesTitle">Devices<\/h2>/);

  const regular = await regularAdmin();
  const theirs = await regular.get("/admin/notifications");
  const theirPage = partOf(theirs.text, 'data-notify-root');
  assert.doesNotMatch(theirPage, /value="all"/, "everyone is not offered");
  assert.match(theirPage, /<input type="radio" name="custTarget" value="singer" checked><span>One singer<\/span>/);
  assert.match(theirPage, /<div class="sd-field" id="singerSelectWrap">/);
  assert.match(theirPage, /<select class="sd-select" id="custSingerId" required>/);
});

test("R4.4: the singers: voice, bhajans and PIN in plain words; what each kind of admin may do; sheets, no inline code", async () => {
  const Singer = require("../models/Singer");
  const BhajanSubmission = require("../models/BhajanSubmission");
  const { invalidateSingerCache } = require("../services/catalogCache");
  const noVoice = await Singer.create({ name: "R44 No <Voice>", gender: null });
  const sung = await BhajanSubmission.create({ session_date: "2025-02-06", singer_name: "R44 Not Listed", gender: "Male", title: "R44 Bhajan", deity: "Sai", scale: "5", speed: "Medium" });
  invalidateSingerCache();
  const agent = await superAdmin();
  const res = await agent.get("/admin/singers");
  assert.equal(res.status, 200);
  const page = partOf(res.text, '<div class="sd-chrome sd-page sd-admin-list sd-singers" data-singers-root data-testid="admin-singers">');
  noInline(page.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/singers");
  assert.doesNotMatch(page, /<script>/, "no inline script");
  assert.match(page, /<script src="\/js\/admin-singers\.js\?v=\d+"><\/script>/);
  assert.match(page, /<h1 class="sd-title-2">Singers<\/h1>/);
  for (const f of ["all", "gents", "ladies", "unset", "pin", "nopin"]) assert.ok(page.includes(`data-action="singer-filter" data-filter="${f}"`), f);
  assert.match(page, /<label for="singerSearchInput" class="sd-visually-hidden">Find a singer<\/label>/);

  const rowOf = (name) => {
    const at = page.indexOf(`data-name="${name}"`);
    assert.ok(at > 0, name);
    return page.slice(page.lastIndexOf("<li", at), page.indexOf("</li>", at));
  };
  const one = rowOf("r44 no &lt;voice&gt;");
  assert.match(one, /<span class="sd-row__title sd-singers__name">R44 No &lt;Voice&gt;<\/span>/);
  assert.match(one, /<span data-slot="voice">Voice not set<\/span> · 0 bhajans/);
  assert.match(one, new RegExp(`data-action="singer-voice" data-id="${noVoice.id}" data-gender="Male">Gents</button>`));
  assert.match(one, /No PIN<\/span>/);
  assert.match(one, new RegExp(`action="/api/admin/singer-setup-code/${noVoice.id}"`), "a super admin can give a setup code");
  assert.match(one, new RegExp(`data-action="singer-pin" data-id="${noVoice.id}"`));
  // Delete opens a sheet that says what goes (release plan S9), and asks once more.
  assert.match(one, new RegExp(`data-action="singer-delete" data-id="${noVoice.id}"`));
  assert.match(page, /id="deleteSingerForm" method="POST" action="\/admin\/singers" data-confirm="[^"]+"/);
  const unlisted = rowOf("r44 not listed");
  assert.match(unlisted, /Sang before, but is not in the list/);
  assert.match(unlisted, /<form method="POST" action="\/api\/admin\/add-singer">[\s\S]*<input type="hidden" name="name" value="R44 Not Listed">/);
  // The sheets.
  for (const id of ["addSingerSheet", "importSheet", "editSingerSheet", "pinSingerSheet", "deleteSingerSheet"]) assert.ok(page.includes(`id="${id}"`), id);
  assert.match(page, /<form class="sd-console__copy-form" method="POST" action="\/api\/admin\/singers\/import-csv">/);

  // A regular admin edits names and voices, but sees no PIN or delete actions.
  const regular = await regularAdmin();
  const theirs = partOf((await regular.get("/admin/singers")).text, "data-singers-root");
  assert.doesNotMatch(theirs, /singer-setup-code|reset-singer-pin|delete-singer|singer-delete|data-action="singer-pin"|id="pinSingerSheet"/);
  assert.match(theirs, new RegExp(`data-action="singer-edit" data-id="${noVoice.id}"`));

  await sung.destroy();
  await noVoice.destroy();
  invalidateSingerCache();
});

test("R4.4: the administrators: role, sign-in and state in plain words; the form in two parts; a new password", async () => {
  const AdminUser = require("../models/AdminUser");
  const regularRow = await AdminUser.findOne({ where: { username: "regular_admin" } });
  const agent = await superAdmin();
  const res = await agent.get("/admin/admin-users");
  assert.equal(res.status, 200);
  const page = partOf(res.text, '<div class="sd-chrome sd-page sd-admin-list" data-admins-root data-testid="admin-users">');
  noInline(page.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/admin-users");
  assert.match(page, /<script src="\/js\/admin-users\.js\?v=\d+"><\/script>/);
  assert.match(page, /<label for="adminsFilterInput" class="sd-visually-hidden">Find an administrator<\/label>/);
  assert.equal((res.text.match(/id="adminSearchInput"/g) || []).length, 1, "the top bar's search keeps its id to itself");
  const at = page.indexOf(`href="/admin/admin-users/${regularRow.id}/edit"`);
  const row = page.slice(page.lastIndexOf("<li", at), page.indexOf("</li>", at));
  assert.match(row, /data-role="standard" data-status="active" data-google="none"/);
  assert.match(row, /<span class="sd-status sd-status--published">Admin<\/span>/);
  assert.match(row, /Password<\/span>/);
  assert.match(row, /<span class="sd-status sd-status--open">Can sign in<\/span>/);
  assert.match(row, new RegExp(`<form method="POST" action="/admin/admin-users/${regularRow.id}/toggle-active" data-confirm="Switch off Regular Admin\\? They can no longer sign in\\.">`));

  const form = await agent.get(`/admin/admin-users/${regularRow.id}/edit`);
  const formPart = partOf(form.text, '<div class="sd-chrome sd-page sd-admin-form" data-testid="admin-user-form">');
  noInline(formPart, "the administrator's form");
  assert.doesNotMatch(formPart, /<script/);
  for (const [id, label] of [["adminDisplayName", "Name"], ["adminUsername", "Username"], ["adminGoogleEmail", "Google account (optional)"], ["adminPassword", "A new password (optional)"], ["adminRole", "Role"]]) {
    assert.ok(formPart.includes(`<label class="sd-field__label" for="${id}">${label}</label>`), label);
  }
  assert.match(formPart, /<select class="sd-select" id="adminRole" name="role">/, "another admin's role can change");

  const reset = await agent.get(`/admin/admin-users/${regularRow.id}/reset-password`);
  const resetPart = partOf(reset.text, '<div class="sd-chrome sd-page sd-admin-form" data-testid="admin-reset-password">');
  assert.match(resetPart, /<h1 class="sd-title-2">A new password for Regular Admin<\/h1>/);
  assert.match(resetPart, new RegExp(`<form class="sd-card sd-card--pad sd-admin-form__card" method="POST" action="/admin/admin-users/${regularRow.id}/reset-password">`));
  noInline(resetPart, "a new password");
});

test("R4.4: the deity rules: at least and at most for each deity with − and +, ready-made sets, one save", async () => {
  const agent = await superAdmin();
  const res = await agent.get("/admin/rules");
  assert.equal(res.status, 200);
  const page = partOf(res.text, '<div class="sd-chrome sd-page sd-admin-list sd-rules" data-rules-root data-date="default" data-testid="admin-rules">');
  noInline(page.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/rules");
  assert.doesNotMatch(page, /<script>/);
  assert.match(page, /<script src="\/js\/admin-rules\.js\?v=\d+"><\/script>/);
  assert.match(page, /Every session, unless a session has its own/);
  for (const p of ["traditional", "open", "strict"]) assert.ok(page.includes(`data-action="rules-preset" data-preset="${p}"`), p);
  const ganesha = page.slice(page.indexOf('data-deity="ganesha"'), page.indexOf("</li>", page.indexOf('data-deity="ganesha"')));
  assert.match(ganesha, /<span class="sd-tile-icon sd-deity sd-deity--ganesha" aria-hidden="true"><img class="sd-icon sd-deity__art" src="\/images\/deities\/ganesha\.webp\?v=\d+" alt="" width="64" height="64" decoding="async"><\/span>/);
  assert.match(ganesha, /<input type="number" class="sd-input sd-num rule-min" value="\d+" min="0" max="9" inputmode="numeric" aria-labelledby="rule-ganesha rule-ganesha-min">/);
  assert.match(ganesha, /<input type="number" class="sd-input sd-num rule-max" value="\d+" min="0" max="99"/);
  assert.match(ganesha, /data-action="rules-step" data-step="-1" data-max="9">/);
  assert.match(ganesha, /<input type="hidden" class="rule-deity" value="Ganesha">/);
  assert.match(page, /<div class="sd-console__savebar" id="rulesSaveBar" role="region" aria-label="The changed rules" hidden>/);
  const forOne = await agent.get("/admin/rules?date=2027-03-04");
  assert.match(forOne.text, /The session of Thursday 4 March 2027: how many bhajans/);
  assert.match(forOne.text, /href="\/admin\/date\/2027-03-04"/, "back to that session");
});

test("R4.4: the reports for the admins: by state, kind and category; a ticket's data is page data, not a handler", async () => {
  const BhajanReport = require("../models/BhajanReport");
  const report = await BhajanReport.create({
    ticket_code: "REP-4404",
    report_type: "general",
    bhajan_title: "R44 <Broken> page",
    categories: JSON.stringify(["app_bug"]),
    description: "It did not load </script><script>alert(1)</script>",
    reporter_name: "R44 Reporter",
    status: "pending"
  });
  const agent = await superAdmin();
  const res = await agent.get("/admin/reports");
  assert.equal(res.status, 200);
  const page = partOf(res.text, '<div class="sd-chrome sd-page sd-admin-list sd-reports-admin" data-reports-admin-root data-testid="admin-reports">');
  const markup = page.replace(/<script[\s\S]*?<\/script>/g, "");
  noInline(markup, "/admin/reports");
  assert.doesNotMatch(res.text, /<style>/, "the page's own style block is gone");
  assert.match(page, /<script src="\/js\/admin-reports\.js\?v=\d+"><\/script>/);
  for (const [st, label] of [["pending", "Waiting"], ["under_review", "Being checked"], ["resolved", "Fixed"], ["closed", "Closed"]]) {
    assert.ok(page.includes(`href="/admin/reports?status=${st}">${label} `), label);
  }
  assert.match(page, /<select class="sd-select" id="reportsType" name="type" data-autosubmit>/);
  const at = page.indexOf('id="report-row-' + report.id + '"');
  const row = page.slice(at, page.indexOf("</li>", at));
  assert.match(row, /<span class="sd-reports__code sd-num">REP-4404<\/span>/);
  assert.match(row, /<span class="sd-status sd-status--locked">Waiting<\/span>/);
  assert.match(row, /R44 &lt;Broken&gt; page/);
  assert.match(row, /<span class="sd-caption">Something broken<\/span>/);
  assert.match(row, new RegExp(`data-action="report-open" data-id="${report.id}"`));
  const data = JSON.parse(page.match(/<script id="reportsData" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  const mine = data.find((r) => r.id === report.id);
  assert.equal(mine.description, "It did not load </script><script>alert(1)</script>", "the data comes back whole");
  assert.doesNotMatch(page.match(/<script id="reportsData"[\s\S]*?<\/script>/)[0].slice(40, -9), /<\/script>/i, "and cannot close its script tag");
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-console-sheet sd-console-sheet--wide" id="reviewModal" aria-labelledby="modalBhajanTitle">/);
  assert.match(page, /data-action="report-quick" data-quick="missing_bhajan">The bhajan added<\/button>/);
  await report.destroy();
});

test("R4.4: analytics, activity and the audit log: stat tiles, one-hue bars with their figures in text, plain lists", async () => {
  const agent = await superAdmin();
  // Two bhajans sung a week ago (release plan S6: the page counts sessions already held, in a period).
  const BhajanSubmission = require("../models/BhajanSubmission");
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const sung = await BhajanSubmission.bulkCreate([
    { session_date: weekAgo, singer_name: "R44 Asha", gender: "Female", title: "R44 Jaya Ganesha", deity: "Ganesha", scale: "5", speed: "Slow" },
    { session_date: weekAgo, singer_name: "R44 Mohan", gender: "Male", title: "R44 Hari Om", deity: "Shiva", scale: "4", speed: "Fast" }
  ]);
  const analytics = await agent.get("/admin/analytics?range=all&refresh=1");
  await BhajanSubmission.destroy({ where: { id: sung.map((r) => r.id) } });
  assert.equal(analytics.status, 200);
  const a = partOf(analytics.text, '<div class="sd-chrome sd-page sd-admin-list sd-analytics" data-analytics-root data-testid="admin-analytics">');
  noInline(a.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/analytics");
  assert.match(a, /<script src="\/js\/admin-analytics\.js\?v=\d+"><\/script>/);
  assert.match(a, /<span class="sd-console__stat-label">bhajans sung<\/span>/);
  assert.match(a, /<h2 class="sd-console__heading" id="byDeityTitle">Deities<\/h2>/);
  assert.match(a, /<h2 class="sd-console__heading" id="byTempoTitle">Tempo<\/h2>/);
  // Every bar has its share for the script, and its figures as text beside it.
  const bars = [...a.matchAll(/<li class="sd-bars__row" data-share="([\d.]+)">[\s\S]*?<span class="sd-bars__figure">([\s\S]*?)<\/span>\s*<\/li>/g)];
  assert.ok(bars.length >= 1, "the deities' bars at least");
  for (const [, share, figure] of bars) {
    assert.ok(Number(share) >= 0 && Number(share) <= 100, share);
    assert.match(figure, /\d/, "a figure in text");
  }
  // Tempo: one bar in parts and a legend with every figure, in tempo's own order (release plan S6).
  const tempo = a.slice(a.indexOf('id="byTempoTitle"'));
  assert.ok(tempo.indexOf(">Slow<") < tempo.indexOf(">Medium<") && tempo.indexOf(">Medium<") < tempo.indexOf(">Fast<"), "tempo keeps its own order");
  assert.match(tempo, /<svg class="sd-segbar" width="100%" height="44" role="img" aria-label="Tempo: [^"]+">/);

  const activity = await agent.get("/admin/activity-logs");
  assert.equal(activity.status, 200);
  const act = partOf(activity.text, '<div class="sd-chrome sd-page sd-admin-list sd-activity-admin" data-activity-admin-root data-testid="admin-activity">');
  noInline(act.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/activity-logs");
  assert.match(act, /<span class="sd-console__stat-value sd-num" id="cardOnlineAdmins">\d+<\/span>/);
  assert.match(act, /data-action="activity-purge"/, "a super admin can clear old steps");
  for (const t of ["singer", "admin", "guest"]) assert.ok(act.includes(`href="/admin/activity-logs?user_type=${t}"`), t);
  assert.match(act, /<label for="activitySearchInput" class="sd-visually-hidden">Find in these steps<\/label>/);

  const audit = await agent.get("/admin/audit-log");
  assert.equal(audit.status, 200);
  const au = partOf(audit.text, '<div class="sd-chrome sd-page sd-admin-list" data-testid="admin-audit-log">');
  noInline(au, "/admin/audit-log");
  assert.doesNotMatch(au, /<script/);
  assert.match(au, /<h1 class="sd-title-2">Audit log<\/h1>/);
});

test("R4.5: missing bhajans: each title with Find in the Songbook (Add as new for super admins), in sheets, no inline code", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const title = "R45 Unmatched <Bhajan> Title";
  const sung = await BhajanSubmission.create({ session_date: "2025-01-09", singer_name: "R45 Singer", gender: "Male", title, deity: "Sai", scale: "5", speed: "Medium" });
  const agent = await superAdmin();
  const first = await agent.get("/admin/missing-bhajans");
  assert.equal(first.status, 200);
  const pages = Number((first.text.match(/<span class="sd-console__stat-value sd-num">\d+ of (\d+)<\/span>/) || [])[1]);
  assert.ok(pages >= 1, "the pages tile");
  let page = "";
  for (let n = 1; n <= pages && !page.includes("R45 Unmatched"); n++) {
    page = partOf((await agent.get(`/admin/missing-bhajans?page=${n}`)).text, '<div class="sd-chrome sd-page sd-admin-list sd-missing" data-missing-root data-superadmin="1" data-testid="admin-missing">');
  }
  noInline(page.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/missing-bhajans");
  assert.match(page, /<script src="\/js\/admin-missing\.js\?v=\d+"><\/script>/);
  assert.match(page, /<h1 class="sd-title-2">Missing bhajans<\/h1>/);
  // The title is text (escaped), with its two actions named after it for a screen reader.
  assert.ok(page.includes('data-submitted-title="R45 Unmatched &lt;Bhajan&gt; Title"'), "escaped in the attribute");
  assert.match(page, /Find in the Songbook<span class="sd-visually-hidden">: R45 Unmatched &lt;Bhajan&gt; Title<\/span>/);
  assert.match(page, /Add as new<span class="sd-visually-hidden">: R45 Unmatched &lt;Bhajan&gt; Title<\/span>/);
  // The finder and the new-bhajan form are sheets; a found bhajan is built from a template, not from HTML strings.
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-console-sheet" id="missingLinkSheet"/);
  assert.match(page, /<input type="search" id="missingLinkQuery" class="mb-master-search-input"/);
  assert.match(page, /<template id="missingResultTemplate">/);
  assert.match(page, /<dialog class="sd-sheet sd-chrome sd-console-sheet" id="missingBhajanModal"/);
  for (const id of ["mbTitle", "mbDeity", "mbTempo", "mbShruti", "mbShrutiFemale", "mbRaga", "mbLevel"]) assert.ok(page.includes(`for="${id}"`), id);
  const script = require("fs").readFileSync(require("path").join(__dirname, "../public/js/admin-missing.js"), "utf8");
  assert.doesNotMatch(script, /innerHTML/, "results are built with textContent");
  assert.match(script, /\/api\/admin\/reconcile-bhajan/);
  assert.match(script, /\/api\/add-master-bhajan/);
  await sung.destroy();
});

test("R4.5: archived bhajans: a search over all and over the page, Restore for super admins after a confirmation", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const gone = await MasterBhajan.create({ title: "R45 Archived <Old> Bhajan", deity: "Rama", tempo: "Slow", shruti: "4P", is_active: false });
  const agent = await superAdmin();
  const res = await agent.get(`/admin/archived-master-bhajans?q=${encodeURIComponent("R45 Archived")}`);
  assert.equal(res.status, 200);
  const page = partOf(res.text, '<div class="sd-chrome sd-page sd-admin-list" data-archived-root data-testid="admin-archived">');
  noInline(page.replace(/<script[\s\S]*?<\/script>/g, ""), "/admin/archived-master-bhajans");
  assert.match(page, /<h2 class="sd-console__heading" id="archivedTitle">1 archived bhajan matches “R45 Archived”<\/h2>/);
  assert.match(page, /<label for="filterArchivedTitle" class="sd-visually-hidden">/);
  assert.ok(page.includes("R45 Archived &lt;Old&gt; Bhajan"), "the title as text");
  assert.match(page, new RegExp(`No\. ${gone.id} · Rama · Slow · Pitch 4P`));
  assert.match(page, new RegExp(`data-action="archived-restore" data-id="${gone.id}"`));

  const regular = await regularAdmin();
  const seen = await regular.get(`/admin/archived-master-bhajans?q=${encodeURIComponent("R45 Archived")}`);
  assert.equal(seen.status, 200);
  assert.ok(seen.text.includes("R45 Archived &lt;Old&gt; Bhajan"));
  assert.doesNotMatch(seen.text, /data-action="archived-restore"/, "only super admins restore");
  await gone.destroy();
});

test("R4.5: import, backup, reset, the entry editor and the admin error page: plain forms on Sandhya, no inline code", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const entry = await BhajanSubmission.create({ session_date: "2025-01-16", singer_name: "R45 Editor <Singer>", gender: "Female", title: "R45 Editable Bhajan", deity: "Sai", scale: "5", speed: "medium fast" });
  const agent = await superAdmin();
  const mainOf = (text, start) => partOf(text, start);

  const edit = await agent.get(`/admin/edit/${entry.id}`);
  assert.equal(edit.status, 200);
  const e = mainOf(edit.text, '<div class="sd-chrome sd-page sd-admin-form" data-testid="admin-edit-entry">');
  noInline(e, "/admin/edit/:id");
  assert.doesNotMatch(e, /<script/);
  for (const h of ["The session", "Who sings", "The bhajan"]) assert.ok(e.includes(`>${h}</h2>`), h);
  for (const id of ["editSessionDate", "editDeity", "editSingerName", "editPartnerName", "editTitle", "editScale", "editSpeed", "editRaga"]) assert.ok(e.includes(`for="${id}"`), id);
  assert.match(e, /<option value="medium fast" selected>Medium fast<\/option>/);
  assert.ok(e.includes('value="R45 Editor &lt;Singer&gt;"'), "values are escaped");
  assert.match(e, /<p class="sd-meta">R45 Editable Bhajan · Thursday,? 16 January 2025<\/p>/, "the date in words (ICU may add a comma)");

  const backup = await agent.get("/admin/download-backup");
  assert.equal(backup.status, 200);
  const b = mainOf(backup.text, '<div class="sd-chrome sd-page sd-admin-form" data-testid="admin-download-backup">');
  noInline(b, "/admin/download-backup");
  assert.match(b, /<input class="sd-input" type="password" id="admin_password" name="admin_password" required autocomplete="current-password">/);

  const reset = await agent.get("/admin/danger-reset-history");
  assert.equal(reset.status, 200);
  const r = mainOf(reset.text, '<div class="sd-chrome sd-page sd-admin-form" data-testid="admin-danger-reset">');
  noInline(r, "/admin/danger-reset-history");
  assert.equal((r.match(/sd-danger-zone"/g) || []).length, 2, "what it deletes and the form are marked as the danger zone");
  assert.match(r, /<button class="sd-btn sd-btn--danger" type="submit">[\s\S]*?Delete all session history<\/button>/);

  const imp = await agent.get("/admin/import-sessions");
  assert.equal(imp.status, 200);
  const i = mainOf(imp.text, '<div class="sd-chrome sd-page sd-admin-list sd-import" data-testid="admin-import-sessions">');
  noInline(i, "/admin/import-sessions");
  assert.match(i, /<textarea class="sd-input sd-admin-form__text sd-import__text" id="rawSessionText" name="raw_text" required/);
  assert.equal((i.match(/<input type="radio" name="date_format"/g) || []).length, 3);

  // A regular admin at a super admin's page: the admin error page, in plain words, inside the frame.
  const regular = await regularAdmin();
  const denied = await regular.get("/admin/import-sessions");
  assert.equal(denied.status, 403);
  const d = mainOf(denied.text, '<div class="sd-chrome sd-page sd-state" data-testid="admin-error">');
  noInline(d, "the admin error page");
  assert.match(d, /<h1 class="sd-title-3" data-role="error-title">Super admins only<\/h1>/);
  assert.match(d, /<a href="\/admin" class="sd-btn sd-btn--primary" data-role="error-back">Back to Sessions<\/a>/);
  assert.ok(denied.text.includes('<aside class="sd-chrome sd-admin-side"'), "inside the admin frame");
  await entry.destroy();
});

test("R4: every select box on a Sandhya page carries its arrow (the select hides the browser's own)", () => {
  const fs = require("fs");
  const path = require("path");
  const views = path.join(__dirname, "../views");
  const files = [];
  (function walk(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory()) walk(path.join(dir, f.name));
      else if (f.name.endsWith(".ejs")) files.push(path.join(dir, f.name));
    }
  })(views);
  const bare = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/<div class="sd-select-wrap[^"]*">([\s\S]*?)<\/div>/g)) {
      if (!m[1].includes('icon("chevron-down"')) bare.push(`${path.relative(views, file)}: ${(m[1].match(/id="([^"]+)"/) || [, "?"])[1]}`);
    }
  }
  assert.deepEqual(bare, [], "select boxes without their arrow");
});

test("R4.7: admin sign-in on Sandhya, Google's button only where it works, and no inline script signing in or out", async () => {
  const page = await request(app).get("/admin-login");
  assert.equal(page.status, 200);
  // The card, up to its last link (the old frame around it has no <main>).
  const from = page.text.indexOf('<div class="sd-chrome sd-page sd-auth" data-testid="admin-login">');
  assert.ok(from > 0, "the sign-in card");
  const login = page.text.slice(from, page.text.indexOf("The singers' app</a>", from));
  noInline(login, "/admin-login");
  assert.doesNotMatch(login, /<script>/);
  assert.match(login, /<label class="sd-field__label" for="username">Username<\/label>/);
  assert.match(login, /<input class="sd-input" id="password" type="password" name="password" required autocomplete="current-password">/);
  assert.match(login, /<a class="sd-auth__link" href="\/forgot-password">Forgotten your password\?<\/a>/);

  // Signing in: the hand-off page has no inline script; its script keeps the name and goes on to a page of this app.
  const agent = request.agent(app).set("X-Forwarded-For", "10.41.0.7");
  const form = await agent.get("/admin-login?next=/admin/bulletins");
  const signedIn = await agent
    .post("/admin-login")
    .type("form")
    .send({ username: process.env.SUPER_ADMIN_USER, password: process.env.SUPER_ADMIN_PASS, next: "/admin/bulletins", _csrf: csrfOf(form.text) });
  assert.equal(signedIn.status, 200);
  assert.match(signedIn.text, /<body data-handoff="in" data-target="\/admin\/bulletins" data-name="[^"]+" data-role="super_admin">/);
  assert.match(signedIn.text, /<script src="\/js\/admin-handoff\.js\?v=\d+"><\/script>/);
  assert.doesNotMatch(signedIn.text, /<script>/);
  const csrf = csrfOf((await agent.get("/admin/bulletins")).text);
  const out = await agent.post("/logout").set("X-CSRF-Token", csrf);
  assert.equal(out.status, 200);
  assert.match(out.text, /<body data-handoff="out" data-target="\/"/);
  assert.doesNotMatch(out.text, /<script>/);
  const handoff = require("fs").readFileSync(require("path").join(__dirname, "../public/js/admin-handoff.js"), "utf8");
  assert.match(handoff, /if \(!target\.startsWith\("\/"\) \|\| target\.startsWith\("\/\/"\)\) target = "\/";/, "only a page of this app");
});

test("R4.8: no admin page has an inline script, handler or style attribute (the studio is R5's)", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const Bulletin = require("../models/Bulletin");
  const entry = await BhajanSubmission.create({ session_date: "2025-01-23", singer_name: "R48 Singer", gender: "Male", title: "R48 Bhajan", deity: "Sai", scale: "5", speed: "Medium" });
  const bulletin = await Bulletin.create({ title: "R48 Bulletin", content: "Words", category: "event", status: "draft" });
  const agent = await superAdmin();
  const pages = [
    "/admin", "/admin/date/2025-01-23", `/admin/edit/${entry.id}`, "/admin/missing-bhajans", "/admin/archived-master-bhajans",
    "/admin/activity-logs", "/admin/audit-log", "/admin/rules", "/admin/import-sessions", "/admin/admin-users",
    "/admin/admin-users/new", "/admin/analytics", "/admin/singers", "/admin/bulletins", "/admin/bulletins/new",
    `/admin/bulletins/${bulletin.id}/edit`, "/admin/notifications", "/admin/reports", "/admin/search?q=sai",
    "/admin/download-backup", "/admin/danger-reset-history", "/admin/diwali", "/admin/diwali/entry",
    "/admin/diwali/import", "/admin/diwali/sequence/editor", "/admin/design", "/admin/date/2026-99-99"
  ];
  const problems = [];
  for (const url of pages) {
    const res = await agent.get(url);
    if (![200, 400].includes(res.status)) {
      problems.push(`${url}: ${res.status}`);
      continue;
    }
    const html = res.text;
    // Data blocks (type="application/json") are not scripts; every other script has a src.
    const inlineScripts = [...html.matchAll(/<script\b([^>]*)>/g)].filter(([, attrs]) => !/\bsrc=/.test(attrs) && !/type="application\/(ld\+)?json"/.test(attrs));
    if (inlineScripts.length) problems.push(`${url}: inline script ${inlineScripts[0][0]}`);
    const handler = html.match(/<[a-z][^>]*\son[a-z]+=["'][^>]*>/i);
    if (handler) problems.push(`${url}: handler ${handler[0].slice(0, 120)}`);
    const style = html.match(/<[a-z][^>]*\sstyle=["'][^>]*>/i);
    if (style) problems.push(`${url}: style ${style[0].slice(0, 120)}`);
  }
  await entry.destroy();
  await bulletin.destroy();
  assert.deepEqual(problems, []);
});

test("R7 follow-up: on phones and tablets the admin pages keep the app's tab bar at their foot, with + for a new entry", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { APP_TABS } = require("../services/appTabs");
  const agent = await superAdmin();
  for (const url of ["/admin", "/admin/singers", "/admin/bulletins"]) {
    const page = (await agent.get(url)).text;
    const at = page.indexOf('<div class="sd-dock sd-admin-dock sd-chrome" id="adminDock" data-testid="admin-dock">');
    assert.ok(at > page.indexOf("</main>"), url + ": the dock, after the page");
    const dock = page.slice(at, page.indexOf("</div>", at) + "</div>".length);
    noInline(dock, url + ": the dock");
    assert.match(dock, /<nav class="sd-tabbar bp-blur" aria-label="The singers' app">/);
    const tabs = [...dock.matchAll(/<a class="sd-tab" href="([^"]+)" data-tab="([a-z]+)"><svg [^>]*aria-hidden="true"[^>]*>.*?<\/svg><span>([^<]+)<\/span><\/a>/g)];
    assert.deepEqual(tabs.map((m) => [m[1], m[2], m[3]]), APP_TABS.map((t) => [t.href, t.key, t.label]), url + ": the app's four tabs");
    assert.match(dock, /<a class="sd-fab" href="\/submit-form\?admin=true" data-tab="new"><svg [^>]*role="img" aria-label="New entry"/);
  }

  // The app's own tab bar is built from the same list (the shell, as the app serves it: BP_TEST_SHELL).
  const before = process.env.BP_TEST_SHELL;
  process.env.BP_TEST_SHELL = "1";
  let shell;
  try {
    shell = (await request(app).get("/master-bank")).text;
  } finally {
    if (before === undefined) delete process.env.BP_TEST_SHELL;
    else process.env.BP_TEST_SHELL = before;
  }
  for (const t of APP_TABS) assert.ok(shell.includes(`<a class="sd-tab" href="${t.href}" id="tab-btn-${t.key}" data-nav-tab="${t.key}" data-testid="${t.testid}"`), t.key);

  // Phones and tablets only (the desktop has the sidebar), above nothing it would hide, never over the Live Studio.
  const css = fs.readFileSync(path.join(__dirname, "..", "public", "css", "sandhya", "pages", "admin.css"), "utf8").replace(/\r\n/g, "\n");
  const dockCss = css.slice(css.indexOf("/* ---------- The dock (phones and tablets) ----------"));
  assert.match(dockCss, /\n\.sd-admin-dock \{\n  display: none;\n\}/);
  const phones = dockCss.slice(dockCss.indexOf("@media (max-width: 1024px) {"));
  assert.match(phones, /\.sd-admin-dock \{\n    display: flex;/);
  assert.match(phones, /\.sd-admin__main \.page-body \{\n    padding-bottom: var\(--sd-admin-dock-room\);/, "the page scrolls clear of it");
  assert.match(phones, /\.sd-console__savebar \{\n    bottom: calc\(var\(--sd-admin-dock-room\) - var\(--sd-space-2\)\);/, "the save bar above it");
  assert.match(phones, /\.admin-layout:has\(\.ls-studio-wrap\) > \.sd-admin-dock \{\n    display: none;/, "not in the Live Studio");
  assert.match(css, /@media \(max-width: 1024px\) \{\n  \.sd-admin-side \{/, "where the sidebar is a drawer");
});
