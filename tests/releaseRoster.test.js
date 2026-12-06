// Release plan S8a + S8c: the coordinators' roster. A singer marked as "not singing these days" leaves the sign-in
// list, the marking reminders and the console's "Not marked yet", and is active again once a bhajan is marked for
// them. While marking is open, the session console lists who has not marked (the regulars first, ticked) and
// "Remind them" sends each one ticked a reminder of their own, once a day. Two entries for one person are merged:
// the singer kept gets the other's history, songbook, phones and tickets.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const { getLocalDateStr } = require("../services/helpers");
const { addDays } = require("../services/sessionTimes");

const csrfOf = (html) => {
  const m = String(html).match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || String(html).match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
};

async function signedInAdmin(username, password, ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username, password, _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  const home = await agent.get("/admin/singers");
  return { agent, csrf: csrfOf(home.text) };
}
const superAdmin = () => signedInAdmin(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.88.0.1");
const regularAdmin = () => signedInAdmin("regular_admin", "AdminPass#12345", "10.88.0.2");

// A special session tomorrow: open for marking until midnight tonight, whatever day the tests run.
const TOMORROW = addDays(getLocalDateStr(), 1);
let opened = false;
async function openTomorrow() {
  if (opened) return;
  await require("../models/SessionPermission").create({ date: TOMORROW, type: "special", description: "S8 test session" });
  opened = true;
}

async function singer(name, fields = {}) {
  const Singer = require("../models/Singer");
  const row = await Singer.create({ name, gender: "Female", failed_attempts: 0, ...fields });
  require("../services/catalogCache").invalidateSingerCache();
  return row;
}

function sang(date, singerName, fields = {}) {
  return require("../models/BhajanSubmission").create({ session_date: date, singer_name: singerName, gender: "Female", deity: "Krishna", title: `S8 bhajan ${Math.random()}`, scale: "5", speed: "Medium", ...fields });
}

test("S8a: a singer not singing these days is off the sign-in list and the marking reminders", async () => {
  const { singersWithNothingToMark } = require("../services/sessionScheduler");
  const resting = await singer("S8 Resting Singer", { is_active: false });
  const active = await singer("S8 Active Singer");

  const page = await request(app).get("/singer/login");
  assert.doesNotMatch(page.text, /S8 Resting Singer/);
  assert.match(page.text, /S8 Active Singer/);

  const skip = await singersWithNothingToMark("2031-03-06");
  assert.ok(skip.includes(resting.id), "no reminder to them");
  assert.ok(!skip.includes(active.id));
});

test("S8a: the edit sheet's switch marks a singer inactive and back, and the audit log says so; marking a bhajan for them makes them active", async () => {
  const Singer = require("../models/Singer");
  const AdminAuditLog = require("../models/AdminAuditLog");
  const row = await singer("S8 Switch Singer");
  const { agent, csrf } = await regularAdmin();

  let res = await agent.post(`/api/admin/edit-singer/${row.id}`).type("form").send({ _csrf: csrf, name: "S8 Switch Singer", gender: "Female", has_active: "1", inactive: "1" });
  assert.equal(res.status, 302);
  assert.equal((await Singer.findByPk(row.id)).is_active, false);
  const audit = await AdminAuditLog.findOne({ where: { action: "SINGER_EDIT" }, order: [["id", "DESC"]], raw: true });
  assert.match(audit.target, /S8 Switch Singer/);
  assert.equal(audit.details, "not singing these days");

  const list = await agent.get("/admin/singers");
  const rowHtml = (list.text.match(/<li class="sd-row sd-singers__row" data-name="s8 switch singer"[\s\S]*?<\/li>/) || [])[0] || "";
  assert.match(rowHtml, /data-active="no"/);
  assert.match(rowHtml, /data-testid="singer-inactive"/);
  assert.match(list.text, /data-filter="inactive"/);

  // A form without the switch (an older page) leaves it as it is.
  await agent.post(`/api/admin/edit-singer/${row.id}`).type("form").send({ _csrf: csrf, name: "S8 Switch Singer", gender: "Male" });
  assert.equal((await Singer.findByPk(row.id)).is_active, false);

  // A bhajan marked for them: active again.
  await openTomorrow();
  const MasterBhajan = require("../models/MasterBhajan");
  const b = await MasterBhajan.create({ title: "S8 Krishna Bhajan", deity: "Krishna", shruti: "5", is_active: true });
  require("../services/catalogCache").invalidateMasterCache();
  const form = await agent.get(`/submit-form?admin=true&session_date=${TOMORROW}`);
  res = await agent
    .post("/submit-form")
    .type("form")
    .send({ _csrf: csrfOf(form.text), session_date: TOMORROW, singer_name: "S8 Switch Singer", gender: "Male", deity: "Krishna", title: b.title, master_bhajan_id: b.id, scale: "5", speed: "Medium" });
  assert.ok(res.status === 302 || res.status === 200, `${res.status}`);
  assert.equal((await Singer.findByPk(row.id)).is_active, true);
});

test("S8a: Not marked yet lists the singers who could still mark, the regulars first, and who a reminder reaches", async () => {
  const { notMarkedFor } = require("../services/notMarked");
  const PushSubscription = require("../models/PushSubscription");
  await openTomorrow();
  const regular = await singer("S8 Regular Rani");
  await sang(addDays(TOMORROW, -14), "S8 Regular Rani");
  const longAgo = await singer("S8 Long Ago Lata");
  await sang(addDays(TOMORROW, -200), "S8 Long Ago Lata");
  await singer("S8 Already Marked");
  await sang(TOMORROW, "S8 Already Marked");
  await singer("S8 Partner Pooja");
  await sang(TOMORROW, "S8 Someone Else", { partner_name: "s8 partner pooja " });
  await singer("S8 Away Asha", { unavailable_dates: JSON.stringify([TOMORROW]) });
  await singer("S8 Inactive Isha", { is_active: false });
  await PushSubscription.create({ singer_id: regular.id, device_id: "s8-dev-1", endpoint: "https://fcm.googleapis.com/fcm/send/s8-1", p256dh: "B".repeat(87), auth: "A".repeat(22), enabled: true });
  await PushSubscription.create({ singer_id: longAgo.id, device_id: "s8-dev-2", endpoint: "https://fcm.googleapis.com/fcm/send/s8-2", p256dh: "B".repeat(87), auth: "A".repeat(22), enabled: true, muted: ",marking," });

  const nm = await notMarkedFor(TOMORROW);
  const names = (list) => list.map((p) => p.name).filter((n) => n.startsWith("S8 "));
  assert.ok(names(nm.regulars).includes("S8 Regular Rani"));
  assert.ok(names(nm.others).includes("S8 Long Ago Lata"), "sang more than 4 months before: not a regular");
  for (const gone of ["S8 Already Marked", "S8 Partner Pooja", "S8 Away Asha", "S8 Inactive Isha"]) {
    assert.ok(![...names(nm.regulars), ...names(nm.others)].includes(gone), gone);
  }
  assert.ok(nm.away >= 1);
  assert.ok(nm.inactive >= 1);
  const rani = nm.regulars.find((p) => p.name === "S8 Regular Rani");
  assert.equal(rani.phone, true);
  assert.equal(rani.lastSang, addDays(TOMORROW, -14));
  assert.equal(nm.others.find((p) => p.name === "S8 Long Ago Lata").phone, false, "their phone turned the marking reminders off");
});

test("S8a: the console shows the card while marking is open; Remind them sends each one ticked a reminder of their own, once a day", async () => {
  const Notification = require("../models/Notification");
  const AdminAuditLog = require("../models/AdminAuditLog");
  await openTomorrow();
  const one = await singer("S8 Remind Meena");
  await sang(addDays(TOMORROW, -7), "S8 Remind Meena");
  const two = await singer("S8 Remind Nisha");
  const { agent } = await regularAdmin();

  const page = await agent.get(`/admin/date/${TOMORROW}`);
  assert.equal(page.status, 200);
  const card = (page.text.match(/data-testid="console-not-marked"[\s\S]*?<\/section>/) || [])[0] || "";
  assert.ok(card, "the card is there");
  assert.match(card, new RegExp(`<input type="checkbox" name="singer_ids" value="${one.id}" checked>`), "a regular is ticked");
  assert.match(card, new RegExp(`<input type="checkbox" name="singer_ids" value="${two.id}">`), "the others are not");
  assert.match(card, /no reminders on a phone/);

  const csrf = csrfOf(page.text);
  let res = await agent.post(`/admin/date/${TOMORROW}/remind`).type("form").send({ _csrf: csrf, singer_ids: [String(one.id), String(two.id)] });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, `/admin/date/${TOMORROW}`);
  const sent = await Notification.findAll({ where: { type: "marking_nudge" }, raw: true });
  const mine = sent.filter((n) => [one.id, two.id].includes(Number(n.target_singer_id)));
  assert.equal(mine.length, 2, "one each");
  const meena = mine.find((n) => Number(n.target_singer_id) === one.id);
  assert.match(meena.body, /^S8 Remind Meena, marking for /);
  assert.equal(meena.link, `/session-link?session_date=${TOMORROW}`);
  assert.equal(meena.event_key, `marking_nudge:${TOMORROW}:${one.id}:${getLocalDateStr()}`);
  assert.ok(JSON.parse(meena.metadata).texts.hi.title.includes("भजन"), "in Hindi and Gujarati too");
  const notice = await agent.get(`/admin/date/${TOMORROW}`);
  assert.match(notice.text, /Reminder sent to 2 singers\./);
  assert.match(notice.text, /No phone with reminders on for S8 Remind Meena, S8 Remind Nisha/);
  assert.ok(await AdminAuditLog.findOne({ where: { action: "MARKING_NUDGE" } }));

  res = await agent.post(`/admin/date/${TOMORROW}/remind`).type("form").send({ _csrf: csrf, singer_ids: String(one.id) });
  const again = await agent.get(`/admin/date/${TOMORROW}`);
  assert.match(again.text, /Already reminded today: S8 Remind Meena\./);
  assert.equal((await Notification.count({ where: { type: "marking_nudge", target_singer_id: one.id } })), 1);

  // Not while marking is closed (a past date), nor for nobody.
  await agent.post("/admin/date/2020-01-02/remind").type("form").send({ _csrf: csrf, singer_ids: String(one.id) });
  assert.match((await agent.get("/admin/date/2020-01-02")).text, /Marking is not open for this session/);
  assert.doesNotMatch((await agent.get("/admin/date/2020-01-02")).text, /data-testid="console-not-marked"/);
  await agent.post(`/admin/date/${TOMORROW}/remind`).type("form").send({ _csrf: csrf });
  assert.match((await agent.get(`/admin/date/${TOMORROW}`)).text, /Tick the singers to remind first/);

  // The reminder is a marking push: a phone that turned those off does not get it.
  assert.equal(require("../services/pushKinds").kindOf("marking_nudge"), "marking");
});

test("S8c: merging two singers moves the history, songbook, phones and tickets to the one kept", async () => {
  const bcrypt = require("bcrypt");
  const Singer = require("../models/Singer");
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SessionAudio = require("../models/SessionAudio");
  const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
  const SingerBookmark = require("../models/SingerBookmark");
  const PushSubscription = require("../models/PushSubscription");
  const BhajanReport = require("../models/BhajanReport");
  const Notification = require("../models/Notification");
  const AdminAuditLog = require("../models/AdminAuditLog");
  const MasterBhajan = require("../models/MasterBhajan");

  const keep = await singer("S8 Sita Patel", { gender: null, unavailable_dates: JSON.stringify(["2031-01-02"]), is_active: false });
  const dup = await singer("S8 Sitaben", { gender: "Female", preferred_scale: "4", pin: await bcrypt.hash("4821", 10), pin_set_at: new Date(), unavailable_dates: JSON.stringify(["2031-01-09", "2031-01-02"]) });
  await sang("2025-05-01", "S8 Sitaben");
  await sang("2025-05-08", "s8 sitaben ", { partner_name: "Someone" });
  await sang("2025-05-15", "Someone", { partner_name: "S8 Sitaben" });
  await sang("2025-05-22", "S8 Sita Patel", { partner_name: "S8 Sitaben" });
  const audio = await SessionAudio.create({ session_date: "2025-05-01", title: "x", audio_url: "/a.mp3", is_published: true });
  await SessionAudioTimestamp.create({ session_audio_id: audio.id, order_index: 0, singer_name: "S8 Sitaben", bhajan_title: "x", deity: "Krishna", start_seconds: 0 });
  const [b1, b2] = await Promise.all(["S8 Merge One", "S8 Merge Two"].map((title) => MasterBhajan.create({ title, deity: "Krishna", shruti: "5", is_active: true })));
  await SingerBookmark.create({ singer_id: keep.id, master_id: b1.id });
  await SingerBookmark.create({ singer_id: dup.id, master_id: b1.id });
  await SingerBookmark.create({ singer_id: dup.id, master_id: b2.id });
  await PushSubscription.create({ singer_id: dup.id, device_id: "s8-merge-dev", endpoint: "https://fcm.googleapis.com/fcm/send/s8-merge", p256dh: "B".repeat(87), auth: "A".repeat(22), enabled: true });
  await BhajanReport.create({ ticket_code: "REP-S8MERGE", report_type: "general", bhajan_title: "x", categories: "[]", description: "x", reporter_name: "Sitaben", status: "pending", singer_id: dup.id });
  await Notification.create({ event_key: "s8-merge-note", type: "custom", title: "x", body: "x", target_singer_id: dup.id });

  // Deleting a singer is for super admins: merging, which deletes one, too.
  const regular = await regularAdmin();
  const refused = await regular.agent.post("/api/admin/singers/merge").type("form").send({ _csrf: regular.csrf, from_id: dup.id, into_id: keep.id });
  assert.ok(refused.status === 403 || (refused.status === 302 && !/merged=/.test(refused.headers.location || "")), `${refused.status}`);
  assert.ok(await Singer.findByPk(dup.id), "nothing merged");

  const { agent, csrf } = await superAdmin();
  const page = await agent.get("/admin/singers");
  assert.match(page.text, /id="mergeSingerSheet"/);
  const same = await agent.post("/api/admin/singers/merge").type("form").send({ _csrf: csrf, from_id: keep.id, into_id: keep.id });
  assert.match(decodeURIComponent(same.headers.location), /Choose two different singers/);

  const res = await agent.post("/api/admin/singers/merge").type("form").send({ _csrf: csrf, from_id: dup.id, into_id: keep.id });
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.location), /merged=“S8 Sitaben” is now part of “S8 Sita Patel”/);
  assert.equal(await Singer.findByPk(dup.id), null, "the other name left the list");

  const rows = await BhajanSubmission.findAll({ where: { session_date: ["2025-05-01", "2025-05-08", "2025-05-15", "2025-05-22"] }, order: [["session_date", "ASC"]], raw: true });
  assert.deepEqual(
    rows.map((r) => [r.singer_name, r.partner_name]),
    [
      ["S8 Sita Patel", null],
      ["S8 Sita Patel", "Someone"],
      ["Someone", "S8 Sita Patel"],
      ["S8 Sita Patel", null]
    ],
    "sang together: one name"
  );
  assert.equal((await SessionAudioTimestamp.findOne({ where: { session_audio_id: audio.id }, raw: true })).singer_name, "S8 Sita Patel");
  const books = await SingerBookmark.findAll({ where: { singer_id: keep.id }, raw: true });
  assert.deepEqual(books.map((b) => b.master_id).sort(), [b1.id, b2.id].sort(), "the songbook joined, once each");
  assert.equal(await SingerBookmark.count({ where: { singer_id: dup.id } }), 0);
  assert.equal((await PushSubscription.findOne({ where: { device_id: "s8-merge-dev" }, raw: true })).singer_id, keep.id);
  assert.equal((await BhajanReport.findOne({ where: { ticket_code: "REP-S8MERGE" }, raw: true })).singer_id, keep.id);
  assert.equal((await Notification.findOne({ where: { event_key: "s8-merge-note" }, raw: true })).target_singer_id, keep.id);

  const kept = await Singer.scope("withSecrets").findByPk(keep.id);
  assert.equal(kept.gender, "Female", "what the kept singer had not set");
  assert.equal(kept.preferred_scale, "4");
  assert.ok(await bcrypt.compare("4821", kept.pin), "the PIN the other made goes on working");
  assert.deepEqual(JSON.parse(kept.unavailable_dates), ["2031-01-02", "2031-01-09"]);
  assert.equal(kept.is_active, true);
  const audit = await AdminAuditLog.findOne({ where: { action: "SINGER_MERGE" }, raw: true });
  assert.match(audit.target, /S8 Sitaben.*into singer \d+ \(S8 Sita Patel\)/);
  assert.match(audit.details, /^2 bhajans sung, 2 as the partner, 1 recording markers, 1 songbook bhajans, 1 phones$/);
});

test("S8c: a name sung that is not in the list merges into a singer: the history only", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const keep = await singer("S8 Gopal Joshi");
  await sang("2025-07-03", "S8 Gopal J.");
  const { agent, csrf } = await superAdmin();
  const page = await agent.get("/admin/singers");
  assert.match(page.text, /data-action="singer-merge" data-name="S8 Gopal J\."/);
  const res = await agent.post("/api/admin/singers/merge").type("form").send({ _csrf: csrf, from_name: "S8 Gopal J.", into_id: keep.id });
  assert.match(decodeURIComponent(res.headers.location), /“S8 Gopal J\.” is now part of “S8 Gopal Joshi”/);
  assert.equal((await BhajanSubmission.findOne({ where: { session_date: "2025-07-03" }, raw: true })).singer_name, "S8 Gopal Joshi");
  const after = await agent.get(`/admin/singers?merged=x`);
  assert.doesNotMatch(after.text, /data-name="S8 Gopal J\."/, "no longer a name outside the list");
});
