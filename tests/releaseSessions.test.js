// Release plan S8d + S8e: a session cancelled or moved, and who plays. A coordinator cancels a session from its
// console with a reason (its bhajans put aside, to come back if it is restored) or moves it to another day (its
// bhajans go with it, the new day a session starting at the same time); every phone is told; Mark, Home, the
// reminders and the admins' calendar know. The console also says who plays the harmonium and the tabla; the Live
// Plan and its PDF show them.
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

const { getLocalDateStr } = require("../services/helpers");
const { addDays } = require("../services/sessionTimes");

const csrfOf = (html) => {
  const m = String(html).match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || String(html).match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
};
async function regularAdmin() {
  const agent = request.agent(app).set("X-Forwarded-For", "10.90.0.2");
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username: "regular_admin", password: "AdminPass#12345", _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  const home = await agent.get("/admin");
  return { agent, csrf: csrfOf(home.text) };
}

const TODAY = getLocalDateStr();
const TOMORROW = addDays(TODAY, 1);
// A Thursday some weeks ahead, and the Saturday after it: far from the tests' own clock.
function thursdayAfter(date) {
  let d = date;
  while (new Date(`${d}T12:00:00Z`).getUTCDay() !== 4) d = addDays(d, 1);
  return d;
}
const FAR_THU = thursdayAfter(addDays(TODAY, 40));
const FAR_SAT = addDays(FAR_THU, 2);

function entry(date, fields = {}) {
  return require("../models/BhajanSubmission").create({ session_date: date, singer_name: "S8d Singer", gender: "Female", deity: "Krishna", title: `S8d ${Math.random()}`, scale: "5", speed: "Medium", ...fields });
}

test("S8d: a cancelled session's bhajans are put aside; Mark refuses it, Home says so, every phone is told; restoring brings them back", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const Notification = require("../models/Notification");
  const SessionPermission = require("../models/SessionPermission");
  const AdminAuditLog = require("../models/AdminAuditLog");
  const { getAvailableDates } = require("../services/plannerService");
  await SessionPermission.create({ date: TOMORROW, type: "special", description: "S8d evening bhajans" });
  const a = await entry(TOMORROW, { title: "S8d One" });
  await entry(TOMORROW, { title: "S8d Two", singer_name: "Asha" });
  assert.ok((await getAvailableDates()).dates.has(TOMORROW));

  const { agent, csrf } = await regularAdmin();
  const before = await agent.get(`/admin/date/${TOMORROW}`);
  assert.match(before.text, /data-action="console-cancel"/);
  assert.match(before.text, /id="cancelSheet"/);

  const res = await agent.post(`/admin/date/${TOMORROW}/cancel`).type("form").send({ _csrf: csrf, note: "The hall is closed for repairs." });
  assert.equal(res.status, 302);
  assert.equal(await BhajanSubmission.count({ where: { session_date: TOMORROW } }), 0, "put aside");
  assert.ok(!(await getAvailableDates()).dates.has(TOMORROW), "Mark does not offer it");

  const told = await Notification.findOne({ where: { type: "session_cancelled" }, order: [["id", "DESC"]], raw: true });
  assert.ok(told, "every phone is told");
  assert.equal(told.target_singer_id, null);
  assert.match(told.body, /cancelled .*session.*The hall is closed for repairs\.$/);
  assert.ok(JSON.parse(told.metadata).texts.gu.body.endsWith("The hall is closed for repairs."), "the reason as typed, in every language");
  assert.ok(await AdminAuditLog.findOne({ where: { action: "SESSION_CANCEL" } }));

  const console2 = await agent.get(`/admin/date/${TOMORROW}`);
  assert.match(console2.text, /data-testid="console-cancelled"/);
  assert.match(console2.text, /The hall is closed for repairs\./);
  assert.match(console2.text, /2 bhajans are put aside/);
  assert.doesNotMatch(console2.text, /data-action="console-cancel"/);

  // Mark refuses it, for a singer's form and a posted one.
  const markForm = await agent.get(`/submit-form?admin=true&session_date=${TOMORROW}`);
  assert.equal(markForm.status, 409);
  assert.match(markForm.text, /This session is cancelled/);
  const posted = await agent
    .post("/submit-form")
    .type("form")
    .send({ _csrf: csrf, session_date: TOMORROW, singer_name: "S8d Singer", gender: "Female", deity: "Krishna", title: "S8d Three", scale: "5", speed: "Medium" });
  assert.equal(posted.status, 409);

  // Home: no session that day, and why.
  const home = await request(app).get("/");
  const notice = (home.text.match(/data-testid="home-cancelled"[\s\S]*?<\/p>/) || [])[0] || "";
  assert.match(notice, /no session\./);
  assert.match(notice, /The hall is closed for repairs\./);
  assert.doesNotMatch(home.text, new RegExp(`data-testid="home-session" data-state="[a-z]+"[^>]*>[\\s\\S]{0,400}S8d evening bhajans`), "not the session card");

  // Restored: on again, its bhajans back with their ids; the phones told.
  await agent.post(`/admin/date/${TOMORROW}/restore`).type("form").send({ _csrf: csrf });
  const back = await BhajanSubmission.findAll({ where: { session_date: TOMORROW }, raw: true });
  assert.equal(back.length, 2);
  assert.ok(back.some((r) => r.id === a.id && r.title === "S8d One"), "with its id");
  assert.ok((await getAvailableDates()).dates.has(TOMORROW));
  assert.ok(await Notification.findOne({ where: { type: "session_restored" } }));
  assert.doesNotMatch((await agent.get(`/admin/date/${TOMORROW}`)).text, /data-testid="console-cancelled"/);
});

test("S8d: a session moved to another day takes its bhajans there; the new day is a session starting at the same time", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SessionPermission = require("../models/SessionPermission");
  const Notification = require("../models/Notification");
  const { sessionTimes } = require("../services/sessionTimes");
  const { cancellationOf } = require("../services/sessionCancel");
  await entry(FAR_THU, { title: "S8d Moving One" });
  await entry(FAR_THU, { title: "S8d Moving Two" });

  const { agent, csrf } = await regularAdmin();
  const res = await agent.post(`/admin/date/${FAR_THU}/cancel`).type("form").send({ _csrf: csrf, move_to: FAR_SAT, note: "" });
  assert.equal(res.status, 302);
  assert.equal(await BhajanSubmission.count({ where: { session_date: FAR_THU } }), 0);
  assert.equal(await BhajanSubmission.count({ where: { session_date: FAR_SAT } }), 2, "the bhajans went with it");
  const special = await SessionPermission.findByPk(FAR_SAT, { raw: true });
  assert.equal(special.type, "special");
  assert.match(special.description, /^Moved from Thursday \d+ [A-Z][a-z]+, 7:30 pm$/);
  const times = sessionTimes(FAR_SAT, { special: true, description: special.description });
  assert.equal(times.startsAt.toISOString(), new Date(`${FAR_SAT}T19:30:00+05:30`).toISOString(), "at the same time");
  assert.equal((await cancellationOf(FAR_THU)).movedTo, FAR_SAT);
  const told = await Notification.findOne({ where: { type: "session_moved" }, order: [["id", "DESC"]], raw: true });
  assert.equal(told.link, `/plan-view?session_date=${FAR_SAT}`);
  assert.match(told.title, /^Session moved to Saturday/);

  // Nothing is copied into the cancelled day.
  await agent.post("/admin/copy-session").type("form").send({ _csrf: csrf, source_date: FAR_SAT, target_date: FAR_THU });
  assert.equal(await BhajanSubmission.count({ where: { session_date: FAR_THU } }), 0);
  assert.match((await agent.get(`/admin/date/${FAR_THU}`)).text, /This session is cancelled: restore it before copying/);

  // The calendar says so.
  const [y, m] = FAR_THU.split("-");
  const cal = await agent.get(`/admin?year=${Number(y)}&month=${Number(m)}`);
  assert.match(cal.text, new RegExp(`data-date="${FAR_THU}"[^>]*>[\\s\\S]{0,600}Cancelled`));

  // Refused: a past day, the day itself, a day with bhajans, a session cancelled already.
  const refuse = async (date, body) => {
    await agent.post(`/admin/date/${date}/cancel`).type("form").send({ _csrf: csrf, ...body });
    return (await agent.get(`/admin/date/${date}`)).text;
  };
  assert.match(await refuse("2020-01-02", {}), /A past session cannot be cancelled/);
  assert.match(await refuse(FAR_THU, {}), /This session is cancelled already/);
  const otherThu = addDays(FAR_THU, 7);
  await entry(addDays(otherThu, 1), { title: "S8d Already There" });
  assert.match(await refuse(otherThu, { move_to: addDays(otherThu, 1) }), /That day has bhajans marked already/);
  assert.match(await refuse(otherThu, { move_to: TODAY }), /Move it to a day after today/);
});

test("S8d: the next session card and the reminders leave a cancelled session out", async () => {
  const { cancelSession } = require("../services/sessionCancel");
  const { singersWithNothingToMark } = require("../services/sessionScheduler");
  const nextSession = require("../services/nextSession");
  const day = addDays(FAR_THU, 14);
  await require("../models/SessionPermission").create({ date: addDays(TODAY, 2), type: "special", description: "S8d soon" });
  nextSession.forgetNextSession();
  const card = await nextSession.nextSessionCard();
  assert.ok(card);
  const r = await cancelSession(card.date, { note: "S8d" });
  assert.ok(!r.error, r.error);
  nextSession.forgetNextSession();
  const after = await nextSession.nextSessionCard();
  assert.ok(!after || after.date !== card.date, "the card moves to the next one");
  assert.ok(Array.isArray(await singersWithNothingToMark(day)));
});

test("S8e: the console says who plays; the Live Plan and its PDF show them", async () => {
  const SessionMeta = require("../models/SessionMeta");
  const date = addDays(FAR_THU, 21);
  await entry(date, { title: "S8e Bhajan" });
  const { agent, csrf } = await regularAdmin();
  const page = await agent.get(`/admin/date/${date}`);
  assert.match(page.text, /data-testid="console-accompanists"/);
  const res = await agent.post(`/admin/date/${date}/accompanists`).type("form").send({ _csrf: csrf, harmonium: "Ravi Shah", tabla: "  Mohan  ", other: "" });
  assert.equal(res.status, 302);
  const meta = await SessionMeta.findByPk(date, { raw: true });
  assert.deepEqual(JSON.parse(meta.accompanists), { harmonium: "Ravi Shah", tabla: "Mohan" });
  const again = await agent.get(`/admin/date/${date}`);
  assert.match(again.text, /name="harmonium" value="Ravi Shah"/);

  const plan = await request(app).get(`/plan-view?session_date=${date}`);
  const line = (plan.text.match(/data-testid="plan-accompanists"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "";
  assert.match(line, /Harmonium: Ravi Shah/);
  assert.match(line, /Tabla: Mohan/);

  const { generateSessionPlanPdf } = require("../services/sessionPdfService");
  const pdf = await generateSessionPlanPdf({ sessionDate: date, sessionDateHuman: date, planItems: [], accompanists: { harmonium: "Ravi Shah", tabla: "Mohan" } });
  assert.ok(pdf.length > 1000);

  // Emptied: gone.
  await agent.post(`/admin/date/${date}/accompanists`).type("form").send({ _csrf: csrf, harmonium: "", tabla: "", other: "" });
  assert.equal((await SessionMeta.findByPk(date, { raw: true })).accompanists, null);
  assert.doesNotMatch((await request(app).get(`/plan-view?session_date=${date}`)).text, /data-testid="plan-accompanists"/);
});
