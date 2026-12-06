const Singer = require("../models/Singer");
const i18n = require("../services/i18n");
const PushSubscription = require("../models/PushSubscription");
const notificationService = require("../services/notificationService");
const pushKinds = require("../services/pushKinds");
const { recordAudit, isSuperAdmin } = require("../services/auditLog");
const { serverFailed } = require("../services/errorResponse");

// ── Which device a request may act for (audit P2.12) ─────────────────────────────────────────────────
// A device id lives in the browser and travels with ordinary requests, so on its own it proves nothing.
// A request may change, test or remove a device's subscription when it shows the subscription's push
// address (only that browser and its push service know it), when the device was registered in this same
// session, or when the subscription belongs to the singer signed in.
const DEVICE_ID = /^[A-Za-z0-9_-]{8,100}$/;
const PUSH_KEY = /^[A-Za-z0-9_-]{8,200}={0,2}$/;
const MAX_BOUND_DEVICES = 10;

function boundDevices(req) {
  return req.session && Array.isArray(req.session.pushDevices) ? req.session.pushDevices : [];
}

function bindDevice(req, deviceId) {
  if (!req.session) return;
  const list = boundDevices(req).filter((d) => d !== deviceId);
  list.push(deviceId);
  req.session.pushDevices = list.slice(-MAX_BOUND_DEVICES);
}

function mayActForDevice(req, sub, shownEndpoints) {
  if (!sub) return false;
  if (boundDevices(req).includes(sub.device_id)) return true;
  const singerId = req.session && req.session.singer && req.session.singer.id;
  if (singerId && Number(sub.singer_id) === Number(singerId)) return true;
  if (!notificationService.isNativePushSubscription(sub)) return false;
  return (shownEndpoints || []).some((e) => typeof e === "string" && e.trim() !== "" && e.trim() === sub.endpoint);
}

// ── API: Get notifications for device/singer ─────────────────
exports.getNotifications = async (req, res) => {
  try {
    const deviceId = req.query.device_id;
    if (!deviceId) return res.json({ notifications: [] });

    // Find singer associated with this device or session
    const sub = await PushSubscription.findOne({ where: { device_id: deviceId } });
    const singerId = req.session?.singer?.id || (sub ? sub.singer_id : null);

    // In the reader's language where the notification was written in it (multilingual module L8).
    const notifications = await notificationService.getNotificationsForDevice(
      deviceId,
      singerId,
      30,
      i18n.LOCALES.includes(req.locale) ? req.locale : i18n.DEFAULT_LOCALE,
      req.query.since
    );
    res.json({ notifications });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to get notifications:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.notif.loadFailed") });
  }
};

// ── API: Get unread count ────────────────────────────────────
exports.getUnreadCount = async (req, res) => {
  try {
    const deviceId = req.query.device_id;
    if (!deviceId) return res.json({ count: 0 });

    const sub = await PushSubscription.findOne({ where: { device_id: deviceId } });
    const singerId = req.session?.singer?.id || (sub ? sub.singer_id : null);

    const count = await notificationService.getUnreadCount(deviceId, singerId, req.query.since);
    res.json({ count });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to get unread count:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.notif.countFailed") });
  }
};

// ── API: Mark notification as read ───────────────────────────
exports.markRead = async (req, res) => {
  try {
    const { notification_id, device_id } = req.body;
    if (!notification_id || !device_id) {
      return res.status(400).json({ error: i18n.say(req, "srv.notif.noNotice") });
    }
    await notificationService.markRead(notification_id, device_id);
    res.json({ success: true });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to mark read:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.notif.updateFailed") });
  }
};

// ── API: Mark all as read ────────────────────────────────────
exports.markAllRead = async (req, res) => {
  try {
    const { device_id } = req.body;
    if (!device_id) return res.status(400).json({ error: i18n.say(req, "srv.notif.noDevice") });

    const sub = await PushSubscription.findOne({ where: { device_id } });
    const singerId = req.session?.singer?.id || (sub ? sub.singer_id : null);

    await notificationService.markAllRead(device_id, singerId);
    res.json({ success: true });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to mark all read:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.notif.updateFailed") });
  }
};

// ── API: Check singer PIN status ────────────────────────────
exports.getSingerPinStatus = async (req, res) => {
  try {
    const { singer_id } = req.query;
    if (!singer_id) {
      return res.status(400).json({ error: i18n.say(req, "srv.notif.noName") });
    }

    const singer = await Singer.findByPk(singer_id);
    if (!singer) {
      return res.status(404).json({ error: i18n.say(req, "srv.singer.notFound") });
    }

    // Whether the name has a PIN is no longer public (audit P2.6): a first PIN needs a setup code.
    res.json({
      singer_id: singer.id,
      singer_name: singer.name
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to get singer PIN status:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.hub.pinStatusFailed") });
  }
};

// ── API: Subscribe to push notifications ─────────────────────
// Requires an active singer session for initial registration, or an existing
// device subscription when upgrading/refreshing Web Push keys. With `listener: true` and nobody signed in, the
// phone gets the announcements with no name (release plan S7a): it needs the browser's push keys, as the bell in
// the app works without any subscription.
exports.subscribe = async (req, res) => {
  try {
    const { device_id, subscription, previous_endpoint } = req.body;
    const asListener = req.body && req.body.listener === true && !req.session?.singer?.id;

    if (!device_id || !DEVICE_ID.test(String(device_id))) {
      return res.status(400).json({ error: i18n.say(req, "srv.notif.noDevice") });
    }

    const { Sequelize } = require("sequelize");
    const incomingEndpoint =
      subscription && typeof subscription.endpoint === "string" ? subscription.endpoint.trim() : "";
    const incomingP256dh =
      subscription && subscription.keys && typeof subscription.keys.p256dh === "string"
        ? subscription.keys.p256dh
        : "";
    const incomingAuth =
      subscription && subscription.keys && typeof subscription.keys.auth === "string"
        ? subscription.keys.auth
        : "";
    const hasValidPushKeys = Boolean(
      incomingEndpoint && !incomingEndpoint.startsWith("in_app_") && incomingP256dh && incomingAuth
    );
    if (
      hasValidPushKeys &&
      (!notificationService.isAllowedPushEndpoint(incomingEndpoint) || !PUSH_KEY.test(incomingP256dh) || !PUSH_KEY.test(incomingAuth))
    ) {
      return res.status(400).json({ error: i18n.say(req, "srv.notif.badPush") });
    }

    const lookupOr = [{ device_id }];
    if (hasValidPushKeys) {
      lookupOr.unshift({ endpoint: incomingEndpoint });
    }

    const existing = await PushSubscription.findOne({
      where: {
        [Sequelize.Op.or]: lookupOr
      }
    });

    // The push address the browser had before (when it changed) proves it is the same browser too.
    const shown = [incomingEndpoint, typeof previous_endpoint === "string" ? previous_endpoint : ""];
    const proven = !existing || mayActForDevice(req, existing, shown);
    let singer_id = req.session?.singer?.id || null;
    if (asListener) {
      if (!hasValidPushKeys) return res.status(400).json({ error: i18n.say(req, "srv.notif.listenerNeedsPush") });
      if (!proven) return res.status(403).json({ error: i18n.say(req, "srv.notif.otherDevice") });
      bindDevice(req, device_id); // this session may set its kinds, test it or turn it off
      const locale = i18n.LOCALES.includes(req.locale) ? req.locale : null;
      const fields = { singer_id: pushKinds.LISTENER_ID, device_id, endpoint: incomingEndpoint, p256dh: incomingP256dh, auth: incomingAuth, enabled: true };
      // A phone that was a listener's keeps its choices; any other starts with the news and the live sessions.
      const muted =
        existing && pushKinds.isListener(existing)
          ? pushKinds.storeMuted(pushKinds.parseMuted(existing.muted), { listener: true })
          : pushKinds.storeMuted(pushKinds.LISTENER_START, { listener: true });
      if (existing) await existing.update({ ...fields, muted, ...(locale ? { locale } : {}) });
      else await PushSubscription.create({ ...fields, muted, locale });
      return res.json({ success: true, listener: true, created: !existing, updated: Boolean(existing), hasNativePush: true });
    }
    if (!singer_id) {
      // Nobody signed in: only the same browser may refresh its own subscription.
      if (existing && existing.device_id === device_id && hasValidPushKeys && proven) {
        singer_id = existing.singer_id;
      } else {
        return res.status(401).json({
          error:
            "Active singer session required to register for notifications. Please sign in via Singer Hub."
        });
      }
    } else if (existing && !proven && notificationService.isNativePushSubscription(existing)) {
      return res.status(403).json({
        error: i18n.say(req, "srv.notif.otherDevice")
      });
    }

    // A listener's phone refreshing its push keys has no singer (release plan S7a).
    const listenerRefresh = Number(singer_id) === pushKinds.LISTENER_ID;
    const singer = listenerRefresh ? null : await Singer.findByPk(singer_id);
    if (!singer && !listenerRefresh) {
      return res.status(404).json({ error: i18n.say(req, "srv.singer.notFound") });
    }
    // A listener's phone that a singer signs in on becomes theirs, with every kind of push on.
    const startOver = existing && pushKinds.isListener(existing) && !listenerRefresh ? { muted: null } : {};

    const preserveExistingNativePush =
      !hasValidPushKeys && existing && notificationService.isNativePushSubscription(existing);

    const endpoint = preserveExistingNativePush
      ? existing.endpoint
      : hasValidPushKeys
        ? incomingEndpoint
        : `in_app_${device_id}`;
    const p256dh = preserveExistingNativePush
      ? existing.p256dh
      : hasValidPushKeys
        ? incomingP256dh
        : "";
    const auth = preserveExistingNativePush
      ? existing.auth
      : hasValidPushKeys
        ? incomingAuth
        : "";

    if (req.session?.singer?.id) bindDevice(req, device_id); // this session may manage the device later
    // The phone's language now: its pushes use it when the singer has not chosen one (L8).
    const locale = i18n.LOCALES.includes(req.locale) ? req.locale : null;

    if (existing) {
      await existing.update({
        singer_id,
        device_id,
        endpoint,
        p256dh,
        auth,
        enabled: true,
        ...startOver,
        ...(locale ? { locale } : {})
      });
      return res.json({
        success: true,
        updated: true,
        singer_name: singer ? singer.name : null,
        listener: listenerRefresh,
        hasNativePush: notificationService.isNativePushSubscription({ endpoint, p256dh, auth })
      });
    }

    await PushSubscription.create({
      singer_id,
      device_id,
      endpoint,
      p256dh,
      auth,
      enabled: true,
      locale
    });

    res.json({
      success: true,
      created: true,
      singer_name: singer.name,
      hasNativePush: notificationService.isNativePushSubscription({ endpoint, p256dh, auth })
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Subscribe error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.notif.onFailed") });
  }
};

// ── API: Unsubscribe from push notifications ─────────────────
exports.unsubscribe = async (req, res) => {
  try {
    const { device_id, endpoint } = req.body;
    if (!device_id) return res.status(400).json({ error: i18n.say(req, "srv.notif.noDevice") });

    const sub = await PushSubscription.findOne({ where: { device_id: String(device_id) } });
    if (!sub) return res.json({ success: true });
    if (!mayActForDevice(req, sub, [endpoint])) {
      return res.status(403).json({ error: i18n.say(req, "srv.notif.offElsewhere") });
    }
    await sub.destroy();
    res.json({ success: true });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Unsubscribe error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.notif.offFailed") });
  }
};

// ── API: Get subscription status ─────────────────────────────
exports.subscriptionStatus = async (req, res) => {
  try {
    const deviceId = req.query.device_id;
    const vapidConfigured = notificationService.isVapidConfigured();
    const hasSessionSinger = Boolean(req.session?.singer?.id);
    // The signed-in singer's name: Reminders turns them on in one tap, with no name to pick or PIN (S7c).
    const sessionSingerName = hasSessionSinger ? String(req.session.singer.name || "") : null;
    if (!deviceId) {
      return res.json({
        subscribed: false,
        hasNativePush: false,
        vapidConfigured,
        hasSessionSinger,
        session_singer_name: sessionSingerName
      });
    }

    const sub = await PushSubscription.findOne({ where: { device_id: deviceId } });
    if (!sub) {
      return res.json({
        subscribed: false,
        hasNativePush: false,
        vapidConfigured,
        hasSessionSinger,
        session_singer_name: sessionSingerName
      });
    }

    const listener = pushKinds.isListener(sub);
    const singer = listener ? null : await Singer.findByPk(sub.singer_id);
    res.json({
      subscribed: true,
      enabled: sub.enabled,
      hasNativePush: notificationService.isNativePushSubscription(sub),
      vapidConfigured,
      hasSessionSinger,
      session_singer_name: sessionSingerName,
      singer_id: sub.singer_id,
      singer_name: listener ? null : singer ? singer.name : "Unknown",
      // Which pushes it gets (release plan S7a): the kinds it may choose from and those it turned off.
      listener,
      kinds: pushKinds.kindsFor(sub),
      muted: pushKinds.parseMuted(sub.muted)
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Subscription status error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.notif.stateFailed") });
  }
};

// ── API: Which pushes this phone gets (release plan S7a) ─────
// { device_id, endpoint, muted: ["lineup", ...] }: the kinds it turns off. Only for the phone itself (it shows its
// push address, registered in this session, or belongs to the singer signed in).
exports.setKinds = async (req, res) => {
  try {
    const deviceId = req.body && typeof req.body.device_id === "string" ? req.body.device_id : "";
    const muted = req.body && Array.isArray(req.body.muted) ? req.body.muted.slice(0, 20) : null;
    if (!deviceId || !DEVICE_ID.test(deviceId)) return res.status(400).json({ error: i18n.say(req, "srv.notif.noDevice") });
    if (!muted || muted.some((k) => typeof k !== "string" || !pushKinds.KINDS.includes(k))) {
      return res.status(400).json({ error: i18n.say(req, "srv.notif.updateFailed") });
    }
    const sub = await PushSubscription.findOne({ where: { device_id: deviceId } });
    if (!sub || !mayActForDevice(req, sub, [req.body.endpoint])) {
      return res.status(403).json({ error: i18n.say(req, "srv.notif.enableFirst") });
    }
    const stored = pushKinds.storeMuted(muted, { listener: pushKinds.isListener(sub) });
    await sub.update({ muted: stored });
    res.json({ success: true, muted: pushKinds.parseMuted(stored) });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] setKinds error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.notif.updateFailed") });
  }
};

// ── API: Get VAPID public key ────────────────────────────────
exports.getVapidKey = (req, res) => {
  res.json({ publicKey: notificationService.VAPID_PUBLIC_KEY });
};

// ── API: Send a native push test strictly to calling device ──
exports.sendTestToDevice = async (req, res) => {
  try {
    const deviceId = req.body?.device_id;
    if (!deviceId) {
      return res.status(400).json({ success: false, error: i18n.say(req, "srv.notif.noDevice") });
    }

    // Only to the device that asks (it shows its push address, registered it in this session, or is
    // signed in as its singer): a device id alone once sent test pushes to anyone's phone (audit P2.12).
    const sub = await PushSubscription.findOne({ where: { device_id: String(deviceId) } });
    if (!sub || !mayActForDevice(req, sub, [req.body?.endpoint])) {
      return res.status(403).json({
        success: false,
        error: i18n.say(req, "srv.notif.enableFirst")
      });
    }

    const result = await notificationService.sendPushToDevice(deviceId, {
      id: Date.now(),
      type: "test",
      title: "Bhajan Planner",
      body: i18n.say(req, "srv.push.test.body"),
      link: "/notification-settings",
      event_key: `device_test:${Date.now()}`
    });

    if (result.status === "sent") {
      return res.json({
        success: true,
        status: result.status,
        vapidConfigured: result.vapidConfigured
      });
    }

    // Our own words, never the push service's answer (that echoed whatever an address replied).
    const TEST_FAILURE = {
      vapid_unconfigured: "Push notifications are not configured on the server.",
      not_subscribed: "No subscription found for this device.",
      in_app_only: "This device only has in-app notifications (no browser push keys).",
      gone: "This device's push address has expired. Turn notifications on again."
    };
    return res.status(result.status === "vapid_unconfigured" ? 503 : 400).json({
      success: false,
      status: result.status,
      vapidConfigured: result.vapidConfigured,
      error: TEST_FAILURE[result.status] || "The browser's push service did not accept the test notification."
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] sendTestToDevice error:`, error);
    res.status(500).json({ success: false, error: i18n.say(req, "srv.notif.testFailed") });
  }
};

// ── Admin: Notification overview ─────────────────────────────
exports.adminNotifications = async (req, res) => {
  try {
    const notifications = await notificationService.getAllNotifications(100);
    const subscriptions = await PushSubscription.findAll({
      order: [["created_at", "DESC"]]
    });

    const nativePushCount = subscriptions.filter((s) =>
      notificationService.isNativePushSubscription(s)
    ).length;
    const inAppOnlyCount = subscriptions.length - nativePushCount;

    // Get all singers for dropdown and for singerMap
    const allSingers = await Singer.findAll({
      attributes: ["id", "name"],
      order: [["name", "ASC"]]
    });

    const singerMap = {};
    allSingers.forEach((s) => {
      singerMap[s.id] = s.name;
    });

    res.render("admin-notifications", {
      notifications,
      subscriptions,
      singerMap,
      allSingers,
      vapidConfigured: notificationService.isVapidConfigured(),
      nativePushCount,
      inAppOnlyCount,
      page: "notifications",
      pageTitle: "Notifications"
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Admin notifications error:`, error);
    serverFailed(req, res, error, "load the notifications");
  }
};

// ── Admin: Send custom notification ──────────────────────────
exports.sendCustomNotification = async (req, res) => {
  try {
    const { title, body, link, target_type, singer_id } = req.body;

    if (!title || !title.trim() || !body || !body.trim()) {
      return res.status(400).json({ error: "Title and message are required." });
    }

    const eventKey = `custom:${Date.now()}`;
    const cleanTitle = title.trim();
    const cleanBody = body.trim();
    // Only a page on this site (a link to elsewhere, or javascript:, reached every bell: P2.2).
    const cleanLink = link && String(link).trim() ? notificationService.cleanNotificationLink(String(link)) : "/";
    if (!cleanLink) {
      return res.status(400).json({ error: "The link must be a page on this site, for example /plan-view or /bulletins." });
    }

    let result;
    if (target_type === "singer" && singer_id) {
      const singerIdNum = parseInt(singer_id, 10);
      const singer = await Singer.findByPk(singerIdNum);
      if (!singer) {
        return res.status(404).json({ error: "Selected singer not found." });
      }

      result = await notificationService.createPersonalized({
        type: "custom",
        title: cleanTitle,
        body: cleanBody,
        link: cleanLink,
        eventKey,
        singerId: singerIdNum
      });
      await recordAudit(req, "NOTIFY_ONE_SINGER", `singer ${singer.id} (${singer.name})`, `${cleanTitle}: ${cleanBody} -> ${cleanLink}`);
    } else {
      // Every device in the samiti: super admins only (audit P2.8).
      if (!isSuperAdmin(req)) {
        return res.status(403).json({ error: "Only a super admin can send a notification to every device. Choose one singer instead." });
      }
      result = await notificationService.createAndBroadcast({
        type: "custom",
        title: cleanTitle,
        body: cleanBody,
        link: cleanLink,
        eventKey
      });
      await recordAudit(req, "NOTIFY_ALL_DEVICES", "all devices", `${cleanTitle}: ${cleanBody} -> ${cleanLink}`);
    }

    // The pushes go out after this answer (audit P3.8): the history shows how many arrived.
    const ps = result.pushSummary || {};
    let msg;
    if (!notificationService.isVapidConfigured()) {
      msg = "Notification saved in the app, but push notifications are not configured on the server (VAPID keys).";
    } else if (ps.total > 0) {
      msg = `Notification saved. Sending it to ${ps.total} device(s) now; the history below shows how many received it.`;
    } else {
      msg = "Notification saved in the app. No device has push notifications turned on yet.";
    }

    res.json({
      success: true,
      created: result.created,
      pushSummary: ps,
      message: msg
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] sendCustomNotification error:`, error);
    res.status(500).json({ error: "Failed to send notification." });
  }
};

// ── Admin: Delete notification ───────────────────────────────
exports.deleteNotification = async (req, res) => {
  try {
    await notificationService.deleteNotification(req.params.id);
    await recordAudit(req, "NOTIFICATION_DELETE", `notification ${String(req.params.id).slice(0, 20)}`, null);
    res.json({ success: true });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] deleteNotification error:`, error);
    res.status(500).json({ error: "Failed to delete notification." });
  }
};
