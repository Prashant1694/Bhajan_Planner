const express = require("express");
const router = express.Router();

const adminUserController = require("../controllers/adminUserController");

const { requireLogin, requireSuperAdmin, requireRecentSignIn } = require("../middleware/auth");

router.get("/admin/users", requireLogin, requireSuperAdmin, (req, res) => res.redirect("/admin/admin-users"));

router.use("/admin/admin-users", requireLogin, requireSuperAdmin);

router.get("/admin/admin-users", adminUserController.listAdmins);
router.get("/admin/admin-users/new", adminUserController.showCreateForm);
// Changing admin accounts needs a sign-in from the last 12 hours (audit P2.14).
router.post("/admin/admin-users", requireRecentSignIn, adminUserController.createAdmin);
router.get("/admin/admin-users/:id/edit", adminUserController.showEditForm);
router.post("/admin/admin-users/:id", requireRecentSignIn, adminUserController.updateAdmin);
router.post("/admin/admin-users/:id/delete", requireRecentSignIn, adminUserController.deleteAdmin);
router.post("/admin/admin-users/:id/toggle-active", requireRecentSignIn, adminUserController.toggleActive);
router.get("/admin/admin-users/:id/reset-password", adminUserController.showResetPasswordForm);
router.post("/admin/admin-users/:id/reset-password", requireRecentSignIn, adminUserController.resetPassword);

module.exports = router;
