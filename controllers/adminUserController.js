const bcrypt = require("bcrypt");
const AdminUser = require("../models/AdminUser");
const adminUserService = require("../services/adminUserService");

const Singer = require("../models/Singer");
const { recordAudit } = require("../services/auditLog");
const { sendError, serverFailed } = require("../services/errorResponse");

const who = (req) => `admin ${String(req.params.id || "").slice(0, 12)}`;

exports.listAdmins = async (req, res) => {
  try {
    const admins = await AdminUser.findAll({
      include: [{ model: Singer, as: "singer", required: false }],
      order: [
        ["role", "ASC"],
        ["display_name", "ASC"]
      ]
    });
    // Whether a Google account is linked, without handing the account id to the page (audit P2.10:
    // the hidden google_sub made the list always say "0 linked").
    const linked = await AdminUser.scope("withSecrets").findAll({ attributes: ["id", "google_sub"], raw: true });
    const linkedIds = new Set(linked.filter((a) => a.google_sub).map((a) => a.id));
    admins.forEach((a) => {
      a.has_google = linkedIds.has(a.id);
    });

    res.render("admin-users", {
      admins,
      pageTitle: "Admin Management",
      currentAdmin: req.session.admin,
      isAdminPage: true,
      pageCSS: "admin.css",
      page: "admin-users"
    });
  } catch (error) {
    serverFailed(req, res, error, "load the admin accounts");
  }
};
exports.showCreateForm = async (req, res) => {
  try {
    const singers = await Singer.findAll({ order: [["name", "ASC"]] });
    res.render("admin-user-form", {
      pageTitle: "Create Administrator",
      admin: null,
      singers,
      error: null,
      isAdminPage: true,
      pageCSS: "admin.css",
      page: "admin-users"
    });
  } catch (err) {
    res.render("admin-user-form", {
      pageTitle: "Create Administrator",
      admin: null,
      singers: [],
      error: err.message,
      isAdminPage: true,
      pageCSS: "admin.css",
      page: "admin-users"
    });
  }
};
exports.createAdmin = async (req, res) => {
  try {
    await adminUserService.createAdmin(req.body);
    await recordAudit(req, "ADMIN_CREATE", `admin ${String(req.body.username || "").slice(0, 60)}`, `role ${req.body.role || "admin"}`);
    res.redirect("/admin/admin-users");
  } catch (error) {
    const singers = await Singer.findAll({ order: [["name", "ASC"]] }).catch(() => []);
    res.render("admin-user-form", {
      pageTitle: "Create Administrator",
      admin: null,
      singers,
      error: error.message,
      isAdminPage: true,
      pageCSS: "admin.css",
      page: "admin-users"
    });
  }
};

exports.showEditForm = async (req, res) => {
  try {
    const admin = await adminUserService.findById(req.params.id);
    const singers = await Singer.findAll({ order: [["name", "ASC"]] });
    res.render("admin-user-form", {
      pageTitle: "Edit Administrator",
      admin,
      singers,
      error: null,
      isAdminPage: true,
      pageCSS: "admin.css",
      page: "admin-users"
    });
  } catch {
    sendError(req, res, 404, { title: "Admin account not found", message: "This admin account does not exist." });
  }
};
exports.updateAdmin = async (req, res) => {
  try {
    await adminUserService.updateAdmin(req.params.id, req.body, req.session.adminUserId);
    await recordAudit(req, "ADMIN_UPDATE", who(req), req.body.role ? `role ${req.body.role}` : null);
    res.redirect("/admin/admin-users");
  } catch (error) {
    try {
      const [admin, singers] = await Promise.all([
        adminUserService.findById(req.params.id),
        Singer.findAll({ order: [["name", "ASC"]] }).catch(() => [])
      ]);
      // The form comes back with what was typed (it showed the saved values, so the next try lost the other
      // changes, the singer link among them; audit P6.9). A password is never sent back.
      const shown = admin.get({ plain: true });
      for (const field of ["display_name", "title", "username", "google_email", "role"]) {
        if (typeof req.body[field] === "string") shown[field] = req.body[field];
      }
      if (typeof req.body.singer_id !== "undefined") shown.singer_id = req.body.singer_id ? Number(req.body.singer_id) : null;
      res.status(400).render("admin-user-form", {
        pageTitle: "Edit Administrator",
        admin: shown,
        singers,
        error: error.message,
        isAdminPage: true,
        pageCSS: "admin.css",
        page: "admin-users"
      });
    } catch {
      sendError(req, res, 404, { title: "Admin account not found", message: "This admin account does not exist." });
    }
  }
};
exports.deleteAdmin = async (req, res) => {
  try {
    await adminUserService.deleteAdmin(
      req.session.adminUserId,

      req.params.id
    );
    await recordAudit(req, "ADMIN_DELETE", who(req), null);
    res.redirect("/admin/admin-users");
  } catch (error) {
    sendError(req, res, 400, { title: "Could not delete the admin account", message: error.message, retryUrl: "/admin/admin-users" });
  }
};
exports.toggleActive = async (req, res) => {
  try {
    await adminUserService.toggleActive(req.session.adminUserId, req.params.id);
    await recordAudit(req, "ADMIN_TOGGLE_ACTIVE", who(req), null);
    res.redirect("/admin/admin-users");
  } catch (error) {
    sendError(req, res, 400, { title: "Could not change the admin account", message: error.message, retryUrl: "/admin/admin-users" });
  }
};
exports.showResetPasswordForm = async (req, res) => {
  try {
    const admin = await adminUserService.findById(req.params.id);

    res.render("admin-reset-password", {
      pageTitle: "Reset Password",
      admin,
      error: null,
      isAdminPage: true,
      pageCSS: "admin.css",
      page: "admin-users"
    });
  } catch {
    sendError(req, res, 404, { title: "Admin account not found", message: "This admin account does not exist." });
  }
};
exports.resetPassword = async (req, res) => {
  try {
    await adminUserService.resetPassword(req.params.id, req.body.password);
    await recordAudit(req, "ADMIN_PASSWORD_RESET", who(req), null);
    res.redirect("/admin/admin-users");
  } catch (error) {
    const admin = await adminUserService.findById(req.params.id);

    res.render("admin-reset-password", {
      pageTitle: "Reset Password",
      admin,
      error: error.message,
      isAdminPage: true,
      pageCSS: "admin.css",
      page: "admin-users"
    });
  }
};
