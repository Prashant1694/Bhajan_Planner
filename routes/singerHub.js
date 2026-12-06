const express = require("express");
const router = express.Router();
const singerHubController = require("../controllers/singerHubController");
const activityController = require("../controllers/activityController");
const { requireSingerAuth } = require("../middleware/singerAuth");
const { requireApiLogin } = require("../middleware/auth");
const pinResetController = require("../controllers/pinResetController");
const { singerLoginLimit, singerPinChangeLimit, pinResetAskLimit } = require("../middleware/security");

// Public Singer Auth
router.get("/singer/login", singerHubController.showLoginPage);
router.post("/api/singer/login", singerLoginLimit, singerHubController.login);
router.post("/api/singer/pin-reset-request", pinResetAskLimit, pinResetController.ask);
router.get("/api/singer/:id/pin-status", singerHubController.checkSingerPinStatus);

// Protected Singer Hub
router.get("/singer/hub", requireSingerAuth, singerHubController.showHub);
router.get("/my-hub", requireSingerAuth, singerHubController.showHub);
router.get("/my-activity", activityController.showMyActivity);
router.post(
  "/api/singer/change-pin",
  requireSingerAuth,
  singerPinChangeLimit,
  singerHubController.changePin
);
router.post(
  "/api/singer/profile/scale",
  requireSingerAuth,
  singerHubController.updatePreferredScale
);
router.post(
  "/api/singer/availability",
  requireSingerAuth,
  singerHubController.updateAvailability
);

// Songbook & Repertoire
router.get("/api/singer/songbook", requireSingerAuth, singerHubController.getSongbookList);
router.post("/api/singer/songbook/toggle", requireSingerAuth, singerHubController.toggleSongbook);
router.post(
  "/api/singer/songbook/update",
  requireSingerAuth,
  singerHubController.updateSongbookDetails
);
router.get("/api/singer/songbook/check/:masterId", singerHubController.checkSongbookStatus);

// Logout
// Signing out is a POST (the Sign out button): a link or an image elsewhere cannot sign anyone out (audit P2.14).
router.get("/singer/logout", (req, res) => res.redirect("/my-hub"));
router.post("/singer/logout", singerHubController.logout);

// Admin Quick Switch / Link Singer (validated via requireApiLogin)
router.post("/api/admin/switch-singer", requireApiLogin, singerHubController.adminSwitchSinger);

module.exports = router;
