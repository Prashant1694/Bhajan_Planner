/**
 * The audit log (audit P2.8): one row for each sensitive admin action (PINs and setup codes, admin
 * accounts, notifications to every device, published recordings, deletions that reach everyone,
 * imports, backups, purges). Super admins read it at /admin/audit-log.
 *
 * Who may do what (the role matrix):
 *   super admins only  import sessions; set or reset a singer's PIN; delete a singer; send a notification
 *                      to every device (custom or test); replace or remove a session's published
 *                      recording; delete a studio project; admin accounts; backups, purges, history reset;
 *                      add Master Bank bhajans
 *   every admin        everything else, including setup codes for singers without a PIN, notifications to
 *                      one singer, bulletins, plans, the studio and publishing a session's first recording
 *
 * Writing a row never fails the action it records.
 */
const AdminAuditLog = require("../models/AdminAuditLog");

// One line of plain text with a length limit (control characters become spaces).
function plain(value, max) {
  if (value == null) return null;
  let text = "";
  for (const ch of String(value)) {
    const code = ch.charCodeAt(0);
    text += code < 32 || code === 127 ? " " : ch;
  }
  text = text.replace(/ {2,}/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function actorOf(req) {
  const session = (req && req.session) || {};
  const admin = session.admin || {};
  return {
    admin_id: session.adminUserId || admin.id || null,
    admin_name: plain(admin.display_name || admin.displayName || admin.username || "unknown", 120),
    admin_role: plain(admin.role || "", 30)
  };
}

function isSuperAdmin(req) {
  const session = (req && req.session) || {};
  return Boolean(session.admin && session.admin.role === "super_admin");
}

async function recordAudit(req, action, target, details) {
  try {
    await AdminAuditLog.create({
      ...actorOf(req),
      action: plain(action, 60),
      target: plain(target, 200),
      details: plain(details, 1000),
      ip_address: plain(req && req.ip, 64)
    });
  } catch (err) {
    console.error(`[Audit] Could not record ${action}:`, err && err.message);
  }
}

async function recentAudit(limit = 300) {
  return AdminAuditLog.findAll({ order: [["created_at", "DESC"], ["id", "DESC"]], limit, raw: true });
}

module.exports = { recordAudit, recentAudit, isSuperAdmin };
