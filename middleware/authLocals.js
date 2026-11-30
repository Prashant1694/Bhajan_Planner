const { getValidatedAdmin } = require("./auth");
const { applyAuthLocals } = require("../services/viewLocals");

/**
 * Single source of truth for view authorization state.
 * Validates admin idle expiry / active status so the App Shell never displays
 * stale admin UI for an expired session. (The values themselves: services/viewLocals.js.)
 */
async function attachAuthLocals(req, res, next) {
  try {
    if (req.session && (req.session.adminUserId || req.session.admin)) {
      await getValidatedAdmin(req);
    }
  } catch (_) {
    // Non-fatal fallback
  }

  applyAuthLocals(req, res);
  next();
}

module.exports = { attachAuthLocals };
