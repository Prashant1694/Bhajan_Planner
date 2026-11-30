const bcrypt = require("bcrypt");
const sequelize = require("../config/database");
const AdminUser = require("../models/AdminUser");
const adminSafetyService = require("./adminSafetyService");
const { validatePasswordPolicy } = require("./securityHelpers");
const { destroyAdminSessions } = require("./sessionManager");
const { invalidateAdminCache } = require("../middleware/auth");

class AdminUserService {
  async validateCreateInput(data) {
    let { display_name, title, username, password, google_email, role } = data;

    display_name = (display_name || "").trim();
    title = (title || "").trim();
    username = (username || "").trim().toLowerCase();
    password = (password || "").trim();
    google_email = (google_email || "").trim().toLowerCase();
    role = (role || "admin").trim();

    if (!display_name || !username || !password) {
      throw new Error("Please fill all required fields.");
    }

    const passCheck = validatePasswordPolicy(password, username);
    if (!passCheck.isValid) {
      throw new Error(passCheck.message);
    }

    if (!["admin", "super_admin"].includes(role)) {
      throw new Error("Invalid role.");
    }

    return {
      display_name,
      title,
      username,
      password,
      google_email,
      role
    };
  }

  async ensureUsernameAvailable(username) {
    const existing = await AdminUser.findOne({
      where: { username }
    });

    if (existing) {
      throw new Error("Username already exists.");
    }
  }

  async ensureGoogleEmailAvailable(google_email) {
    if (!google_email) return;

    const existing = await AdminUser.findOne({
      where: { google_email }
    });

    if (existing) {
      throw new Error("Google email already belongs to another admin.");
    }
  }

  async hashPassword(password) {
    return bcrypt.hash(password, 12);
  }

  async createAdmin(data) {
    const admin = await this.validateCreateInput(data);

    await this.ensureUsernameAvailable(admin.username);
    await this.ensureGoogleEmailAvailable(admin.google_email);

    const password_hash = await this.hashPassword(admin.password);

    return AdminUser.create({
      display_name: admin.display_name,
      title: admin.title || "",
      username: admin.username,
      password_hash,
      google_email: admin.google_email || null,
      role: admin.role,
      is_active: true,
      singer_id: data.singer_id ? Number(data.singer_id) : null
    });
  }

  // currentAdminId is the admin making the change: nobody changes their own role, and the last
  // active super admin cannot be demoted.
  async updateAdmin(id, data, currentAdminId) {
    let { display_name, title, username, google_email } = data;

    display_name = (display_name || "").trim();
    title = (title || "").trim();
    username = (username || "").trim().toLowerCase();
    google_email = (google_email || "").trim().toLowerCase();

    if (!display_name || !username) {
      throw new Error("Please fill all required fields.");
    }

    // The edit form's password field: a new password when filled in (it was ignored, so a password typed there
    // silently changed nothing; audit P6.9). Checked before anything is saved.
    const newPassword = typeof data.password === "string" ? data.password.trim() : "";
    if (newPassword) {
      const passCheck = validatePasswordPolicy(newPassword, username);
      if (!passCheck.isValid) throw new Error(passCheck.message);
    }
    const newHash = newPassword ? await this.hashPassword(newPassword) : null;

    const admin = await sequelize.transaction(async (transaction) => {
      const admin = await AdminUser.scope("withSecrets").findByPk(id, { transaction });
      if (!admin) {
        throw new Error("Admin not found.");
      }

      // A form that sends no role keeps the current one (it used to fall back to "admin",
      // which quietly demoted a super admin).
      const rawRole = data.role === undefined || data.role === null ? "" : String(data.role).trim();
      const role = rawRole || admin.role;
      if (!["admin", "super_admin"].includes(role)) {
        throw new Error("Invalid role.");
      }
      await adminSafetyService.canChangeRole(currentAdminId, admin, role, transaction);

      const existingUsername = await AdminUser.findOne({
        where: { username },
        transaction
      });

      if (existingUsername && existingUsername.id !== admin.id) {
        throw new Error("Username already exists.");
      }

      if (google_email) {
        const existingGoogle = await AdminUser.findOne({
          where: { google_email },
          transaction
        });

        if (existingGoogle && existingGoogle.id !== admin.id) {
          throw new Error("Google email already belongs to another admin.");
        }
      }

      admin.display_name = display_name;
      admin.title = title;
      admin.username = username;
      // A new (or no) Google email unlinks the Google account that signed in before (audit P2.10).
      if ((admin.google_email || "").toLowerCase() !== google_email) {
        admin.google_sub = null;
      }
      admin.google_email = google_email || null;
      admin.role = role;
      if (typeof data.singer_id !== "undefined") {
        admin.singer_id = data.singer_id ? Number(data.singer_id) : null;
      }
      if (newHash) admin.password_hash = newHash;

      await admin.save({ transaction });
      return admin;
    });
    invalidateAdminCache(admin.id);
    // As with a password reset, the account signs in again everywhere with the new password.
    if (newHash) await destroyAdminSessions(admin.id);

    return admin;
  }

  async findById(id) {
    const admin = await AdminUser.findByPk(id);

    if (!admin) {
      throw new Error("Admin not found.");
    }

    return admin;
  }

  async deleteAdmin(currentAdminId, targetAdminId) {
    await sequelize.transaction(async (transaction) => {
      const admin = await AdminUser.findByPk(targetAdminId, { transaction });
      if (!admin) {
        throw new Error("Admin not found.");
      }

      await adminSafetyService.canDelete(currentAdminId, admin, transaction);

      await admin.destroy({ transaction });
    });
    invalidateAdminCache(targetAdminId);
    await destroyAdminSessions(targetAdminId);
  }

  async toggleActive(currentAdminId, targetAdminId) {
    const admin = await sequelize.transaction(async (transaction) => {
      const admin = await AdminUser.findByPk(targetAdminId, { transaction });
      if (!admin) {
        throw new Error("Admin not found.");
      }

      if (admin.is_active) {
        await adminSafetyService.canDeactivate(currentAdminId, admin, transaction);
      }

      admin.is_active = !admin.is_active;
      await admin.save({ transaction });
      return admin;
    });

    invalidateAdminCache(targetAdminId);
    if (!admin.is_active) {
      await destroyAdminSessions(targetAdminId);
    }

    return admin;
  }

  async resetPassword(targetAdminId, newPassword) {
    const admin = await this.findById(targetAdminId);

    newPassword = (newPassword || "").trim();

    const passCheck = validatePasswordPolicy(newPassword, admin.username);
    if (!passCheck.isValid) {
      throw new Error(passCheck.message);
    }

    admin.password_hash = await this.hashPassword(newPassword);
    await admin.save();

    invalidateAdminCache(targetAdminId);
    await destroyAdminSessions(targetAdminId);

    return admin;
  }
}

module.exports = new AdminUserService();
