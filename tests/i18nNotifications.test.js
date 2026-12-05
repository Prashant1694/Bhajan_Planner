// Notifications in each singer's own language (multilingual module L8): the app's notifications keep their English
// words in the row and carry Hindi and Gujarati in their metadata; the bell shows the reader's language (old and
// admin-typed notifications stay English); each phone's push goes out in its singer's language, else the phone's
// own (remembered when it subscribes), else English; a bulletin's notification uses the bulletin's own Hindi and
// Gujarati; a report's update says its status in the singer's words; an older database gets the new column.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateVapidKeys } = require("./helpers/vapidKeys");

// Push is configured for this file: keys made for the run, before the app loads.
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
  const keys = generateVapidKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:test@example.com";
}
process.env.BP_TEST_SHELL = "1";
const { setupTestDb } = require("./setup");
const i18n = require("../services/i18n");
const notificationTexts = require("../services/notificationTexts");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function csrfOf(html) {
  const meta = String(html).match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = String(html).match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

async function admin(ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username: "regular_admin", password: "AdminPass#12345", _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: csrfOf(dash.text) };
}

async function makeSinger(name, { pin, lang } = {}) {
  const bcrypt = require("bcrypt");
  const Singer = require("../models/Singer");
  const { invalidateSingerCache } = require("../services/catalogCache");
  const row = await Singer.create({
    name,
    gender: "Female",
    pin: pin ? await bcrypt.hash(pin, 10) : null,
    pin_set_at: pin ? new Date() : null,
    preferred_language: lang || null
  });
  invalidateSingerCache();
  return row.id;
}

const metaOf = (row) => JSON.parse(row.metadata || "{}");
const DAY = "2026-12-10"; // a Thursday

test("L8: the app's notifications keep their English words and carry their Hindi and Gujarati", async () => {
  const en = i18n.translator("en");
  assert.equal(notificationTexts.weekdayDayMonthOf(en, DAY), "Thursday, 10 December", "the English day as it always was");
  assert.equal(notificationTexts.fullDateOf(en, DAY), "Dec 10, 2026");
  assert.equal(notificationTexts.weekdayOf(i18n.translator("hi"), DAY), "गुरुवार");
  assert.equal(notificationTexts.weekdayDayMonthOf(en, "not a day"), "not a day", "a day that cannot be read is said as given");

  const { triggerSchedulePublished } = require("../services/sessionScheduler");
  const result = await triggerSchedulePublished(DAY);
  const row = result.notification;
  assert.equal(row.title, "📖 Bhajan Schedule Published");
  assert.equal(row.body, "The bhajan schedule for Thursday, 10 December is now available. Tap to view the sequence.");
  const texts = metaOf(row).texts;
  assert.equal(texts.hi.title, i18n.t("hi", "srv.push.lineup.title"));
  assert.match(texts.hi.body, /गुरुवार, 10 दिसंबर/);
  assert.match(texts.gu.body, /ગુરુવાર, 10 ડિસેમ્બર/);
  assert.equal(texts.en, undefined, "the English is in the row, not again in the metadata");
});

test("L8: the bell shows the reader's language; an admin-typed notification stays as typed", async () => {
  const notificationService = require("../services/notificationService");
  const PushSubscription = require("../models/PushSubscription");
  await PushSubscription.destroy({ where: {} }); // nobody to push to
  const keyed = await notificationService.createAndBroadcast({
    type: "schedule_published",
    link: "/database",
    eventKey: `l8-bell:${Date.now()}`,
    metadata: { session_date: DAY },
    texts: notificationTexts.inEveryLanguage((tr) => ({ title: tr.t("srv.push.lineup.title"), body: `L8 bell ${tr.lang}` }))
  });
  await notificationService.createAndBroadcast({ type: "custom", title: "L8 typed by an admin", body: "As typed", link: "/", eventKey: `l8-typed:${Date.now()}` });

  const bell = async (lang) =>
    (await request(app).get("/api/notifications?device_id=l8-bell-device").set("Cookie", `bp_lang=${lang}`).set("Accept", "application/json")).body.notifications;
  const hi = await bell("hi");
  const one = hi.find((n) => n.id === keyed.notification.id);
  assert.equal(one.title, i18n.t("hi", "srv.push.lineup.title"));
  assert.equal(one.body, "L8 bell hi");
  assert.equal(one.metadata.session_date, DAY);
  assert.equal(one.metadata.texts, undefined, "the other languages' words are not sent");
  assert.ok(hi.some((n) => n.title === "L8 typed by an admin" && n.body === "As typed"));
  const gu = (await bell("gu")).find((n) => n.id === keyed.notification.id);
  assert.equal(gu.body, "L8 bell gu");
  const en = (await bell("en")).find((n) => n.id === keyed.notification.id);
  assert.equal(en.title, "📖 Bhajan Schedule Published");
  assert.equal(en.body, "L8 bell en");
});

test("L8: each phone's push is in its singer's language, else the phone's own, else English", { timeout: 30000 }, async (t) => {
  const notificationService = require("../services/notificationService");
  const PushSubscription = require("../models/PushSubscription");
  t.after(() => PushSubscription.destroy({ where: {} }));
  await PushSubscription.destroy({ where: {} });
  const chose = await makeSinger("L8 Chose Hindi", { lang: "hi" });
  const none = await makeSinger("L8 Chose Nothing");
  const FCM = "https://fcm.googleapis.com/fcm/send/l8-";
  const device = (singer, name, locale) =>
    PushSubscription.create({ singer_id: singer, device_id: `dev_l8_${name}`, endpoint: `${FCM}${name}`, p256dh: "B".padEnd(87, "x"), auth: "authsecret-l8", enabled: true, locale });
  await device(chose, "chose-phone-gu", "gu"); // the singer's choice wins over the phone's
  await device(none, "phone-gu", "gu");
  await device(none, "phone-unknown", null);

  const sent = {};
  t.mock.method(notificationService.pushSender, "sendNotification", async (sub, payload) => {
    sent[sub.endpoint.slice(FCM.length)] = JSON.parse(payload);
    return { statusCode: 201 };
  });
  const result = await notificationService.createAndBroadcast({
    type: "schedule_published",
    link: "/database",
    eventKey: `l8-push:${Date.now()}`,
    texts: notificationTexts.inEveryLanguage((tr) => ({ title: tr.t("srv.push.lineup.title"), body: `L8 push ${tr.lang}` }))
  });
  assert.equal(result.pushSummary.total, 3);
  await notificationService.whenPushesSent();
  assert.equal(sent["chose-phone-gu"].body, "L8 push hi");
  assert.equal(sent["phone-gu"].body, "L8 push gu");
  assert.equal(sent["phone-unknown"].body, "L8 push en");
  assert.equal(sent["phone-unknown"].title, "📖 Bhajan Schedule Published");
  const row = await require("../models/Notification").findByPk(result.notification.id);
  assert.equal(metaOf(row).delivery.sent, 3, "the counts of every language added up");
  assert.ok(metaOf(row).texts.hi, "the delivery note keeps the words");
});

test("L8: subscribing remembers the phone's language", async () => {
  const PushSubscription = require("../models/PushSubscription");
  const singer = await makeSinger("L8 Subscriber", { pin: "4826" });
  const agent = request.agent(app).set("X-Forwarded-For", "10.83.1.1").set("Cookie", "bp_lang=gu");
  const page = await agent.get("/singer/login");
  const csrf = csrfOf(page.text);
  const signIn = await agent.post("/api/singer/login").set("X-CSRF-Token", csrf).set("Accept", "application/json").send({ singer_id: singer, pin: "4826" });
  assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
  const res = await agent
    .post("/api/notifications/subscribe")
    .set("X-CSRF-Token", csrf)
    .set("Accept", "application/json")
    .send({ device_id: "dev_l8_subscriber", subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/l8-subscriber", keys: { p256dh: "B" + "A".repeat(86), auth: "A".repeat(22) } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = await PushSubscription.findOne({ where: { device_id: "dev_l8_subscriber" }, raw: true });
  assert.equal(row.locale, "gu");
  await PushSubscription.destroy({ where: { device_id: "dev_l8_subscriber" } });
});

test("L8: a bulletin's notification uses its own Hindi and Gujarati; a report's update says its status in the singer's words", async () => {
  const PushSubscription = require("../models/PushSubscription");
  await PushSubscription.destroy({ where: {} });
  const { agent, csrf } = await admin("10.83.1.2");
  const Notification = require("../models/Notification");
  const Bulletin = require("../models/Bulletin");
  await agent.post("/admin/bulletins").type("form").send({
    title: "L8 Notice",
    content: "Words in English.",
    title_hi: "L8 सूचना",
    content_hi: "हिन्दी में शब्द।",
    title_gu: "",
    content_gu: "",
    category: "announcement",
    status: "published",
    send_notification: "on",
    _csrf: csrf
  });
  const bulletin = await Bulletin.findOne({ where: { title: "L8 Notice" } });
  const notice = await Notification.findOne({ where: { event_key: `bulletin_published:${bulletin.id}` } });
  assert.equal(notice.title, "📢 L8 Notice");
  assert.equal(notice.body, "Words in English.");
  const texts = metaOf(notice).texts;
  assert.deepEqual(texts.hi, { title: "📢 L8 सूचना", body: "हिन्दी में शब्द।" });
  assert.deepEqual(texts.gu, { title: "📢 L8 Notice", body: "Words in English." }, "Gujarati: the English, as on the page");

  const BhajanReport = require("../models/BhajanReport");
  const singer = await makeSinger("L8 Reporter", { lang: "hi" });
  const report = await BhajanReport.create({
    ticket_code: `L8-${Date.now()}`,
    singer_id: singer,
    bhajan_title: "Sai Ram Sai Shyam",
    categories: "[]",
    description: "A word is wrong",
    report_type: "general",
    status: "pending"
  });
  const update = await agent.post(`/admin/reports/${report.id}/update`).set("X-CSRF-Token", csrf).set("Accept", "application/json").send({ status: "under_review" });
  assert.ok(update.status < 400, String(update.status));
  const told = await Notification.findOne({ where: { target_singer_id: singer, type: "report_update" } });
  assert.equal(told.title, `💬 Coordinator Update: ${report.ticket_code}`);
  assert.equal(told.body, `Your report (${report.ticket_code}) for "Sai Ram Sai Shyam" is now under review.`);
  assert.match(metaOf(told).texts.hi.body, new RegExp(i18n.t("hi", "common.reportStatus.under_review")));
});

test("L8: an older database gets the phone's language column at start-up", async () => {
  const sequelize = require("../config/database");
  await sequelize.query("ALTER TABLE push_subscriptions DROP COLUMN locale");
  const { initializeDatabase } = require("../services/databaseInitializer");
  await initializeDatabase();
  const [cols] = await sequelize.query("PRAGMA table_info(push_subscriptions)");
  assert.ok(cols.some((c) => c.name === "locale"));
});
