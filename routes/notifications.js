const express = require("express");
const router = express.Router();

const notificationController = require("../controllers/notificationController");
const { requireLogin, requireApiLogin } = require("../middleware/auth");
const { testPushLimit } = require("../middleware/security");
const i18n = require("../services/i18n");

// ── Public API routes (use device_id for identity) ───────────
router.get("/notification-settings", (req, res) => {
  const tr = res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE);
  res.render("notification-settings", { pageTitle: tr.t("hub.set.reminders"), showLoader: false });
});
router.get("/api/notifications", notificationController.getNotifications);
router.get("/api/notifications/unread-count", notificationController.getUnreadCount);
router.post("/api/notifications/mark-read", notificationController.markRead);
router.post("/api/notifications/mark-all-read", notificationController.markAllRead);
router.post("/api/notifications/subscribe", notificationController.subscribe);
router.post("/api/notifications/unsubscribe", notificationController.unsubscribe);
// Which kinds of push this phone gets (release plan S7a).
router.post("/api/notifications/kinds", notificationController.setKinds);
router.get("/api/notifications/subscription-status", notificationController.subscriptionStatus);
router.get("/api/notifications/singer-pin-status", notificationController.getSingerPinStatus);
router.get("/api/notifications/vapid-key", notificationController.getVapidKey);
router.post("/api/notifications/test-device", testPushLimit, notificationController.sendTestToDevice);

// ── Admin routes ─────────────────────────────────────────────
router.get("/admin/notifications", requireLogin, notificationController.adminNotifications);
router.post(
  "/admin/notifications/send-custom",
  requireApiLogin,
  notificationController.sendCustomNotification
);
// (The admin page's "Send Quick Test" goes to the admin's own device, /api/notifications/test-device:
// a test to every device is gone, audit P3.8.)
router.post(
  "/admin/notifications/:id/delete",
  requireApiLogin,
  notificationController.deleteNotification
);

module.exports = router;
