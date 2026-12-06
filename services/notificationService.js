const Notification = require("../models/Notification");
const NotificationRead = require("../models/NotificationRead");
const NotificationTombstone = require("../models/NotificationTombstone");
const PushSubscription = require("../models/PushSubscription");
const { Sequelize } = require("sequelize");
const { getPwaMetadata } = require("./pwaConfig");
const { enqueuePush, whenIdle: whenPushesSent } = require("./pushQueue");
const notificationTexts = require("./notificationTexts");
const i18n = require("./i18n");
const pushKinds = require("./pushKinds");

const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || "").trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || "").trim();
const RAW_VAPID_SUBJECT = (process.env.VAPID_SUBJECT || "mailto:admin@example.com").trim();
const VAPID_SUBJECT =
  RAW_VAPID_SUBJECT && !/^(mailto:|https?:\/\/)/i.test(RAW_VAPID_SUBJECT)
    ? `mailto:${RAW_VAPID_SUBJECT}`
    : RAW_VAPID_SUBJECT || "mailto:admin@example.com";
const UNREAD_WINDOW_DAYS = 60;

// web-push 4 is an ES module. It is loaded with import(), which works on every Node 22: require() of an ES module
// needs Node 22.12 or later, and Railway's build does not pin the minor version. The keys are checked once it has
// loaded, a few milliseconds after start-up; a send waits for that.
let vapidConfigured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
const webPushReady = import("web-push").then(
  (webPush) => {
    if (vapidConfigured) {
      try {
        webPush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
      } catch (vapidErr) {
        vapidConfigured = false;
        console.error("[Push] Invalid VAPID configuration:", vapidErr.message);
      }
    }
    return webPush;
  },
  (loadErr) => {
    vapidConfigured = false;
    console.error("[Push] web-push could not be loaded:", loadErr.message);
    return null;
  }
);

// The push sender: the app's own object around web-push, so the tests can swap sendNotification (an ES module's
// exports cannot be replaced).
const pushSender = {
  async sendNotification(subscription, payload, options) {
    const webPush = await webPushReady;
    // Without valid keys the push service refuses the send (401/403), which would read as a subscription gone.
    if (!webPush || !vapidConfigured) throw new Error("VAPID keys are not configured.");
    return webPush.sendNotification(subscription, payload, options);
  }
};

function isVapidConfigured() {
  return vapidConfigured;
}

// Each send waits at most this long for the device's push service: it used to wait without limit, so one
// stalled service held up the admin's request (audit P3.8).
const PUSH_TIMEOUT_MS = 10000;
// How long a push service keeps trying to deliver to a phone that is off. A notification can say less
// (a reminder for a window that closes in 6 hours is worthless after that).
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

function ttlFor(ttlSeconds) {
  const ttl = Math.floor(Number(ttlSeconds));
  return Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, DEFAULT_TTL_SECONDS) : DEFAULT_TTL_SECONDS;
}

// A notification link is a page on this site and nothing else. A stored "javascript:…" or
// "https://elsewhere" link ran or opened from every visitor's bell and push notification (audit
// P2.2). Returns the cleaned path, or null when the link is not one.
const LINK_ORIGIN = "https://bhajan-planner.invalid";
function cleanNotificationLink(link) {
  if (typeof link !== "string") return null;
  const raw = link.trim();
  if (!raw || raw.length > 500 || !raw.startsWith("/") || raw.startsWith("//")) return null;
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code <= 32 || code === 127 || ch === "\\") return null; // spaces, controls, backslashes
  }
  let url;
  try {
    url = new URL(raw, LINK_ORIGIN);
  } catch (_) {
    return null;
  }
  if (url.origin !== LINK_ORIGIN) return null;
  return url.pathname + url.search + url.hash;
}

function safeLink(link, fallback = "/") {
  return cleanNotificationLink(link) || fallback;
}

// Browsers' push services. A subscription's endpoint is a URL the server POSTs to, so any other address
// is refused (it made the server a way to reach other hosts: audit P2.12).
const PUSH_HOSTS = new Set(["fcm.googleapis.com", "android.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);
const PUSH_HOST_SUFFIXES = [".notify.windows.com", ".push.services.mozilla.com", ".push.apple.com"];

function isAllowedPushEndpoint(endpoint) {
  const raw = String(endpoint || "");
  if (raw.length > 2048) return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.has(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isNativePushSubscription(sub) {
  return Boolean(
    sub &&
      sub.endpoint &&
      !String(sub.endpoint).startsWith("in_app_") &&
      sub.p256dh &&
      sub.auth
  );
}

// The push for one language: the notification's words in it (multilingual module L8), else its English.
function buildPushPayload(notification, lang = "en") {
  const pwaIcon = getPwaMetadata().icon192Path;
  const words = notificationTexts.wordsIn(notification, lang);
  return JSON.stringify({
    title: words.title,
    body: words.body,
    url: safeLink(notification.link),
    icon: pwaIcon,
    badge: pwaIcon,
    tag: notification.event_key || `bp-notif-${notification.id || Date.now()}`,
    timestamp: Date.now(),
    type: notification.type || "general",
    // Which notification it is: opening the push marks it read in the bell (release plan S2.11).
    nid: Number.isInteger(notification.id) ? notification.id : null
  });
}

async function createNotification({
  type,
  title,
  body,
  link,
  eventKey,
  targetSingerId = null,
  metadata = null,
  texts = null
}) {
  // Written in every language (services/notificationTexts.js inEveryLanguage): the English in the row, the others
  // in its metadata for the bell and the pushes.
  if (texts && texts.en) {
    title = texts.en.title;
    body = texts.en.body;
    const others = {};
    for (const [lang, words] of Object.entries(texts)) if (lang !== "en" && words && (words.title || words.body)) others[lang] = words;
    if (Object.keys(others).length) metadata = { ...(metadata || {}), texts: others };
  }
  try {
    // A notification an admin deleted is never created (and pushed) again (audit P3.9).
    if (await NotificationTombstone.findByPk(eventKey)) {
      return { notification: null, created: false, suppressed: true };
    }
    const [notification, created] = await Notification.findOrCreate({
      where: { event_key: eventKey },
      defaults: {
        type,
        title,
        body,
        link: link ? safeLink(link) : null,
        target_singer_id: targetSingerId,
        metadata: metadata ? JSON.stringify(metadata) : null
      }
    });
    return { notification, created };
  } catch (error) {
    if (error.name === "SequelizeUniqueConstraintError") {
      const existing = await Notification.findOne({ where: { event_key: eventKey } });
      return { notification: existing, created: false };
    }
    throw error;
  }
}

async function dispatchBatchedPush(subscriptions, payload, batchSize = 15, ttlSeconds = DEFAULT_TTL_SECONDS) {
  const summary = {
    total: subscriptions.length,
    sent: 0,
    inAppOnly: 0,
    gone: 0,
    failed: 0,
    vapidConfigured
  };

  for (let i = 0; i < subscriptions.length; i += batchSize) {
    const batch = subscriptions.slice(i, i + batchSize);
    const batchRes = await Promise.allSettled(batch.map((sub) => sendPush(sub, payload, ttlSeconds)));
    for (const r of batchRes) {
      if (r.status === "fulfilled" && r.value) {
        if (r.value.status === "sent") summary.sent++;
        else if (r.value.status === "in_app_only") summary.inAppOnly++;
        else if (r.value.status === "gone") summary.gone++;
        else summary.failed++;
      } else {
        summary.failed++;
      }
    }
  }
  return summary;
}

/**
 * The language each phone's pushes are in (multilingual module L8): its singer's choice, else the language the
 * phone was in when it subscribed, else English. Returns Map(lang -> [subscription]).
 */
async function byLanguage(subscriptions) {
  const Singer = require("../models/Singer");
  const ids = [...new Set(subscriptions.map((s) => s.singer_id).filter(Boolean))];
  const chosen = new Map();
  if (ids.length) {
    const singers = await Singer.findAll({ where: { id: ids }, attributes: ["id", "preferred_language"], raw: true });
    for (const s of singers) if (i18n.LOCALES.includes(s.preferred_language)) chosen.set(s.id, s.preferred_language);
  }
  const groups = new Map();
  for (const sub of subscriptions) {
    const lang = chosen.get(sub.singer_id) || (i18n.LOCALES.includes(sub.locale) ? sub.locale : i18n.DEFAULT_LOCALE);
    if (!groups.has(lang)) groups.set(lang, []);
    groups.get(lang).push(sub);
  }
  return groups;
}

async function deliverTo(where, notification, ttlSeconds) {
  if (!vapidConfigured) {
    return { total: 0, sent: 0, inAppOnly: 0, gone: 0, failed: 0, vapidConfigured: false };
  }
  const subscriptions = await PushSubscription.findAll({ where });
  if (subscriptions.length === 0) {
    return { total: 0, sent: 0, inAppOnly: 0, gone: 0, failed: 0, vapidConfigured: true };
  }
  // One payload per language; the counts are added up.
  const summary = { total: 0, sent: 0, inAppOnly: 0, gone: 0, failed: 0, vapidConfigured: true };
  for (const [lang, subs] of await byLanguage(subscriptions)) {
    const part = await dispatchBatchedPush(subs, buildPushPayload(notification, lang), 15, ttlFor(ttlSeconds));
    for (const k of ["total", "sent", "inAppOnly", "gone", "failed"]) summary[k] += part[k];
  }
  return summary;
}

// Sends now and waits (scripts and tests); the app itself queues sends (queueDelivery). Phones that turned the
// notification's kind off are left out (release plan S7a).
async function sendPushToAll(notification, { ttlSeconds } = {}) {
  return deliverTo(pushKinds.withoutMuted({ enabled: true }, pushKinds.kindOf(notification.type)), notification, ttlSeconds);
}

async function sendPushToSinger(singerId, notification, { ttlSeconds } = {}) {
  return deliverTo(pushKinds.withoutMuted({ singer_id: singerId, enabled: true }, pushKinds.kindOf(notification.type)), notification, ttlSeconds);
}

// The outcome of a notification's pushes, kept in its metadata for the admin list (audit P3.8).
async function recordDelivery(notification, delivery) {
  try {
    let meta = {};
    try {
      meta = notification.metadata ? JSON.parse(notification.metadata) : {};
    } catch {
      meta = {};
    }
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) meta = {};
    meta.delivery = delivery;
    const metadata = JSON.stringify(meta);
    await Notification.update({ metadata }, { where: { id: notification.id } });
    notification.metadata = metadata;
  } catch (err) {
    console.error("[Push] Could not record a notification's delivery:", err && err.message);
  }
}

/**
 * Queues the pushes for a notification and answers at once with how many devices they go to
 * ({ queued: true, total }); the counts of sent, failed and gone come later, in its metadata. `kind`: the kind of
 * push (services/pushKinds.js; by default the notification type's), so phones that turned it off are left out.
 */
async function queueDelivery(notification, devices, ttlSeconds, kind = pushKinds.kindOf(notification.type)) {
  if (!vapidConfigured) {
    return { total: 0, sent: 0, inAppOnly: 0, gone: 0, failed: 0, vapidConfigured: false, queued: false };
  }
  const where = pushKinds.withoutMuted(devices, kind);
  const total = await PushSubscription.count({ where });
  const queuedAt = new Date().toISOString();
  await recordDelivery(notification, { total, queuedAt });
  enqueuePush(`notification ${notification.id}`, async () => {
    const summary = await deliverTo(where, notification, ttlSeconds);
    const { vapidConfigured: _configured, ...counts } = summary;
    await recordDelivery(notification, { ...counts, queuedAt, finishedAt: new Date().toISOString() });
    if (summary.total) {
      console.log(
        `[Push] ${notification.event_key}: sent ${summary.sent} of ${summary.total} (in-app only ${summary.inAppOnly}, gone ${summary.gone}, failed ${summary.failed}).`
      );
    }
  });
  return { total, sent: 0, inAppOnly: 0, gone: 0, failed: 0, vapidConfigured: true, queued: true };
}

// A push address that no longer works for us: the browser dropped it (404, 410), or it belongs to other
// keys than ours (401, 403). The device keeps its record, its singer and its read marks, and gets
// notifications in the app; its browser subscribes again on its next visit (notifications.js
// autoSyncIfGranted). Deleting it lost the device altogether (audit P3.8).
async function downgradeToInApp(sub) {
  try {
    await sub.update({ endpoint: `in_app_${sub.device_id}`, p256dh: null, auth: null });
  } catch (err) {
    console.error(`[Push] Could not switch subscription ${sub.id} to in-app only:`, err && err.message);
  }
}

async function sendPush(sub, payload, ttlSeconds = DEFAULT_TTL_SECONDS) {
  if (!isNativePushSubscription(sub)) {
    return { status: "in_app_only" };
  }
  if (!isAllowedPushEndpoint(sub.endpoint)) {
    console.error(`[Push] Not sending to subscription ${sub.id}: its address is not a browser push service.`);
    return { status: "failed", statusCode: null, error: "not a push service" };
  }
  try {
    await pushSender.sendNotification(
      {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth }
      },
      payload,
      { TTL: ttlFor(ttlSeconds), urgency: "high", timeout: PUSH_TIMEOUT_MS }
    );
    return { status: "sent" };
  } catch (error) {
    if ([401, 403, 404, 410].includes(error.statusCode)) {
      await downgradeToInApp(sub);
      return { status: "gone", statusCode: error.statusCode };
    }
    const detail = error.body ? ` (${String(error.body).slice(0, 160)})` : "";
    console.error(
      `[Push] Failed to send to subscription ${sub.id} [HTTP ${error.statusCode || "ERR"}]: ${error.message}${detail}`
    );
    return {
      status: "failed",
      statusCode: error.statusCode || null,
      error: error.message
    };
  }
}

async function sendPushToDevice(deviceId, notification) {
  if (!vapidConfigured) {
    return { status: "vapid_unconfigured", vapidConfigured: false, error: "VAPID keys are not configured." };
  }
  if (!deviceId) {
    return { status: "missing_device", vapidConfigured: true, error: "Device ID is required." };
  }
  const sub = await PushSubscription.findOne({
    where: { device_id: deviceId, enabled: true }
  });
  if (!sub) {
    return { status: "not_subscribed", vapidConfigured: true, error: "No subscription found for this device." };
  }
  if (!isNativePushSubscription(sub)) {
    return {
      status: "in_app_only",
      vapidConfigured: true,
      error: "This device only has an in-app subscription without browser push keys."
    };
  }
  const [lang] = [...(await byLanguage([sub])).keys()];
  const payload = buildPushPayload(notification, lang);
  const res = await sendPush(sub, payload);
  return { ...res, vapidConfigured: true };
}

// In the reader's language `lang` where the notification was written in it (L8), else its English.
// A device's start (the since its page sends, release plan S2.11): notifications from before it are shown as read
// and not counted, so a new phone's bell does not hold 60 days of unread. Unknown, unreadable or future: no start.
function deviceStart(since) {
  if (typeof since !== "string" || since.length > 40) return null;
  const at = new Date(since);
  if (Number.isNaN(at.getTime()) || at.getTime() > Date.now()) return null;
  return at;
}

async function getNotificationsForDevice(deviceId, singerId = null, limit = 30, lang = "en", since = null) {
  const start = deviceStart(since);
  const whereClause = singerId
    ? {
        [Sequelize.Op.or]: [{ target_singer_id: null }, { target_singer_id: singerId }]
      }
    : { target_singer_id: null };

  const notifications = await Notification.findAll({
    where: whereClause,
    order: [["created_at", "DESC"]],
    limit,
    raw: true
  });

  if (notifications.length === 0) return [];

  const notificationIds = notifications.map((n) => n.id);
  const reads = await NotificationRead.findAll({
    where: {
      device_id: deviceId,
      notification_id: { [Sequelize.Op.in]: notificationIds }
    },
    attributes: ["notification_id"],
    raw: true
  });
  const readSet = new Set(reads.map((r) => r.notification_id));

  return notifications.map((n) => {
    let parsedMeta = null;
    if (n.metadata) {
      try {
        parsedMeta = JSON.parse(n.metadata);
      } catch (_) {}
    }
    const words = notificationTexts.wordsIn({ ...n, metadata: parsedMeta }, lang);
    return {
      id: n.id,
      type: n.type,
      title: words.title,
      body: words.body,
      link: n.link ? safeLink(n.link) : null, // also for rows saved before the check
      isRead: readSet.has(n.id) || Boolean(start && new Date(n.created_at) < start),
      createdAt: n.created_at,
      metadata: notificationTexts.withoutTexts(parsedMeta)
    };
  });
}

async function getUnreadCount(deviceId, singerId = null, since = null) {
  const windowStart = new Date(Date.now() - UNREAD_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const start = deviceStart(since);
  const cutoff = start && start > windowStart ? start : windowStart;
  const targetCond = singerId
    ? { [Sequelize.Op.or]: [{ target_singer_id: null }, { target_singer_id: singerId }] }
    : { target_singer_id: null };

  const recentNotifications = await Notification.findAll({
    where: {
      ...targetCond,
      created_at: { [Sequelize.Op.gte]: cutoff }
    },
    attributes: ["id"],
    order: [["created_at", "DESC"]],
    limit: 100,
    raw: true
  });

  const notificationIds = recentNotifications.map((n) => n.id);
  if (notificationIds.length === 0) return 0;

  const readIds = await NotificationRead.count({
    where: {
      device_id: deviceId,
      notification_id: { [Sequelize.Op.in]: notificationIds }
    }
  });

  return Math.max(0, notificationIds.length - readIds);
}

async function markRead(notificationId, deviceId) {
  try {
    await NotificationRead.findOrCreate({
      where: { notification_id: notificationId, device_id: deviceId },
      defaults: { read_at: new Date() }
    });
    return true;
  } catch (error) {
    if (error.name === "SequelizeUniqueConstraintError") return true;
    throw error;
  }
}

async function markAllRead(deviceId, singerId = null) {
  const cutoff = new Date(Date.now() - UNREAD_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const targetCond = singerId
    ? { [Sequelize.Op.or]: [{ target_singer_id: null }, { target_singer_id: singerId }] }
    : { target_singer_id: null };

  const notifications = await Notification.findAll({
    where: {
      ...targetCond,
      created_at: { [Sequelize.Op.gte]: cutoff }
    },
    attributes: ["id"],
    limit: 200,
    raw: true
  });

  if (notifications.length === 0) return true;

  const bulkData = notifications.map((n) => ({
    notification_id: n.id,
    device_id: deviceId,
    read_at: new Date()
  }));

  await NotificationRead.bulkCreate(bulkData, { ignoreDuplicates: true });
  return true;
}

// pushWhere: which devices get the push (default every enabled one); the bell shows the notification to everyone
// either way. The "marking closes" reminder pushes only to singers with nothing marked (release plan S2.4).
async function createAndBroadcast({ type, title, body, link, eventKey, metadata = null, ttlSeconds, texts = null, pushWhere = null }) {
  const { notification, created, suppressed = false } = await createNotification({
    type,
    title,
    body,
    link,
    eventKey,
    targetSingerId: null,
    metadata,
    texts
  });
  let pushSummary = null;
  if (created && notification) {
    pushSummary = await queueDelivery(notification, { ...(pushWhere || {}), enabled: true }, ttlSeconds);
  }
  return { notification, created, pushSummary, suppressed };
}

async function createPersonalized({
  type,
  title,
  body,
  link,
  eventKey,
  singerId,
  metadata = null,
  ttlSeconds,
  texts = null
}) {
  const { notification, created, suppressed = false } = await createNotification({
    type,
    title,
    body,
    link,
    eventKey,
    targetSingerId: singerId,
    metadata,
    texts
  });
  let pushSummary = null;
  if (created && notification) {
    // A coordinator's message to this one singer always goes, whatever the phone turned off (S7a).
    const kind = type === "custom" ? null : pushKinds.kindOf(type);
    pushSummary = await queueDelivery(notification, { singer_id: singerId, enabled: true }, ttlSeconds, kind);
  }
  return { notification, created, pushSummary, suppressed };
}

async function getAllNotifications(limit = 100) {
  return Notification.findAll({
    order: [["created_at", "DESC"]],
    limit
  });
}

// Deleting keeps the event key (a tombstone), so the scheduler does not send the same notification again.
async function deleteNotification(id) {
  const notification = await Notification.findByPk(id);
  if (notification && notification.event_key) {
    await NotificationTombstone.upsert({
      event_key: notification.event_key,
      title: String(notification.title || "").slice(0, 250),
      deleted_at: new Date()
    });
  }
  await NotificationRead.destroy({ where: { notification_id: id } });
  await Notification.destroy({ where: { id } });
  return notification;
}

module.exports = {
  createNotification,
  createAndBroadcast,
  createPersonalized,
  sendPushToAll,
  sendPushToSinger,
  sendPushToDevice,
  buildPushPayload,
  byLanguage,
  cleanNotificationLink,
  isVapidConfigured,
  isNativePushSubscription,
  isAllowedPushEndpoint,
  getNotificationsForDevice,
  getUnreadCount,
  markRead,
  markAllRead,
  getAllNotifications,
  deleteNotification,
  whenPushesSent,
  pushSender,
  PUSH_TIMEOUT_MS,
  DEFAULT_TTL_SECONDS,
  VAPID_PUBLIC_KEY
};
