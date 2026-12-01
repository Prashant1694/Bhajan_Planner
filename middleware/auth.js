const AdminUser = require("../models/AdminUser");
const { wantsJson, sameSitePath } = require("../services/errorResponse");

const adminCache = new Map(); // adminId -> { user, cachedAt }
const ADMIN_CACHE_TTL_MS = 60 * 1000; // 60-second in-memory cache
const DEFAULT_ADMIN_SESSION_DAYS = 90;
const parsedAdminDays = Number(process.env.ADMIN_SESSION_MAX_DAYS);
const ADMIN_SESSION_DAYS =
  Number.isFinite(parsedAdminDays) && parsedAdminDays > 0
    ? parsedAdminDays
    : DEFAULT_ADMIN_SESSION_DAYS;
const ADMIN_IDLE_MAX_MS = ADMIN_SESSION_DAYS * 24 * 60 * 60 * 1000; // 90-day rolling validity
// However active, an admin signs in again after 30 days; changing admin accounts needs a sign-in from
// the last 12 hours (a stolen session cookie should not be enough to make a new super admin).
const ADMIN_ABSOLUTE_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT_SIGN_IN_MS = 12 * 60 * 60 * 1000;
const ADMIN_SESSION_WRITE_THROTTLE_MS = 5 * 60 * 1000; // Throttle DB session writes to once per 5 min

async function getValidatedAdmin(req) {
  const rawAdminId = req.session && (req.session.adminUserId || req.session.admin?.id);
  if (!rawAdminId) return null;
  const adminId = Number(rawAdminId);
  if (!Number.isFinite(adminId) || adminId <= 0) return null;
  req.session.adminUserId = adminId;
  const now = Date.now();

  // 1. Check 90-day rolling session validity, and the absolute limit since the admin signed in (a
  // session that is used every day used to roll on for ever: audit P2.14). Sessions from before the
  // limit start counting now, but do not count as a fresh sign-in (see requireRecentSignIn).
  if (!req.session.adminSignedInAt) req.session.adminSignedInAt = now - RECENT_SIGN_IN_MS - 1;
  if (
    (req.session.adminLastActive && now - req.session.adminLastActive > ADMIN_IDLE_MAX_MS) ||
    now - req.session.adminSignedInAt > ADMIN_ABSOLUTE_MAX_MS
  ) {
    delete req.session.adminUserId;
    delete req.session.admin;
    delete req.session.adminLastActive;
    delete req.session.adminSignedInAt;
    adminCache.delete(adminId);
    return null;
  }

  // 2. Fetch admin (from cache if fresh, otherwise DB)
  let adminRecord;
  const cached = adminCache.get(adminId);
  if (cached && now - cached.cachedAt < ADMIN_CACHE_TTL_MS) {
    adminRecord = cached.user;
  } else {
    try {
      adminRecord = await AdminUser.findByPk(adminId);
      if (adminRecord) {
        adminCache.set(adminId, { user: adminRecord, cachedAt: now });
      } else {
        adminCache.delete(adminId);
      }
    } catch (dbErr) {
      const isTransientLock =
        dbErr &&
        (dbErr.name === "SequelizeTimeoutError" ||
          /SQLITE_BUSY|SQLITE_LOCKED/i.test(dbErr.message || ""));
      if (isTransientLock && req.session.admin && req.session.admin.id && req.session.admin.role) {
        console.warn("[Auth] Transient DB lock while validating admin session; preserving cached session:", dbErr.message);
        return { ...req.session.admin, is_active: true };
      }
      throw dbErr;
    }
  }

  // 3. Reject if record missing or inactive
  if (!adminRecord || !adminRecord.is_active) {
    delete req.session.adminUserId;
    delete req.session.admin;
    delete req.session.adminLastActive;
    adminCache.delete(adminId);
    return null;
  }

  // 4. Throttle session mutations to avoid concurrent SQLite session write contention
  const prevAdmin = req.session.admin;
  const profileChanged =
    !prevAdmin ||
    prevAdmin.role !== adminRecord.role ||
    prevAdmin.displayName !== adminRecord.display_name ||
    prevAdmin.singer_id !== adminRecord.singer_id;
  const needsActivityTouch =
    !req.session.adminLastActive ||
    now - req.session.adminLastActive >= ADMIN_SESSION_WRITE_THROTTLE_MS;

  if (profileChanged || needsActivityTouch) {
    req.session.adminLastActive = now;
    req.session.admin = {
      id: adminRecord.id,
      username: adminRecord.username,
      display_name: adminRecord.display_name,
      displayName: adminRecord.display_name,
      title: adminRecord.title,
      role: adminRecord.role,
      singer_id: adminRecord.singer_id
    };
    if (
      req.session.cookie &&
      (!req.session.cookie.originalMaxAge || req.session.cookie.originalMaxAge < ADMIN_IDLE_MAX_MS)
    ) {
      req.session.cookie.maxAge = ADMIN_IDLE_MAX_MS;
    }
  }

  return adminRecord;
}

function invalidateAdminCache(adminId) {
  if (adminId) {
    adminCache.delete(Number(adminId));
  }
}

// Not signed in (or the session ended): a page goes to the sign-in page; a script (fetch, an /api/ path, a
// JSON body) gets 401 JSON it can act on, not the sign-in page's HTML ("Unexpected token <", audit P3.7).
function signedOut(req, res) {
  if (wantsJson(req)) {
    return res.status(401).json({
      success: false,
      error: "Your admin session has ended. Sign in again.",
      code: "signed_out"
    });
  }
  // After signing in, back to the admin page that was asked for (it was always the dashboard; audit P6.11).
  const wanted = req.method === "GET" ? sameSitePath(req, req.originalUrl) : null;
  if (wanted && (wanted === "/admin" || wanted.startsWith("/admin/"))) {
    return res.redirect(`/admin-login?next=${encodeURIComponent(wanted)}`);
  }
  return res.redirect("/admin-login");
}

const requireLogin = async (req, res, next) => {
  try {
    const admin = await getValidatedAdmin(req);
    if (admin) {
      res.locals.currentAdmin = req.session.admin;
      return next();
    }
    return signedOut(req, res);
  } catch (err) {
    console.error("[Auth] requireLogin error:", err.message);
    return signedOut(req, res);
  }
};

const requireApiLogin = async (req, res, next) => {
  try {
    const admin = await getValidatedAdmin(req);
    if (admin) {
      res.locals.currentAdmin = req.session.admin;
      return next();
    }
    return res.status(401).json({
      success: false,
      error: "Unauthorized or session expired"
    });
  } catch (err) {
    console.error("[Auth] requireApiLogin error:", err.message);
    return res.status(401).json({
      success: false,
      error: "Unauthorized"
    });
  }
};

const requireSuperAdmin = async (req, res, next) => {
  try {
    const admin = await getValidatedAdmin(req);
    if (!admin) {
      return signedOut(req, res);
    }

    if (admin.role === "super_admin") {
      res.locals.currentAdmin = req.session.admin;
      return next();
    }

    if (wantsJson(req)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Super Admin access required"
      });
    }

    res.locals.currentAdmin = req.session.admin;
    return res.status(403).render(
      "admin-error",
      {
        statusCode: 403,
        errorTitle: "Super admins only",
        errorMessage: "This part of the admin pages is for super admins. Ask one of them if you need something here.",
        technicalDetail: "Forbidden: Super Admin access required",
        backUrl: "/admin",
        isAdminPage: true,
        pageCSS: "admin.css",
        pageTitle: "Super admins only"
      },
      (renderErr, html) => {
        if (renderErr) {
          return res.status(403).send("Forbidden: Super Admin access required");
        }
        return res.status(403).send(html);
      }
    );
  } catch (err) {
    console.error("[Auth] requireSuperAdmin error:", err.message);
    return signedOut(req, res);
  }
};

const requireApiSuperAdmin = async (req, res, next) => {
  try {
    const admin = await getValidatedAdmin(req);
    if (!admin) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized or session expired"
      });
    }

    if (admin.role === "super_admin") {
      res.locals.currentAdmin = req.session.admin;
      return next();
    }

    return res.status(403).json({
      success: false,
      error: "Forbidden: Super Admin access required"
    });
  } catch (err) {
    console.error("[Auth] requireApiSuperAdmin error:", err.message);
    return res.status(401).json({
      success: false,
      error: "Unauthorized"
    });
  }
};

// For changes to admin accounts (after requireSuperAdmin): the admin must have signed in, with a
// password or Google, in the last 12 hours (audit P2.14).
const requireRecentSignIn = (req, res, next) => {
  const signedInAt = Number(req.session && req.session.adminSignedInAt) || 0;
  if (Date.now() - signedInAt <= RECENT_SIGN_IN_MS) return next();
  return res.status(403).render(
    "admin-error",
    {
      statusCode: 403,
      errorTitle: "Please sign in again",
      errorMessage: "Changes to admin accounts need a fresh sign-in. Sign out, sign in again, and repeat the change.",
      technicalDetail: "Recent sign-in required",
      backUrl: "/admin/admin-users",
      isAdminPage: true,
      pageCSS: "admin.css",
      pageTitle: "Sign in again"
    },
    (renderErr, html) => res.status(403).send(renderErr ? "Please sign in again to change admin accounts." : html)
  );
};

module.exports = {
  requireLogin,
  requireApiLogin,
  requireSuperAdmin,
  requireApiSuperAdmin,
  requireRecentSignIn,
  invalidateAdminCache,
  getValidatedAdmin,
  ADMIN_IDLE_MAX_MS,
  ADMIN_ABSOLUTE_MAX_MS,
  RECENT_SIGN_IN_MS
};
