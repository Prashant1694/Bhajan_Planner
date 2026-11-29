const AdminUser = require("../models/AdminUser");

// Guards that keep at least one active super admin, so nobody can lock the team out of the
// admin pages. Callers pass their transaction so the count and the change are one step: two
// super admins demoting each other at the same moment cannot both succeed.
class AdminSafetyService {
  async isSelf(currentAdminId, targetAdminId) {
    return Number(currentAdminId) === Number(targetAdminId);
  }

  async activeSuperAdminCount(transaction) {
    return AdminUser.count({
      where: {
        role: "super_admin",

        is_active: true
      },
      transaction
    });
  }

  async isLastActiveSuperAdmin(admin, transaction) {
    if (admin.role !== "super_admin" || !admin.is_active) {
      return false;
    }

    const count = await this.activeSuperAdminCount(transaction);

    return count <= 1;
  }

  async canDeactivate(currentAdminId, admin, transaction) {
    if (await this.isSelf(currentAdminId, admin.id)) {
      throw new Error("You cannot deactivate your own account.");
    }

    if (await this.isLastActiveSuperAdmin(admin, transaction)) {
      throw new Error("Cannot deactivate the last active Super Admin.");
    }
  }
  async canDelete(currentAdminId, admin, transaction) {
    if (await this.isSelf(currentAdminId, admin.id)) {
      throw new Error("You cannot delete your own account.");
    }

    if (await this.isLastActiveSuperAdmin(admin, transaction)) {
      throw new Error("Cannot delete the last active Super Admin.");
    }
  }

  async canChangeRole(currentAdminId, admin, newRole, transaction) {
    if (newRole === admin.role) return;

    if (await this.isSelf(currentAdminId, admin.id)) {
      throw new Error("You cannot change your own role. Please ask another Super Admin to do it.");
    }

    if (newRole !== "super_admin" && (await this.isLastActiveSuperAdmin(admin, transaction))) {
      throw new Error(
        "This is the only active Super Admin. Make another administrator a Super Admin first."
      );
    }
  }
}

module.exports = new AdminSafetyService();
