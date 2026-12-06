// Release plan S7a + S7c: the pushes singers asked for. Each phone chooses the kinds of push it gets (the bell still
// lists everything); someone who is not a singer gets the announcements only, with no name; a signed-in singer turns
// reminders on in one tap; "marking is open" goes out when marking opens on Thursday at 8 PM; "you sing tonight"
// tells each singer of the day's lineup their place, bhajan and scale at 5 PM.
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
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const pushKinds = require("../services/pushKinds");
const FCM = "https://fcm.googleapis.com/fcm/send/s7-";
const KEYS = { p256dh: "B" + "A".repeat(86), auth: "A".repeat(22) };

const csrfOf = (html) => (String(html).match(/name="csrf-token"\s+content="([^"]+)"/i) || [])[1] || "";

async function visitor(ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/singer/login");
  return { agent, csrf: csrfOf(page.text) };
}

async function makeSinger(name, pin = null) {
  const bcrypt = require("bcrypt");
  const Singer = require("../models/Singer");
  const row = await Singer.create({ name, gender: "Male", pin: pin ? await bcrypt.hash(pin, 10) : null, pin_set_at: pin ? new Date() : null, failed_attempts: 0 });
  return row.id;
}

function phone(singerId, name, muted = null) {
  const PushSubscription = require("../models/PushSubscription");
  return PushSubscription.create({ singer_id: singerId, device_id: `dev_s7_${name}`, endpoint: `${FCM}${name}`, ...KEYS, enabled: true, muted });
}

// The pushes sent while `run` runs: { phone name: payload }.
async function pushesOf(t, run) {
  const notificationService = require("../services/notificationService");
  const sent = {};
  t.mock.method(notificationService.pushSender, "sendNotification", async (sub, payload) => {
    sent[sub.endpoint.slice(FCM.length)] = JSON.parse(payload);
    return { statusCode: 201 };
  });
  const result = await run();
  await notificationService.whenPushesSent();
  return { sent, result };
}

const ist = (ymd, hm) => new Date(`${ymd}T${hm}:00+05:30`);

test("S7a: every notification type the app sends falls in a kind or always goes; kinds are stored and read back", () => {
  assert.deepEqual(pushKinds.KINDS, ["marking", "lineup", "mine", "live", "news"]);
  assert.equal(pushKinds.kindOf("deadline_reminder"), "marking");
  assert.equal(pushKinds.kindOf("marking_open"), "marking");
  assert.equal(pushKinds.kindOf("sing_tonight"), "mine");
  assert.equal(pushKinds.kindOf("entry_removed"), "mine");
  assert.equal(pushKinds.kindOf("live_stream"), "live");
  assert.equal(pushKinds.kindOf("bulletin_published"), "news");
  assert.equal(pushKinds.kindOf("report_update"), null, "a reply to the singer's own report always goes");
  assert.equal(pushKinds.kindOf("test"), null);
  assert.equal(pushKinds.kindOf("toString"), null, "not a kind from the object's prototype");

  assert.equal(pushKinds.storeMuted(["news", "lineup", "bogus", "news"]), ",lineup,news,");
  assert.equal(pushKinds.storeMuted([]), null);
  assert.deepEqual(pushKinds.parseMuted(",news,lineup,x,"), ["lineup", "news"]);
  assert.deepEqual(pushKinds.parseMuted(null), []);
  assert.equal(pushKinds.storeMuted([], { listener: true }), ",marking,mine,", "a listener's phone never gets marking or personal pushes");
  assert.deepEqual(pushKinds.kindsFor({ singer_id: 0 }), ["lineup", "live", "news"]);
  assert.deepEqual(pushKinds.kindsFor({ singer_id: 5 }), pushKinds.KINDS);
});

test("S7a: a push leaves out the phones that turned its kind off; a coordinator's message to one singer always goes", async (t) => {
  const PushSubscription = require("../models/PushSubscription");
  const notificationService = require("../services/notificationService");
  await PushSubscription.destroy({ where: {} });
  t.after(() => PushSubscription.destroy({ where: {} }));
  const singer = await makeSinger("S7 Kinds Singer");
  await phone(singer, "all");
  await phone(singer, "no-lineup", ",lineup,");
  await phone(singer, "no-news", ",news,");

  const lineup = await pushesOf(t, () =>
    notificationService.createAndBroadcast({ type: "schedule_published", title: "Lineup", body: "out", link: "/plan-view", eventKey: `s7-lineup:${Date.now()}` })
  );
  assert.equal(lineup.result.pushSummary.total, 2, "counted without the phone that turned it off");
  assert.deepEqual(Object.keys(lineup.sent).sort(), ["all", "no-news"]);

  t.mock.restoreAll();
  const message = await pushesOf(t, () =>
    notificationService.createPersonalized({ type: "custom", title: "To you", body: "only", link: "/", eventKey: `s7-custom:${Date.now()}`, singerId: singer })
  );
  assert.deepEqual(Object.keys(message.sent).sort(), ["all", "no-lineup", "no-news"]);

  t.mock.restoreAll();
  const answer = await pushesOf(t, () => notificationService.sendPushToAll({ id: 1, type: "bulletin_published", title: "News", body: "x", event_key: "s7-news" }));
  assert.equal(answer.result.total, 2, "the scripts' sends leave them out too");
});

test("S7a: the phone sets its kinds through the API, only for itself; the page has a switch for each kind", async () => {
  const PushSubscription = require("../models/PushSubscription");
  const singer = await makeSinger("S7 Api Singer", "3917");
  const { agent, csrf } = await visitor("10.71.1.1");
  const signIn = await agent.post("/api/singer/login").set("X-CSRF-Token", csrf).send({ singer_id: singer, pin: "3917" });
  assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
  const on = await agent
    .post("/api/notifications/subscribe")
    .set("X-CSRF-Token", csrf)
    .send({ device_id: "dev_s7_api", subscription: { endpoint: `${FCM}api`, keys: KEYS } });
  assert.equal(on.status, 200, JSON.stringify(on.body));

  const bad = await agent.post("/api/notifications/kinds").set("X-CSRF-Token", csrf).send({ device_id: "dev_s7_api", muted: ["lineup", "bogus"] });
  assert.equal(bad.status, 400);
  const set = await agent.post("/api/notifications/kinds").set("X-CSRF-Token", csrf).send({ device_id: "dev_s7_api", muted: ["news", "lineup"] });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.muted, ["lineup", "news"]);
  assert.equal((await PushSubscription.findOne({ where: { device_id: "dev_s7_api" } })).muted, ",lineup,news,");

  const status = await agent.get("/api/notifications/subscription-status?device_id=dev_s7_api");
  assert.equal(status.body.listener, false);
  assert.equal(status.body.session_singer_name, "S7 Api Singer", "for the one-tap button");
  assert.deepEqual(status.body.kinds, pushKinds.KINDS);
  assert.deepEqual(status.body.muted, ["lineup", "news"]);

  // Someone else who knows only the device id cannot change it.
  const other = await visitor("10.71.1.2");
  const refused = await other.agent.post("/api/notifications/kinds").set("X-CSRF-Token", other.csrf).send({ device_id: "dev_s7_api", muted: [] });
  assert.equal(refused.status, 403);

  const page = await agent.get("/notification-settings");
  assert.equal(page.status, 200);
  for (const kind of pushKinds.KINDS) assert.match(page.text, new RegExp(`data-kind-row="${kind}"`), `a switch for ${kind}`);
  assert.match(page.text, /id="notifQuickBtn"/);
  assert.match(page.text, /id="notifListenerBtn"/);
});

test("S7a: someone who is not a singer gets the announcements only, keeps that when the keys change, and becomes a singer's phone on sign-in", async (t) => {
  const PushSubscription = require("../models/PushSubscription");
  const notificationService = require("../services/notificationService");
  const { agent, csrf } = await visitor("10.71.2.1");
  const sub = { endpoint: `${FCM}listener`, keys: KEYS };

  const noKeys = await agent.post("/api/notifications/subscribe").set("X-CSRF-Token", csrf).send({ device_id: "dev_s7_listener", subscription: null, listener: true });
  assert.equal(noKeys.status, 400, "the bell works without a subscription: a listener's needs the browser's push");
  const on = await agent.post("/api/notifications/subscribe").set("X-CSRF-Token", csrf).send({ device_id: "dev_s7_listener", subscription: sub, listener: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.listener, true);
  let row = await PushSubscription.findOne({ where: { device_id: "dev_s7_listener" }, raw: true });
  assert.equal(row.singer_id, 0);
  assert.equal(row.muted, ",marking,lineup,mine,", "starts with the news and the live sessions only");

  const status = await agent.get("/api/notifications/subscription-status?device_id=dev_s7_listener");
  assert.equal(status.body.subscribed, true);
  assert.equal(status.body.listener, true);
  assert.equal(status.body.singer_name, null);
  assert.deepEqual(status.body.kinds, ["lineup", "live", "news"]);

  // The lineup turned on; marking stays off whatever is sent.
  const set = await agent.post("/api/notifications/kinds").set("X-CSRF-Token", csrf).send({ device_id: "dev_s7_listener", muted: [] });
  assert.deepEqual(set.body.muted, ["marking", "mine"]);

  // A deadline push skips it; a bulletin reaches it.
  const deadline = await pushesOf(t, () =>
    notificationService.createAndBroadcast({ type: "deadline_reminder", title: "Closes", body: "tonight", link: "/", eventKey: `s7-deadline:${Date.now()}` })
  );
  assert.ok(!("listener" in deadline.sent));
  t.mock.restoreAll();
  const news = await pushesOf(t, () => notificationService.createAndBroadcast({ type: "bulletin_published", title: "News", body: "x", link: "/bulletins", eventKey: `s7-news:${Date.now()}` }));
  assert.ok("listener" in news.sent);

  // The browser's keys refreshed with nobody signed in (public/js/notifications.js autoSyncIfGranted): still a listener's.
  const again = await visitor("10.71.2.2");
  const refresh = await again.agent
    .post("/api/notifications/subscribe")
    .set("X-CSRF-Token", again.csrf)
    .send({ device_id: "dev_s7_listener", subscription: sub, previous_endpoint: sub.endpoint });
  assert.equal(refresh.status, 200, JSON.stringify(refresh.body));
  assert.equal(refresh.body.listener, true);

  // A singer signs in on that phone: it becomes theirs, with every kind on.
  const singer = await makeSinger("S7 Listener Turned Singer", "5182");
  await agent.post("/api/singer/login").set("X-CSRF-Token", csrf).send({ singer_id: singer, pin: "5182" });
  const theirs = await agent.post("/api/notifications/subscribe").set("X-CSRF-Token", csrf).send({ device_id: "dev_s7_listener", subscription: sub });
  assert.equal(theirs.status, 200, JSON.stringify(theirs.body));
  row = await PushSubscription.findOne({ where: { device_id: "dev_s7_listener" }, raw: true });
  assert.equal(row.singer_id, singer);
  assert.equal(row.muted, null);
});

test("S7a: 'marking is open' goes out once in the 3 hours after 8 PM on Thursday, to the singers with something to mark", async (t) => {
  const PushSubscription = require("../models/PushSubscription");
  const SessionMeta = require("../models/SessionMeta");
  const BhajanSubmission = require("../models/BhajanSubmission");
  const Notification = require("../models/Notification");
  const { checkMarkingOpen } = require("../services/sessionScheduler");
  await PushSubscription.destroy({ where: {} });
  t.after(() => PushSubscription.destroy({ where: {} }));
  // Thursday 2030-01-03 at 8 PM marking opens for Thursday 2030-01-10.
  const marked = await makeSinger("S7 Already Marked");
  const waiting = await makeSinger("S7 Not Yet Marked");
  await BhajanSubmission.create({ session_date: "2030-01-10", singer_name: "S7 Already Marked", gender: "Male", deity: "Shiva", title: "Early", speed: "Medium" });
  await phone(marked, "marked");
  await phone(waiting, "waiting");
  await phone(0, "open-listener", ",marking,mine,");

  assert.equal(await checkMarkingOpen(ist("2030-01-03", "19:59")), null, "not before it opens");
  assert.equal(await checkMarkingOpen(ist("2030-01-03", "23:30")), null, "not hours later");
  const { sent, result } = await pushesOf(t, () => checkMarkingOpen(ist("2030-01-03", "20:05")));
  assert.equal(result.created, true);
  assert.deepEqual(Object.keys(sent), ["waiting"]);
  assert.equal(sent.waiting.title, "📝 Marking is open");
  assert.equal(sent.waiting.body, "Marking for Thursday's session (10 January) is open. It closes at 11:59 PM on Wednesday.");
  assert.equal(sent.waiting.url, "/session-link?session_date=2030-01-10");
  const row = await Notification.findOne({ where: { event_key: "marking_open:2030-01-10" } });
  assert.match(JSON.parse(row.metadata).texts.hi.body, /भजन चुनना शुरू/);
  assert.equal((await checkMarkingOpen(ist("2030-01-03", "20:20"))).created, false, "once");

  // Locked by the coordinators already: nothing to open.
  await SessionMeta.create({ session_date: "2030-01-17", is_locked: true });
  assert.equal(await checkMarkingOpen(ist("2030-01-10", "20:05")), null);
});

test("S7a: 'you sing tonight' at 5 PM: each singer and partner, their place, bhajan and scale, once", async (t) => {
  const PushSubscription = require("../models/PushSubscription");
  const BhajanSubmission = require("../models/BhajanSubmission");
  const { checkSingTonight, singTonightWindow } = require("../services/sessionScheduler");
  const { sessionTimes } = require("../services/sessionTimes");
  await PushSubscription.destroy({ where: {} });
  t.after(() => PushSubscription.destroy({ where: {} }));
  const day = "2030-01-24"; // a Thursday
  const one = await makeSinger("S7 Tonight One");
  const two = await makeSinger("S7 Tonight Two");
  await phone(one, "one");
  await phone(two, "two");
  await phone(0, "tonight-listener", ",marking,mine,");
  // Ganesha first in the lineup; Two sings Devi with One as partner.
  await BhajanSubmission.create({ session_date: day, singer_name: "S7 Tonight Two", partner_name: "s7 tonight one", gender: "Male", deity: "Devi", title: "Amba Bhavani", scale: "", speed: "Medium" });
  await BhajanSubmission.create({ session_date: day, singer_name: "S7 Tonight One", gender: "Male", deity: "Ganesha", title: "Gajavadana", scale: "C#", speed: "Medium", master_id: 7 });

  assert.deepEqual(await checkSingTonight(ist(day, "16:55")), [], "not before 5 PM");
  assert.deepEqual(await checkSingTonight(ist(day, "19:30")), [], "not once the session started");
  const { sent, result } = await pushesOf(t, () => checkSingTonight(ist(day, "17:05")));
  assert.equal(result.filter((r) => r.created).length, 2);
  assert.deepEqual(Object.keys(sent).sort(), ["one", "two"], "not to a listener's phone");
  assert.equal(sent.one.title, "🎵 You sing today: the session starts at 7:30 PM");
  assert.equal(sent.one.body, 'No. 1 of 2, "Gajavadana", scale C#; No. 2 of 2, "Amba Bhavani". Tap to see the lineup.');
  assert.equal(sent.one.url, `/plan-view?session_date=${day}`);
  assert.equal(sent.two.body, 'No. 2 of 2, "Amba Bhavani". Tap to see the lineup.');

  t.mock.restoreAll();
  const later = await pushesOf(t, () => checkSingTonight(ist(day, "17:20")));
  assert.equal(Object.keys(later.sent).length, 0, "once per singer and day");

  // One Songbook bhajan: its page, with the words and the tanpura.
  await BhajanSubmission.destroy({ where: { session_date: day, singer_name: "S7 Tonight Two" } });
  const solo = "2030-01-31";
  await BhajanSubmission.create({ session_date: solo, singer_name: "S7 Tonight One", gender: "Male", deity: "Shiva", title: "Om Namah Shivaya", scale: "D", speed: "Slow", master_id: 9 });
  t.mock.restoreAll();
  const page = await pushesOf(t, () => checkSingTonight(ist(solo, "17:01")));
  assert.equal(page.sent.one.url, "/bhajan/9");
  assert.equal(page.sent.one.body, 'No. 1 of 1, "Om Namah Shivaya", scale D. Tap for the words and the tanpura.');

  // A morning special session: 2 h 30 min before it starts.
  const morning = sessionTimes("2030-02-02", { special: true, description: "Akhanda bhajan, 10 am to 12 pm" });
  const w = singTonightWindow("2030-02-02", morning);
  assert.equal(w.from.toISOString(), ist("2030-02-02", "07:30").toISOString());
  assert.equal(w.until.toISOString(), ist("2030-02-02", "10:00").toISOString());
});
