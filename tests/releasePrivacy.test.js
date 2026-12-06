// Release plan S9: "Your data". The privacy notice says what the app keeps (on the server and on the phone), why,
// who sees it, how long and how to have it removed, in the three languages, and is linked from sign-in, About,
// My Hub and the Reminders page. Deleting a singer removes what the notice lists: their saved bhajans, phones (and
// what those phones read), visits, "who is online" rows, reports and their own notifications; an admin's visits
// under the same name stay. Their bhajans stay in the lineups under their name unless "A former singer" is asked
// for, which also renames the recordings' markers. Only super admins delete.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const i18n = require("../services/i18n");
const core = require("../public/js/ui/i18n");
const shown = (lang, key, params) => core.escapeHtml(i18n.t(lang, key, params));
const plain = (lang, key) => core.escapeHtml(String(i18n.t(lang, key)).replace(/\*\*([^*]+)\*\*/g, "$1"));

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
const superAdmin = () => signedInAdmin(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.89.0.1");
const regularAdmin = () => signedInAdmin("regular_admin", "AdminPass#12345", "10.89.0.2");

test("S9: the privacy notice in the three languages, with what is kept on the phone and how to have it removed", async () => {
  for (const lang of ["en", "hi", "gu"]) {
    const res = await request(app).get("/privacy").set("Cookie", `bp_lang=${lang}`);
    assert.equal(res.status, 200, lang);
    for (const key of ["privacy.title", "privacy.keep.title", "privacy.phone.text", "privacy.why.text", "privacy.who.text", "privacy.long.text", "privacy.remove.text"]) {
      assert.ok(res.text.includes(shown(lang, key)), `${lang}: ${key}`);
    }
    // The bold lead-ins are rendered as bold, not as stars.
    assert.ok(res.text.includes("<strong>"), `${lang}: bold`);
    assert.doesNotMatch(res.text, /\*\*/);
    assert.ok(res.text.includes(plain(lang, "privacy.keep.visits").slice(-40)), `${lang}: the visits line, with the live listeners`);
    assert.match(res.text, /data-testid="privacy-phone"/);
    assert.match(res.text, /data-testid="privacy-remove"[\s\S]*mailto:ssso\.gandhinagar@gmail\.com/);
    if (lang !== "en") assert.ok(!res.text.includes(`>${shown("en", "privacy.phone.title")}<`), `${lang}: not in English`);
  }
});

test("S9: the notice's backup words match what the backups keep", () => {
  const backups = require("../services/backupService");
  const retention = require("../services/retentionService");
  const words = i18n.t("en", "privacy.long.text");
  // Daily copies: 14 days ("two weeks"). Safety, upgrade and download copies go only when newer ones replace them.
  assert.equal(backups.DAILY_COPIES_KEPT, 14);
  assert.match(words, /daily backup copies are replaced within two weeks/);
  assert.match(words, /until newer ones take their place, however long that takes/);
  assert.equal(retention.ACTIVITY_DAYS, 30);
  assert.match(words, /Visits are deleted after 30 days/);
});

test("S9: the notice is linked from sign-in, About, My Hub and the Reminders page, and kept for offline use", async () => {
  for (const [url, id] of [
    ["/singer/login", "signin-privacy"],
    ["/about", "about-privacy"],
    ["/notification-settings", "reminders-privacy"]
  ]) {
    const res = await request(app).get(url);
    assert.equal(res.status, 200, url);
    assert.match(res.text, new RegExp(`href="/privacy" data-testid="${id}"`), url);
  }
  const fs = require("fs");
  const path = require("path");
  const hub = fs.readFileSync(path.join(__dirname, "..", "views", "singer-hub.ejs"), "utf8");
  assert.match(hub, /href="\/privacy" data-testid="hub-privacy"/);
  const sw = fs.readFileSync(path.join(__dirname, "..", "public", "sw.js"), "utf8");
  assert.match(sw, /OFFLINE_PATHS = \[[^\]]*\/\^\\\/privacy\$\//, "the service worker keeps it for offline use");
});

async function singerWithData(name, [sangOn, partneredOn]) {
  const Singer = require("../models/Singer");
  const MasterBhajan = require("../models/MasterBhajan");
  const singer = await Singer.create({ name, gender: "Female", failed_attempts: 0 });
  require("../services/catalogCache").invalidateSingerCache();
  const bhajan = await MasterBhajan.create({ title: `${name} Songbook Bhajan`, deity: "Krishna", shruti: "5", is_active: true });
  await require("../models/SingerBookmark").create({ singer_id: singer.id, master_id: bhajan.id });
  const device = `dev-${singer.id}-${Date.now()}`;
  await require("../models/PushSubscription").create({ singer_id: singer.id, device_id: device, endpoint: `https://push.example/${device}`, p256dh: "k", auth: "a", enabled: true });
  const Notification = require("../models/Notification");
  const own = await Notification.create({ event_key: `s9-own-${singer.id}`, type: "marking_nudge", title: "For them", body: "Only theirs", target_singer_id: singer.id });
  const everyone = await Notification.create({ event_key: `s9-all-${singer.id}`, type: "bulletin", title: "For all", body: "Everyone's" });
  await require("../models/NotificationRead").create({ notification_id: everyone.id, device_id: device });
  // Their own notification, read on another phone (an admin looking at their bell, say).
  await require("../models/NotificationRead").create({ notification_id: own.id, device_id: `other-${device}` });
  const ActivityLog = require("../models/ActivityLog");
  await ActivityLog.create({ session_id: `s9-${singer.id}`, user_type: "singer", username: name, action: "VIEW", section: "Home", page_url: "/" });
  await ActivityLog.create({ session_id: `s9-${singer.id}`, user_type: "singer", username: name.toUpperCase(), action: "VIEW", section: "Songbook", page_url: "/master-bank" });
  await ActivityLog.create({ session_id: `s9-admin-${singer.id}`, user_type: "admin", username: name, action: "VIEW", section: "Admin", page_url: "/admin" });
  await require("../models/UserPresence").create({ session_id: `s9-${singer.id}`, user_type: "singer", username: name, current_page: "/" });
  await require("../models/BhajanReport").create({ ticket_code: `S9-${singer.id}`, singer_id: singer.id, bhajan_title: bhajan.title, description: "A word is wrong", reporter_name: name });
  const BhajanSubmission = require("../models/BhajanSubmission");
  const base = { gender: "Female", deity: "Krishna", scale: "5", speed: "Medium" };
  await BhajanSubmission.create({ ...base, session_date: sangOn, singer_name: name, title: `${name} sang` });
  await BhajanSubmission.create({ ...base, session_date: partneredOn, singer_name: "S9 Someone Else", partner_name: name, title: `${name} partnered` });
  const audio = await require("../models/SessionAudio").create({ session_date: sangOn, audio_url: "https://example.org/s9.mp3" });
  await require("../models/SessionAudioTimestamp").create({ session_audio_id: audio.id, bhajan_title: `${name} sang`, singer_name: name, start_seconds: 0 });
  return { singer, device, own, everyone };
}

async function counts(name, singerId, device) {
  const { Op } = require("sequelize");
  return {
    singer: await require("../models/Singer").count({ where: { id: singerId } }),
    bookmarks: await require("../models/SingerBookmark").count({ where: { singer_id: singerId } }),
    phones: await require("../models/PushSubscription").count({ where: { singer_id: singerId } }),
    reads: await require("../models/NotificationRead").count({ where: { device_id: device } }),
    visits: await require("../models/ActivityLog").count({ where: { user_type: "singer", username: { [Op.in]: [name, name.toUpperCase()] } } }),
    adminVisits: await require("../models/ActivityLog").count({ where: { user_type: "admin", username: name } }),
    presence: await require("../models/UserPresence").count({ where: { username: name } }),
    reports: await require("../models/BhajanReport").count({ where: { singer_id: singerId } }),
    own: await require("../models/Notification").count({ where: { target_singer_id: singerId } }),
    sang: await require("../models/BhajanSubmission").count({ where: { singer_name: name } }),
    partnered: await require("../models/BhajanSubmission").count({ where: { partner_name: name } }),
    markers: await require("../models/SessionAudioTimestamp").count({ where: { singer_name: name } })
  };
}

test("S9: deleting a singer removes what the app keeps about them; with “A former singer” their name leaves the lineups and the recordings", async () => {
  const name = "S9 Leaving Singer";
  const { singer, device, own, everyone } = await singerWithData(name, ["2025-03-06", "2025-03-13"]);
  const before = await counts(name, singer.id, device);
  assert.deepEqual(before, { singer: 1, bookmarks: 1, phones: 1, reads: 1, visits: 2, adminVisits: 1, presence: 1, reports: 1, own: 1, sang: 1, partnered: 1, markers: 1 });

  const { agent, csrf } = await superAdmin();
  const page = await agent.get("/admin/singers");
  assert.match(page.text, /id="deleteSingerSheet"/);
  assert.match(page.text, new RegExp(`data-action="singer-delete" data-id="${singer.id}"`));

  const res = await agent.post(`/api/admin/delete-singer/${singer.id}`).type("form").send({ _csrf: csrf, anonymise: "1" });
  assert.equal(res.status, 302);
  assert.match(res.headers.location, /^\/admin\/singers\?deleted=/);

  const after = await counts(name, singer.id, device);
  assert.deepEqual(after, { singer: 0, bookmarks: 0, phones: 0, reads: 0, visits: 0, adminVisits: 1, presence: 0, reports: 0, own: 0, sang: 0, partnered: 0, markers: 0 });
  assert.ok(await require("../models/Notification").findByPk(everyone.id), "a notification for everyone stays");
  assert.equal(await require("../models/NotificationRead").count({ where: { notification_id: own.id } }), 0, "and no phone's read of their own one");

  const BhajanSubmission = require("../models/BhajanSubmission");
  assert.equal(await BhajanSubmission.count({ where: { singer_name: "A former singer", title: `${name} sang` } }), 1);
  assert.equal(await BhajanSubmission.count({ where: { partner_name: "A former singer", title: `${name} partnered` } }), 1);
  assert.equal(await require("../models/SessionAudioTimestamp").count({ where: { singer_name: "A former singer", bhajan_title: `${name} sang` } }), 1);

  const audit = await require("../models/AdminAuditLog").findOne({ where: { action: "SINGER_DELETE" }, order: [["id", "DESC"]], raw: true });
  assert.match(audit.target, /S9 Leaving Singer/);
  assert.match(audit.details, /1 phones; 2 visits; 1 reports; 1 notifications; 2 lineup entries and 1 recording markers now "A former singer"/);

  const shownAfter = await agent.get(res.headers.location);
  assert.match(shownAfter.text, /data-testid="singers-deleted"[^>]*>[\s\S]*A former singer/);
});

test("S9: without “A former singer” the lineups keep the name; a regular admin cannot delete", async () => {
  const name = "S9 Staying Name";
  const { singer, device } = await singerWithData(name, ["2025-04-03", "2025-04-10"]);

  const regular = await regularAdmin();
  const refused = await regular.agent.post(`/api/admin/delete-singer/${singer.id}`).type("form").send({ _csrf: regular.csrf });
  assert.notEqual(refused.status, 302, "a regular admin is refused");
  assert.equal((await counts(name, singer.id, device)).singer, 1);

  const { agent, csrf } = await superAdmin();
  const res = await agent.post(`/api/admin/delete-singer/${singer.id}`).type("form").send({ _csrf: csrf });
  assert.equal(res.status, 302);
  const after = await counts(name, singer.id, device);
  assert.equal(after.singer, 0);
  assert.equal(after.phones, 0);
  assert.equal(after.visits, 0);
  assert.equal(after.sang, 1, "their bhajan stays under their name");
  assert.equal(after.partnered, 1);
  assert.equal(after.markers, 1);
});

test("S9: version 2.0.0, shown on About in the reader's language", async () => {
  const { version } = require("../package.json");
  assert.equal(version, "2.0.0");
  assert.equal(require("../package-lock.json").version, version);
  for (const lang of ["en", "hi", "gu"]) {
    const res = await request(app).get("/about").set("Cookie", `bp_lang=${lang}`);
    assert.equal(res.status, 200);
    assert.match(res.text, new RegExp(`data-testid="about-version">${shown(lang, "about.version", { version }).replace(/\./g, "\.")}<`), lang);
  }
});

test("S9: What's New tells of 2.0 in six points, in the three languages", () => {
  const fs = require("fs");
  const path = require("path");
  const sheet = fs.readFileSync(path.join(__dirname, "..", "views", "partials", "shell-prompts.ejs"), "utf8");
  const points = [...sheet.matchAll(/tRich\('prompt\.whatsNew\.(point\d)'\)/g)].map((m) => m[1]);
  assert.deepEqual(points, ["point1", "point2", "point3", "point4", "point5", "point6"]);
  for (const lang of ["en", "hi", "gu"]) {
    assert.match(i18n.t(lang, "prompt.whatsNew.lead"), /2\.0/, `${lang}: the lead names the version`);
    for (const point of points) {
      const text = i18n.t(lang, `prompt.whatsNew.${point}`);
      assert.match(text, /^\*\*[^*]+\*\*/, `${lang} ${point}: a bold lead-in`);
      if (lang !== "en") assert.notEqual(text, i18n.t("en", `prompt.whatsNew.${point}`), `${lang} ${point}: translated`);
    }
  }
});
