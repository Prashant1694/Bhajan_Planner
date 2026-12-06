// Release plan S7b: a singer's own bhajan. The singer who marked it may withdraw it, or change it for another in one
// step (Mark with ?replace=<id>), until marking closes and while the session is not locked; the partner is told.
// Home and My Hub offer both; Home counts down to marking's close for a singer who has not marked yet; Mark's list
// offers the bhajans not sung here for a while.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const { mayChange, changeableIds } = require("../services/myEntries");
const { getLocalDateStr } = require("../services/helpers");
const { addDays } = require("../services/sessionTimes");

const csrfOf = (html) => (String(html).match(/name="csrf-token"\s+content="([^"]+)"/i) || [])[1] || "";
const formCsrfOf = (html) => (String(html).match(/<input type="hidden" name="_csrf" value="([^"]+)"/) || [])[1] || "";
const ist = (ymd, hm) => new Date(`${ymd}T${hm}:00+05:30`);

// A special session tomorrow: open for marking until midnight tonight, whatever day the tests run.
const TOMORROW = addDays(getLocalDateStr(), 1);
let opened = false;
async function openTomorrow() {
  if (opened) return;
  const SessionPermission = require("../models/SessionPermission");
  await SessionPermission.create({ date: TOMORROW, type: "special", description: "S7b test session" });
  opened = true;
}

let ipCount = 0;
async function makeSinger(name, pin) {
  const bcrypt = require("bcrypt");
  const Singer = require("../models/Singer");
  const row = await Singer.create({ name, gender: "Male", pin: await bcrypt.hash(pin, 10), pin_set_at: new Date(), failed_attempts: 0 });
  require("../services/catalogCache").invalidateSingerCache();
  return row.id;
}

async function signedIn(singerId, pin) {
  ipCount += 1;
  const agent = request.agent(app).set("X-Forwarded-For", `10.77.0.${ipCount}`);
  const page = await agent.get("/singer/login");
  const csrf = csrfOf(page.text);
  const res = await agent.post("/api/singer/login").set("X-CSRF-Token", csrf).send({ singer_id: singerId, pin });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { agent, csrf };
}

async function guruBhajans(...titles) {
  const MasterBhajan = require("../models/MasterBhajan");
  const rows = [];
  for (const title of titles) rows.push(await MasterBhajan.create({ title, deity: "Guru", shruti: "5", is_active: true }));
  require("../services/catalogCache").invalidateMasterCache();
  return rows;
}

function entry(fields) {
  const BhajanSubmission = require("../models/BhajanSubmission");
  return BhajanSubmission.create({ session_date: TOMORROW, gender: "Male", deity: "Guru", scale: "5", speed: "Medium", ...fields });
}

test("S7b: only the singer who marked it may change it, before marking closes and while the session is not locked", async () => {
  const mine = { id: 1, singer_name: "Asha  Rao", partner_name: "Meera", session_date: "2030-01-10" };
  const asha = { name: " asha rao " };
  assert.deepEqual(await mayChange(mine, asha, { now: ist("2030-01-09", "23:58"), locked: false }), { ok: true });
  assert.deepEqual(await mayChange(mine, asha, { now: ist("2030-01-10", "00:01"), locked: false }), { ok: false, reason: "closed" }, "marking closed at midnight");
  assert.deepEqual(await mayChange(mine, { name: "Meera" }, { now: ist("2030-01-09", "10:00"), locked: false }), { ok: false, reason: "notYours" }, "not the partner");
  assert.deepEqual(await mayChange(mine, asha, { now: ist("2030-01-09", "10:00"), locked: true }), { ok: false, reason: "locked" });
  assert.deepEqual(await mayChange(mine, null, { now: ist("2030-01-09", "10:00") }), { ok: false, reason: "notYours" });

  const SessionMeta = require("../models/SessionMeta");
  await SessionMeta.create({ session_date: "2030-01-17", is_locked: true });
  const ids = await changeableIds(
    [mine, { id: 2, singer_name: "Asha Rao", session_date: "2030-01-17" }, { id: 3, singer_name: "Someone", session_date: "2030-01-10" }],
    asha,
    ist("2030-01-08", "12:00")
  );
  assert.deepEqual([...ids], [1], "a locked session's and another singer's are left out");
});

test("S7b: a singer withdraws their own bhajan, not another's nor a locked session's; the partner is told", async () => {
  await openTomorrow();
  const Notification = require("../models/Notification");
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SessionMeta = require("../models/SessionMeta");
  const [a, b] = await guruBhajans("S7b Withdraw One", "S7b Withdraw Two");
  const lead = await makeSinger("S7b Lead", "5821");
  const partner = await makeSinger("S7b Partner", "5822");
  const own = await entry({ singer_name: "S7b Lead", partner_name: "S7b Partner", title: a.title, master_id: a.id });
  const other = await entry({ singer_name: "S7b Someone Else", title: b.title, master_id: b.id });

  const stranger = request.agent(app).set("X-Forwarded-For", "10.77.1.1");
  const csrfPage = await stranger.get("/singer/login");
  const none = await stranger.post(`/api/my-bhajans/${own.id}/withdraw`).set("X-CSRF-Token", csrfOf(csrfPage.text)).send({});
  assert.equal(none.status, 401, "signed in first");

  const { agent, csrf } = await signedIn(lead, "5821");
  const notMine = await agent.post(`/api/my-bhajans/${other.id}/withdraw`).set("X-CSRF-Token", csrf).send({});
  assert.equal(notMine.status, 403);
  assert.ok(await BhajanSubmission.findByPk(other.id), "another singer's bhajan stays");
  const missing = await agent.post("/api/my-bhajans/99999999/withdraw").set("X-CSRF-Token", csrf).send({});
  assert.equal(missing.status, 404);

  const done = await agent.post(`/api/my-bhajans/${own.id}/withdraw`).set("X-CSRF-Token", csrf).send({ title: own.title });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.success, true);
  assert.equal(await BhajanSubmission.findByPk(own.id), null, "off the lineup");
  const told = await Notification.findOne({ where: { type: "partner_withdrew" }, raw: true });
  assert.ok(told, "the partner is told");
  assert.equal(told.event_key, `partner_withdrew:${own.id}:${partner}`);
  assert.equal(Number(told.target_singer_id), partner);
  assert.match(told.title, /withdrawn/);

  const again = await entry({ singer_name: "S7b Lead", title: a.title, master_id: a.id });
  await SessionMeta.upsert({ session_date: TOMORROW, is_locked: true });
  try {
    const locked = await agent.post(`/api/my-bhajans/${again.id}/withdraw`).set("X-CSRF-Token", csrf).send({});
    assert.equal(locked.status, 409);
    assert.match(locked.body.error, /locked/);
    assert.ok(await BhajanSubmission.findByPk(again.id), "kept while the session is locked");
  } finally {
    await SessionMeta.upsert({ session_date: TOMORROW, is_locked: false });
    await BhajanSubmission.destroy({ where: { session_date: TOMORROW } });
  }
});

test("S7b: Home counts down to marking's close, then offers Practise, Change and Withdraw; My Hub offers Change and Withdraw to the singer who marked it", async (t) => {
  const { getThursdaySubmissionStatus } = require("../services/helpers");
  if (getThursdaySubmissionStatus().isThursdayLiveActive) return t.skip("Thursday's session is on: Home shows it first");
  await openTomorrow();
  const BhajanSubmission = require("../models/BhajanSubmission");
  const [a] = await guruBhajans("S7b Home Bhajan");
  const lead = await makeSinger("S7b Home Lead", "5831");
  const partner = await makeSinger("S7b Home Partner", "5832");
  const { agent } = await signedIn(lead, "5831");

  const before = await agent.get("/");
  assert.equal(before.status, 200);
  assert.match(before.text, /data-testid="home-countdown-closes"/, "marking's close counted down");
  assert.doesNotMatch(before.text, /data-testid="home-offer-actions"/);

  const own = await entry({ singer_name: "S7b Home Lead", partner_name: "S7b Home Partner", title: a.title, master_id: a.id });
  try {
    const home = await agent.get("/");
    assert.match(home.text, /data-testid="home-offer-actions"/);
    assert.ok(home.text.includes(`href="/bhajan/${a.id}"`), "Practise opens the bhajan's page");
    assert.ok(home.text.includes(`replace=${own.id}" data-testid="home-offer-change"`), "Change goes to Mark");
    assert.ok(home.text.includes(`data-action="withdraw-entry" data-id="${own.id}"`));
    assert.doesNotMatch(home.text, /data-testid="home-countdown-closes"/, "no countdown once marked");
    assert.match(home.text, /\/js\/my-entry\.js\?v=\d+/);

    const hub = await agent.get("/my-hub");
    assert.equal(hub.status, 200);
    assert.match(hub.text, /data-testid="hub-entry-actions"/);
    assert.ok(hub.text.includes(`replace=${own.id}"`));

    // The partner sees the bhajan, not the singer's buttons.
    const other = await signedIn(partner, "5832");
    const theirHome = await other.agent.get("/");
    assert.match(theirHome.text, /S7b Home Bhajan/);
    assert.doesNotMatch(theirHome.text, /data-testid="home-offer-change"/);
    const theirHub = await other.agent.get("/my-hub");
    assert.doesNotMatch(theirHub.text, /data-testid="hub-entry-actions"/);
  } finally {
    await BhajanSubmission.destroy({ where: { session_date: TOMORROW } });
  }
});

test("S7b: Mark with ?replace= puts the new bhajan in the old one's place in one step; the old partner is told", async () => {
  await openTomorrow();
  const BhajanSubmission = require("../models/BhajanSubmission");
  const DeityRule = require("../models/DeityRule");
  const Notification = require("../models/Notification");
  const [oldOne, newOne, someone] = await guruBhajans("S7b Old Guru", "S7b New Guru", "S7b Other Guru");
  const lead = await makeSinger("S7b Changer", "5841");
  const partner = await makeSinger("S7b Changer Partner", "5842");
  // Guru takes one bhajan this session: marking a second is refused, a change is not.
  await DeityRule.create({ session_date: TOMORROW, deity_name: "Guru", min_required: 0, max_allowed: 1 });
  const own = await entry({ singer_name: "S7b Changer", partner_name: "S7b Changer Partner", title: oldOne.title, master_id: oldOne.id });
  try {
    const { agent } = await signedIn(lead, "5841");
    const page = await agent.get(`/submit-form?session_date=${TOMORROW}&replace=${own.id}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /data-testid="mark-replacing"/);
    assert.ok(page.text.includes(`name="replace_entry_id" value="${own.id}"`));
    assert.ok(!page.text.includes('data-title="s7b old guru"'), "the old one is not in the lineup shown");

    const plain = await agent.get(`/submit-form?session_date=${TOMORROW}`);
    assert.doesNotMatch(plain.text, /data-testid="mark-replacing"/);
    assert.ok(plain.text.includes('data-title="s7b old guru"'));

    const form = (extra) => ({
      _csrf: formCsrfOf(page.text),
      session_date: TOMORROW,
      deity: "Guru",
      title: newOne.title,
      master_bhajan_id: newOne.id,
      speed: "Medium",
      scale: "5",
      ...extra
    });
    const full = await agent.post("/submit-form").type("form").send(form({}));
    assert.equal(full.status, 409, "without the change, Guru is full");

    const changed = await agent.post("/submit-form").type("form").send(form({ replace_entry_id: String(own.id) }));
    assert.equal(changed.status, 302, changed.text);
    assert.match(changed.headers.location, /success=true/);
    const rows = await BhajanSubmission.findAll({ where: { session_date: TOMORROW }, raw: true });
    assert.deepEqual(rows.map((r) => r.title), ["S7b New Guru"], "the new one in the old one's place");
    const told = await Notification.findOne({ where: { type: "partner_withdrew", target_singer_id: partner }, raw: true });
    assert.ok(told, "the old bhajan's partner is told");

    // Another singer's bhajan is not theirs to change: nothing is marked.
    const theirs = await entry({ singer_name: "S7b Not The Changer", title: someone.title, master_id: someone.id, deity: "Sai" });
    const refused = await agent.post("/submit-form").type("form").send(form({ replace_entry_id: String(theirs.id), deity: "Guru", title: oldOne.title, master_bhajan_id: oldOne.id }));
    assert.equal(refused.status, 409);
    assert.match(refused.text, /Only the singer who marked this bhajan can change it/);
    assert.ok(await BhajanSubmission.findByPk(theirs.id), "theirs stays");
    assert.equal(await BhajanSubmission.count({ where: { session_date: TOMORROW, title: oldOne.title } }), 0, "nothing marked");
    const another = await agent.get(`/submit-form?session_date=${TOMORROW}&replace=${theirs.id}`);
    assert.doesNotMatch(another.text, /data-testid="mark-replacing"/, "the page does not offer to change it");
  } finally {
    await BhajanSubmission.destroy({ where: { session_date: TOMORROW } });
    await DeityRule.destroy({ where: { session_date: TOMORROW } });
  }
});

test("S7b: Mark's list marks the bhajans sung here before but not for six months, matched by link or title", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const today = getLocalDateStr();
  const [rested, recent, never, byTitle] = await guruBhajans("S7b Rested Guru", "S7b Recent Guru", "S7b Never Guru", "S7b Title Guru");
  const past = (title, master_id, days) =>
    BhajanSubmission.create({ session_date: addDays(today, -days), singer_name: "S7b Past", gender: "Male", deity: "Guru", title, master_id, scale: "5", speed: "Medium" });
  await past(rested.title, rested.id, 500);
  await past(rested.title, rested.id, 400);
  await past(recent.title, recent.id, 30);
  await past(recent.title, recent.id, 600);
  await past("s7b title guru", null, 300);

  const res = await request(app).get("/api/master-bhajans/Guru");
  assert.equal(res.status, 200);
  const byId = new Map(res.body.map((row) => [row.id, row]));
  assert.equal(byId.get(rested.id).rested, addDays(today, -400), "the last day it was sung");
  assert.equal(byId.get(byTitle.id).rested, addDays(today, -300), "matched by its title");
  assert.equal(byId.get(recent.id).rested, undefined, "sung a month ago");
  assert.equal(byId.get(never.id).rested, undefined, "never sung here");

  const catalog = await require("../services/catalogCache").getMasterCatalog();
  assert.equal(catalog.lightRows.find((r) => r.id === rested.id).rested, undefined, "the catalogue's rows are not changed");

  // Sung again: no longer rested.
  await past(rested.title, rested.id, 3);
  const after = await request(app).get("/api/master-bhajans/Guru");
  assert.equal(after.body.find((r) => r.id === rested.id).rested, undefined);
});
