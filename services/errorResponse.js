/**
 * One way to answer with an error (audit P3.7).
 *
 * - A script (fetch or XHR, an /api/ path, a JSON body, or a request that accepts only JSON) gets JSON:
 *   { success: false, error, code? }, so the page can show the message instead of failing on
 *   "Unexpected token <".
 * - A person gets the app's error page (views/error.ejs): what happened, in plain words, and buttons to
 *   try again, go back or go home. A form that could not be sent offers to open its page again (with a
 *   fresh security token).
 * - The raw error message is never shown (it can contain anything); it is logged, with a short reference
 *   that the page shows, so an admin can find it in the logs.
 */
const crypto = require("crypto");
const logger = require("./logger");
const { safeRedirect } = require("./securityHelpers");

// The title and message for each status, in the request's language (locales/*.json: error.<status>.*).
const STATUSES = new Set([400, 401, 403, 404, 413, 429, 500, 503]);

// The phrase function of the request's language. An error answered before the language middleware ran (an expired
// form token) works it out from the request itself (multilingual module).
function phrases(req) {
  if (typeof req.t === "function") return req.t;
  try {
    const { applyLanguageLocals, quickLocale } = require("../middleware/language");
    return applyLanguageLocals(req, { locals: null }, quickLocale(req)).t;
  } catch {
    const i18n = require("./i18n");
    return (key, params) => i18n.t("en", key, params);
  }
}

// A request header (works for any request object, not only Express's).
function header(req, name) {
  if (typeof req.get === "function") return req.get(name);
  return (req.headers || {})[name.toLowerCase()];
}

function wantsJson(req) {
  if (req.xhr) return true;
  const p = String(req.path || "");
  if (p.startsWith("/api/") || p.includes("/api/")) return true;
  const accept = String((req.headers && req.headers.accept) || "");
  if (/json/i.test(accept) && !/text\/html/i.test(accept)) return true;
  if (req.method !== "GET" && req.method !== "HEAD" && typeof req.is === "function" && req.is("application/json")) {
    return true;
  }
  return false;
}

// A path on this site (from a Referer or the request itself), or null.
function sameSitePath(req, value) {
  if (!value || typeof value !== "string") return null;
  let target = value;
  if (!value.startsWith("/")) {
    try {
      const url = new URL(value);
      if (url.host !== header(req, "host")) return null;
      target = url.pathname + url.search;
    } catch {
      return null;
    }
  }
  return safeRedirect(target, null);
}

function isAdminArea(req, res) {
  if (res.locals && res.locals.isAdminPage) return true;
  const p = String(req.path || "");
  return p === "/admin" || p.startsWith("/admin/");
}

/**
 * Answers with an error: JSON for scripts, the error page for people.
 * options: title, message (shown as they are), code (JSON), json (more JSON fields), signIn (show
 * a Sign in button), retryUrl (override the Try again target).
 */
function sendError(req, res, status, options = {}) {
  if (res.headersSent) return undefined;
  const t = phrases(req);
  const known = STATUSES.has(status) ? status : status >= 500 ? 500 : 400;
  const errorTitle = options.title || t(`error.${known}.title`);
  const errorMessage = options.message || t(`error.${known}.message`);
  if (wantsJson(req)) {
    return res.status(status).json({
      success: false,
      error: errorMessage,
      ...(options.code ? { code: options.code } : {}),
      ...(options.json || {})
    });
  }
  const isRead = req.method === "GET" || req.method === "HEAD";
  const back = sameSitePath(req, header(req, "referer"));
  const here = isRead ? sameSitePath(req, req.originalUrl || req.url) : null;
  const retryUrl = options.retryUrl !== undefined ? options.retryUrl : here || back;
  const admin = isAdminArea(req, res);
  const locals = {
    pageTitle: `${errorTitle} | Bhajan Planner`,
    statusCode: status,
    errorTitle,
    errorMessage,
    errorRef: options.ref || null,
    retryUrl,
    retryLabel: isRead ? t("error.tryAgain") : t("error.openAgain"),
    backUrl: back && back !== retryUrl ? back : null,
    homeUrl: admin ? "/admin" : "/",
    signInUrl: options.signIn ? (admin ? "/admin-login" : "/singer/login") : null
  };
  if (admin && req.session && req.session.admin) {
    locals.isAdminPage = true;
  }
  if (typeof res.render !== "function") return res.status(status).send(`${errorTitle}. ${errorMessage}`);
  // An error answered before the usual middleware ran (an expired form token) still gets a whole page.
  try {
    require("./viewLocals").ensureViewLocals(req, res);
  } catch (err) {
    logger.warn({ err }, "Could not prepare the error page's values");
  }
  return res.status(status).render("error", locals, (err, html) => {
    if (err) {
      logger.error({ err }, "The error page could not be rendered");
      res.status(status);
      if (typeof res.type === "function") res.type("text/plain");
      return res.send(`${errorTitle}. ${errorMessage}`);
    }
    return res.send(html);
  });
}

function newRef() {
  return crypto.randomBytes(4).toString("hex");
}

/**
 * A page or action that failed on the server: logs the error with a reference and answers 500.
 * `what` completes "Could not ..." (for example "load the singers").
 */
function serverFailed(req, res, err, what) {
  const ref = newRef();
  logger.error({ err, ref, reqId: req.id, path: req.originalUrl }, `Could not ${what}`);
  return sendError(req, res, 500, {
    title: `Could not ${what}`,
    message: "The problem has been recorded. Try again in a moment; if it keeps happening, tell an admin the reference below.",
    ref,
    json: { ref, error: `Could not ${what}. Try again in a moment (reference ${ref}).` }
  });
}

module.exports = { sendError, serverFailed, wantsJson, sameSitePath, newRef };
