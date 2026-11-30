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

const TEXT = {
  400: ["Something in the request was wrong", "Check what you entered and try again."],
  401: ["Please sign in", "Your session has ended. Sign in again to continue."],
  403: ["Not allowed", "You do not have permission to do this."],
  404: ["Page not found", "This page does not exist, may have moved, or the link is outdated."],
  413: ["Too large", "What you sent is larger than this page accepts."],
  429: ["Too many attempts", "Please wait a little and try again."],
  500: ["Something went wrong", "The problem has been recorded. Try again in a moment."],
  503: ["Busy right now", "The app is busy. Please try again in a moment."]
};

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
  const [defaultTitle, defaultMessage] = TEXT[status] || TEXT[status >= 500 ? 500 : 400];
  const errorTitle = options.title || defaultTitle;
  const errorMessage = options.message || defaultMessage;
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
    retryLabel: isRead ? "Try again" : "Open the page again",
    backUrl: back && back !== retryUrl ? back : null,
    homeUrl: admin ? "/admin" : "/",
    signInUrl: options.signIn ? (admin ? "/admin-login" : "/singer/login") : null
  };
  if (admin && req.session && req.session.admin) {
    locals.isAdminPage = true;
    locals.pageCSS = "admin.css";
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

module.exports = { sendError, serverFailed, wantsJson, sameSitePath, newRef, TEXT };
