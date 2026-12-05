/**
 * The values every page's layout reads (csrfToken, pwa, page, pageCSS, auth flags ...).
 *
 * app.js sets them for every request after the security checks; an error answered before that (an
 * expired form token, a request refused as cross-site) still renders a whole page, so the error helper
 * (services/errorResponse.js) sets them itself when they are missing (audit P3.7). Modules are loaded
 * when first used: this file is required by middleware that loads before them.
 */
const ADMIN_PATH_PREFIXES = ["/admin", "/admin-login", "/forgot-password"];

function isAdminPath(path) {
  const p = String(path || "");
  return ADMIN_PATH_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix + "/"));
}

/** The base values (app.js), synchronously. Returns whether this request is a shell fragment. */
function applyBaseLocals(req, res) {
  const { safeJson, toDateTimeInputValue } = require("./helpers");
  const { getPwaMetadata } = require("./pwaConfig");
  res.locals.safeJson = safeJson;
  res.locals.toDateTimeInputValue = toDateTimeInputValue;
  res.locals.appVersion = require("./appVersion").APP_VERSION;
  try {
    const { generateToken } = require("../middleware/csrfProtection");
    res.locals.csrfToken = typeof req.csrfToken === "function" ? req.csrfToken() : generateToken(req, res);
  } catch {
    res.locals.csrfToken = "";
  }
  const pwa = getPwaMetadata(req);
  res.locals.pwa = pwa;
  res.locals.isDevelopmentPwa = pwa.isDevelopmentPwa;
  res.locals.currentAdmin = (req.session && req.session.admin) || null;
  res.locals.page = "";
  res.locals.pageTitle = "Bhajan Planner";
  res.locals.pageCSS = null;

  const query = req.query || {};
  const headers = req.headers || {};
  const isShellFragment = headers["x-app-shell"] === "1" || query._fragment === "1";
  res.locals.isShellFragment = isShellFragment;
  // Backward-compatible embed flag for legacy/test chromeless requests
  res.locals._embed = isShellFragment || query._embed === "1" || query.embed === "1" || headers["sec-fetch-dest"] === "iframe";
  res.locals.isAdminPage = isAdminPath(req.path);
  if (isShellFragment && !res.locals.isAdminPage) {
    res.locals.layout = "layouts/fragment";
    res.setHeader("X-Shell-Url", req.originalUrl);
  }
  return isShellFragment;
}

/** Who is signed in, for the views (after middleware/authLocals.js validated the admin). */
function applyAuthLocals(req, res) {
  const admin = (req.session && req.session.admin) || null;
  const singer = (req.session && req.session.singer) || null;
  const isAdmin = Boolean(admin);
  const isSuperAdmin = Boolean(admin && (admin.role === "super_admin" || admin.role === "SUPER_ADMIN"));
  const isSinger = Boolean(singer && singer.name);
  res.locals.auth = {
    isAdmin,
    isSuperAdmin,
    isSinger,
    admin,
    singer,
    user: admin ? { ...admin, type: "admin" } : singer ? { ...singer, type: "singer" } : null
  };
  res.locals.isAdmin = isAdmin;
  res.locals.isSuperAdmin = isSuperAdmin;
  res.locals.isSinger = isSinger;
  res.locals.currentAdmin = admin;
  res.locals.currentSinger = singer;
}

/** For a page rendered before the usual middleware ran: fills in whatever is missing. */
function ensureViewLocals(req, res) {
  if (!res.locals) return;
  if (res.locals.pwa === undefined) applyBaseLocals(req, res);
  if (res.locals.auth === undefined) applyAuthLocals(req, res);
  if (res.locals.t === undefined) {
    const { applyLanguageLocals, quickLocale } = require("../middleware/language");
    applyLanguageLocals(req, res, quickLocale(req));
  }
  if (res.locals.missingCount === undefined) res.locals.missingCount = 0;
  if (res.locals.pendingReportCount === undefined) res.locals.pendingReportCount = 0;
  if (res.locals.adminNextSession === undefined) res.locals.adminNextSession = null;
}

module.exports = { applyBaseLocals, applyAuthLocals, ensureViewLocals, isAdminPath, ADMIN_PATH_PREFIXES };
