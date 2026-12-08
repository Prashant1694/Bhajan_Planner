// Release plan S2: the singers' fixes before release (marking, closed sessions, reminders, the calendar file, the
// bell). Each test names the item it covers.
const fs = require("fs");
const path = require("path");
const test = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const bcrypt = require("bcrypt");
const { setupTestDb } = require("./setup");

test.before(async () => {
  await setupTestDb();
  // A singer whose record has no voice yet (S2.1), signed in with a PIN of their own.
  const Singer = require("../models/Singer");
  if (!(await Singer.findByPk(3))) {
    await Singer.create({ id: 3, name: "Voice Less", gender: null, pin: await bcrypt.hash("4321", 10), pin_set_at: new Date(), failed_attempts: 0 });
  }
});

const { app } = require("../app");
const sequelize = require("../config/database");
const BhajanSubmission = require("../models/BhajanSubmission");
const MasterBhajan = require("../models/MasterBhajan");
const Notification = require("../models/Notification");
const Singer = require("../models/Singer");
const SessionPermission = require("../models/SessionPermission");
const { asciiDigits, cleanScale, getThursdaySubmissionStatus } = require("../services/helpers");
const { carriedQuery, buildSessionOptions } = require("../services/plannerService");
const { addDays } = require("../services/sessionTimes");

const csrfOf = (html) => (html.match(/name="csrf-token" content="([^"]+)"/) || [])[1];

function openThursday() {
  const thu = getThursdaySubmissionStatus();
  return thu.openThursday || thu.nextThursdayDate;
}

async function singerIn(singerId, pin) {
  const agent = request.agent(app);
  const login = await agent.get("/singer/login");
  const res = await agent.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: singerId, pin });
  assert.equal(res.status, 200, "signed in");
  return agent;
}

const whoBlock = (html) => (html.match(/<div class="sd-mark__who[^"]*"( hidden)?>/) || [])[0] || "";

test("S2.9: Indian digits become plain ones; a pitch is letters and numbers of 30 characters at most", () => {
  assert.equal(asciiDigits("५.५"), "5.5");
  assert.equal(asciiDigits("૧ ૫"), "1 5");
  assert.equal(asciiDigits("C# 2"), "C# 2");
  assert.equal(cleanScale("  C#  "), "C#");
  assert.equal(cleanScale(""), "");
  assert.equal(cleanScale(undefined), "");
  assert.equal(cleanScale("5P (Pa)"), "5P (Pa)");
  assert.equal(cleanScale("<b>"), null);
  assert.equal(cleanScale("1".repeat(31)), null);
});

test("S2.7: the bhajan chosen rides along to the session picked", () => {
  const carry = carriedQuery({ prefill_title: " Gajavadana ", master_id: "12", other: "x", prefill_deity: "" });
  assert.equal(carry, "&prefill_title=Gajavadana&master_id=12");
  const dates = new Map([["2030-01-03", { kind: "thursday", label: "Upcoming Thursday", desc: "" }]]);
  const [option] = buildSessionOptions(dates, false, null, carry);
  assert.equal(option.href, "/submit-form?session_date=2030-01-03&prefill_title=Gajavadana&master_id=12");
});

test("S2.1: a singer whose record has no voice is asked for it; one with a voice is not", async () => {
  const withoutVoice = await singerIn(3, "4321");
  const page = await withoutVoice.get(`/submit-form?session_date=${openThursday()}`);
  assert.equal(page.status, 200);
  assert.ok(whoBlock(page.text), "the singer block is on the page");
  assert.ok(!whoBlock(page.text).includes("hidden"), "shown to the singer with no voice");

  const withVoice = await singerIn(1, "1234");
  const own = await withVoice.get(`/submit-form?session_date=${openThursday()}`);
  assert.ok(whoBlock(own.text).includes("hidden"), "hidden from a singer whose voice is known");
});

test("S2.12: with no picks above the tiles, the deity step has one heading", async () => {
  const agent = await singerIn(3, "4321");
  const page = await agent.get(`/submit-form?session_date=${openThursday()}`);
  assert.match(page.text, /<legend class="sd-visually-hidden">/);
  assert.doesNotMatch(page.text, /<legend class="sd-heading">/);
});

test("S2.1 + S2.9: the singer with no voice marks with a pitch in Devanagari digits; it is saved in plain digits", async () => {
  const agent = await singerIn(3, "4321");
  const sessionDate = openThursday();
  const form = await agent.get(`/submit-form?session_date=${sessionDate}`);
  const csrf = (form.text.match(/<input type="hidden" name="_csrf" value="([^"]+)"/) || [])[1];
  const mb = await MasterBhajan.findOne({ where: { deity: "Guru", is_active: true } });
  assert.ok(mb, "a Guru bhajan in the catalogue");
  const res = await agent.post("/submit-form").type("form").send({
    _csrf: csrf,
    session_date: sessionDate,
    singer_name: "Voice Less",
    gender: "Female",
    deity: "Guru",
    title: mb.title,
    master_bhajan_id: mb.id,
    speed: "Medium",
    scale: "५.५"
  });
  assert.equal(res.status, 302);
  assert.match(res.headers.location, /success=true/);
  const saved = await BhajanSubmission.findOne({ where: { session_date: sessionDate, singer_name: "Voice Less" }, raw: true });
  assert.ok(saved, "the bhajan is marked");
  assert.equal(saved.scale, "5.5");
});

test("S2.2: a closed session's Mark link says it closed and links its plan, not the Archives", async () => {
  const agent = await singerIn(1, "1234");
  const past = addDays(openThursday(), -7);
  const res = await agent.get(`/submit-form?session_date=${past}`);
  assert.equal(res.status, 200, "no redirect");
  assert.ok(res.text.includes(`/plan-view?session_date=${past}`), "its plan is linked");
});

test("S2.3: a push's session link goes to the plan once marking closed, to Mark while open", async () => {
  const past = addDays(openThursday(), -7);
  let res = await request(app).get(`/session-link?session_date=${past}`);
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, `/plan-view?session_date=${past}`);

  res = await request(app).get(`/session-link?session_date=${addDays(openThursday(), 8)}`);
  assert.equal(res.headers.location, "/database", "a Friday with no session");

  res = await request(app).get(`/session-link?session_date=${openThursday()}`);
  assert.match(res.headers.location, /^\/submit-form\?session_date=/);
});

test("S2.4: the 'marking closes' push skips singers who marked, partners and those away", async () => {
  const { singersWithNothingToMark } = require("../services/sessionScheduler");
  const date = addDays(openThursday(), 14);
  await BhajanSubmission.create({ session_date: date, singer_name: "  test SINGER ", gender: "Male", deity: "Shiva", title: "Reminder check", speed: "Medium" });
  await Singer.update({ unavailable_dates: JSON.stringify([date]) }, { where: { id: 2 } });
  const ids = await singersWithNothingToMark(date);
  assert.ok(ids.includes(1), "marked (name in other case and spaces)");
  assert.ok(ids.includes(2), "away that day");
  assert.ok(!ids.includes(3), "nothing marked: gets the push");

  const src = fs.readFileSync(path.join(__dirname, "..", "services", "sessionScheduler.js"), "utf8");
  assert.match(src, /\{ singer_id: null \}/, "a phone linked to no singer still gets it");
});

test("S2.10: the calendar file has the session's own times", async () => {
  const thursday = openThursday();
  let res = await request(app).get(`/plan-view/session.ics?session_date=${thursday}`);
  assert.equal(res.status, 200);
  const compact = thursday.replace(/-/g, "");
  assert.ok(res.text.includes(`DTSTART;TZID=Asia/Kolkata:${compact}T193000`));
  assert.ok(res.text.includes(`DTEND;TZID=Asia/Kolkata:${compact}T203000`));

  const saturday = addDays(thursday, 2);
  await SessionPermission.create({ date: saturday, type: "special", description: "Akhanda bhajan, 6 PM to 8 PM" });
  res = await request(app).get(`/plan-view/session.ics?session_date=${saturday}`);
  const sat = saturday.replace(/-/g, "");
  assert.ok(res.text.includes(`DTSTART;TZID=Asia/Kolkata:${sat}T180000`), "starts at 6 PM");
  assert.ok(res.text.includes(`DTEND;TZID=Asia/Kolkata:${sat}T200000`), "ends at 8 PM");
  assert.match(res.text, /SUMMARY:Special Session: Akhanda bhajan\\, 6 PM to 8 PM/);
  assert.match(res.text, /DESCRIPTION:Special Session: Akhanda bhajan\\, 6 PM to 8 PM starts in 1 hour/, "the reminder names it too");
});

test("S2.11: a push names its notification; opening it marks it read", () => {
  const { buildPushPayload } = require("../services/notificationService");
  const payload = JSON.parse(buildPushPayload({ id: 42, type: "general", title: "T", body: "B", link: "/", event_key: "k" }));
  assert.equal(payload.nid, 42);

  const sw = fs.readFileSync(path.join(__dirname, "..", "public", "sw.js"), "utf8");
  assert.match(sw, /searchParams\.set\("bp_read"/);
  assert.match(sw, /BP_NOTIF_OPENED/);
  const page = fs.readFileSync(path.join(__dirname, "..", "public", "js", "notifications.js"), "utf8");
  assert.match(page, /BP_NOTIF_OPENED/);
  assert.match(page, /get\("bp_read"\)/);
  assert.match(page, /bp_device_since/);
});

test("S2.11: a new device does not count notifications from before it as unread", async () => {
  const old = await Notification.create({ event_key: "s211-old", type: "general", title: "Old", body: "Old news" });
  await Notification.create({ event_key: "s211-new", type: "general", title: "New", body: "New news" });
  const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
  await sequelize.query("UPDATE notifications SET created_at = ? WHERE id = ?", {
    replacements: [tenDaysAgo.toISOString().replace("T", " ").replace("Z", " +00:00"), old.id]
  });

  const device = "dev_s211_device";
  const since = new Date(Date.now() - 7 * 86400000).toISOString();
  const all = (await request(app).get(`/api/notifications/unread-count?device_id=${device}`)).body.count;
  const fresh = (await request(app).get(`/api/notifications/unread-count?device_id=${device}&since=${encodeURIComponent(since)}`)).body.count;
  assert.equal(all - fresh, 1, "the 10-day-old one is not counted");

  const future = new Date(Date.now() + 86400000).toISOString();
  const ignored = (await request(app).get(`/api/notifications/unread-count?device_id=${device}&since=${encodeURIComponent(future)}`)).body.count;
  assert.equal(ignored, all, "a start in the future is ignored");

  const list = (await request(app).get(`/api/notifications?device_id=${device}&since=${encodeURIComponent(since)}`)).body.notifications;
  assert.equal(list.find((n) => n.id === old.id).isRead, true, "shown as read");
  assert.equal(list.find((n) => n.title === "New").isRead, false);
});

test("S2.9: My Hub saves a pitch Mark accepts and refuses one it would not", async () => {
  const agent = await singerIn(1, "1234");
  const home = await agent.get("/");
  const csrf = csrfOf(home.text);
  let res = await agent.post("/api/singer/profile/scale").set("X-CSRF-Token", csrf).send({ preferred_scale: "<b>" });
  assert.equal(res.status, 400);
  res = await agent.post("/api/singer/profile/scale").set("X-CSRF-Token", csrf).send({ preferred_scale: "૫.૫" });
  assert.equal(res.status, 200);
  assert.equal(res.body.preferred_scale, "5.5");
});
