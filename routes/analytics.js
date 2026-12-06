const express = require("express");
const router = express.Router();
const { requireLogin } = require("../middleware/auth");
const { heavyPageLimit } = require("../middleware/security");

const analyticsController = require("../controllers/analyticsController");

router.get("/database", heavyPageLimit, analyticsController.showDatabase);
router.get("/admin/analytics", requireLogin, analyticsController.showAnalytics);
router.get("/admin/analytics.pdf", requireLogin, heavyPageLimit, analyticsController.analyticsPdf);
module.exports = router;
