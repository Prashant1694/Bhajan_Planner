const crypto = require("crypto");
const { doubleCsrf } = require("csrf-csrf");

const CSRF_COOKIE_NAME = "ps_csrf";
const CSRF_UID_COOKIE_NAME = "ps_csrf_uid";

// Cookies are Secure wherever the site is served over HTTPS: in production and on Railway (the dev
// service included), whatever NODE_ENV says (audit P2.14).
const HTTPS_HOST =
  process.env.NODE_ENV === "production" ||
  Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PUBLIC_DOMAIN);

// Its own secret when CSRF_SECRET is set; otherwise one derived from SESSION_SECRET (not the session
// secret itself), so neither secret can stand in for the other.
const CSRF_SECRET = process.env.CSRF_SECRET
  ? process.env.CSRF_SECRET
  : process.env.SESSION_SECRET
    ? crypto.createHmac("sha256", process.env.SESSION_SECRET).update("bhajan-planner csrf").digest("hex")
    : "development-fallback-csrf-secret-minimum-32-characters-required";
if (process.env.NODE_ENV === "production" && !process.env.CSRF_SECRET) {
  console.warn("[Security] CSRF_SECRET is not set: using a secret derived from SESSION_SECRET. Set CSRF_SECRET on the server.");
}

/**
 * Ensures every browser client has a stable, httpOnly CSRF identifier cookie.
 * Decouples CSRF token validity from `req.session.id` so:
 *  1) `req.session.regenerate()` during Singer/Admin login never invalidates
 *     CSRF tokens across open tabs/panes.
 *  2) Anonymous GET requests do not need to write empty rows to SQLite's Sessions table.
 */
function ensureCsrfUid(req, res, next) {
  req.cookies = req.cookies || {};
  let uid = req.cookies[CSRF_UID_COOKIE_NAME];
  if (!uid || typeof uid !== "string" || uid.length < 16) {
    uid = crypto.randomBytes(16).toString("hex");
    req.cookies[CSRF_UID_COOKIE_NAME] = uid;
    res.cookie(CSRF_UID_COOKIE_NAME, uid, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: HTTPS_HOST,
      maxAge: 90 * 24 * 60 * 60 * 1000
    });
  }
  next();
}

const { doubleCsrfProtection: rawDoubleCsrfProtection, generateCsrfToken, invalidCsrfTokenError } =
  doubleCsrf({
    getSecret: () => CSRF_SECRET,
    getSessionIdentifier: (req) => {
      return (
        (req.cookies && req.cookies[CSRF_UID_COOKIE_NAME]) ||
        (req.session && req.session.id) ||
        req.ip ||
        "anonymous-session"
      );
    },
    cookieName: CSRF_COOKIE_NAME,
    cookieOptions: {
      sameSite: "lax",
      path: "/",
      secure: HTTPS_HOST,
      httpOnly: true
    },
    size: 32,
    ignoredMethods: ["GET", "HEAD", "OPTIONS"],
    // A header or the form body only: a token in the address ends up in logs, history and Referer.
    getCsrfTokenFromRequest: (req) => {
      return req.headers["x-csrf-token"] || req.headers["x-xsrf-token"] || (req.body && req.body._csrf);
    },
    skipCsrfProtection: (req) => {
      return (
        req.path === "/auth/google" ||
        req.path === "/auth/google/recovery" ||
        req.path === "/api/notifications/mark-read" ||
        req.path === "/api/notifications/mark-all-read" ||
        req.path === "/api/activity/offline"
      );
    }
  });

function doubleCsrfProtection(req, res, next) {
  ensureCsrfUid(req, res, () => rawDoubleCsrfProtection(req, res, next));
}

module.exports = {
  doubleCsrfProtection,
  generateToken: generateCsrfToken,
  invalidCsrfTokenError,
  CSRF_COOKIE_NAME,
  CSRF_UID_COOKIE_NAME
};
