// ============================================================
// BHAJAN SCHEDULER - Node.js + Express + SQLite
// Sri Sathya Sai Seva Organisation - Gandhinagar
// Enterprise Single-DOM App Shell v6.0
// ============================================================

// Tests never read the real .env: it holds the live R2, VAPID and Google credentials.
// (node --test sets NODE_TEST_CONTEXT in every test process.)
if (process.env.NODE_ENV !== "test" && !process.env.NODE_TEST_CONTEXT) {
  // quiet: dotenv 17+ prints a line at every start otherwise (the logs are one JSON entry per line)
  require("dotenv").config({ quiet: true });
}
process.env.TZ = process.env.TZ || "Asia/Kolkata";

if (
  process.env.NODE_ENV === "production" &&
  (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)
) {
  console.error(
    "FATAL: In production, SESSION_SECRET environment variable must be set with at least 32 characters."
  );
  process.exit(1);
}
// On Railway, whatever NODE_ENV says (release plan S1.5): never the fallback secret below, which is in the public
// repository, so anyone could sign a session cookie with it.
if (
  (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID) &&
  !process.env.SESSION_SECRET
) {
  console.error("FATAL: SESSION_SECRET is not set on this Railway service.");
  process.exit(1);
}

// Missing on the server (audit P2.14): said loudly at start-up rather than discovered later.
if (process.env.NODE_ENV === "production") {
  if (!process.env.DB_PATH) {
    console.error("[Start-up] DB_PATH is not set: the database is not on the persistent volume and is lost on every deploy.");
  }
  if (!process.env.CSRF_SECRET) {
    console.error("[Start-up] CSRF_SECRET is not set: a secret derived from SESSION_SECRET is used instead.");
  }
}

const express = require("express");
const expressLayouts = require("express-ejs-layouts");
const path = require("path");
const crypto = require("crypto");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const compression = require("compression");
const session = require("express-session");
const SequelizeStore = require("connect-session-sequelize")(session.Store);
const sequelize = require("./config/database");
const logger = require("./services/logger");

const SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

const sessionStore = new SequelizeStore({
  db: sequelize,
  tableName: "Sessions",
  checkExpirationInterval: 15 * 60 * 1000, // Prune expired sessions every 15 min
  expiration: SESSION_MAX_AGE_MS // 90 days persistent devotee & admin session duration
});

// A rolling session was written to the Sessions table on every request, only to move its expiry 90 days ahead
// (audit P4.9): once per 15 minutes per session is enough. Real changes (sign-in, sign-out) save as before.
const SESSION_TOUCH_EVERY_MS = 15 * 60 * 1000;
const lastSessionTouch = new Map();
const touchSession = sessionStore.touch.bind(sessionStore);
sessionStore.touch = (sid, sess, callback) => {
  const now = Date.now();
  if (now - (lastSessionTouch.get(sid) || 0) < SESSION_TOUCH_EVERY_MS) {
    if (typeof callback === "function") callback();
    return undefined;
  }
  lastSessionTouch.set(sid, now);
  return touchSession(sid, sess, callback);
};
const sessionTouchPrune = setInterval(() => {
  const cutoff = Date.now() - SESSION_TOUCH_EVERY_MS;
  for (const [sid, at] of lastSessionTouch) if (at < cutoff) lastSessionTouch.delete(sid);
}, SESSION_TOUCH_EVERY_MS);
if (sessionTouchPrune.unref) sessionTouchPrune.unref();

const sessionStoreReady = sessionStore.sync().catch((err) => {
  logger.error({ err }, "Session store sync failed");
});
if (
  sessionStore._expirationInterval &&
  typeof sessionStore._expirationInterval.unref === "function"
) {
  sessionStore._expirationInterval.unref();
}

const {
  blockCrossSiteWrites,
  generalWriteLimit,
  rateLimit,
  sanitizeInputs
} = require("./middleware/security");
const { doubleCsrfProtection } = require("./middleware/csrfProtection");
const { escapeHtml } = require("./services/securityHelpers");
const { initializeDatabase } = require("./services/databaseInitializer");
const { getMasterCatalog, getSingersCatalog } = require("./services/catalogCache");

// ============================================================
// EXPRESS APP SETUP
// ============================================================

const app = express();
const PORT = process.env.PORT || 5000;

app.use(
  compression({
    filter: (req, res) => {
      if (req.path === "/api/live-stream/audio" || req.path === "/api/live-stream/events") {
        return false;
      }
      return compression.filter(req, res);
    }
  })
);

// Healthcheck endpoint for Railway and deployment monitoring
app.get("/healthz", async (req, res) => {
  try {
    await sequelize.authenticate();
    // Healthy or not, nothing more: memory and uptime told anyone how the server was doing (audit P2.15).
    res.status(200).json({ status: "healthy", database: "connected" });
  } catch (err) {
    logger.error({ err }, "Healthcheck failed");
    res.status(503).json({
      status: "unhealthy",
      timestamp: new Date().toISOString(),
      error: "Database connectivity check failed"
    });
  }
});

// Configure EJS & Layouts
app.use(expressLayouts);
app.set("layout", "layouts/main");
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
// The redesign's icon helper, available in every view: <%- icon("home") %> (services/icons.js).
app.locals.icon = require("./services/icons").icon;
// A deity's colour and emblem (services/deityTone.js): sd-tone-<%= deityTone(b.deity) %>, and a bhajan's tile
// <span class="sd-tile-icon sd-deity sd-deity--<%= deityTone(b.deity) %>"><%- deityEmblem(b.deity) %></span> (R7.2).
{
  const { deityTone, deityKey, deityInitial, DEITY_ART } = require("./services/deityTone");
  const { icon } = require("./services/icons");
  app.locals.deityTone = deityTone;
  app.locals.deityKey = deityKey;
  // A picture the user gave fills its tile, exactly as given (Sai's, R7.2 follow-up); the others are line emblems.
  app.locals.deityEmblem = (deity) => {
    const key = deityKey(deity);
    if (DEITY_ART[key]) return `<img class="sd-icon sd-deity__art" src="${DEITY_ART[key]}" alt="" width="64" height="64" decoding="async">`;
    return icon("deity-" + key);
  };
  // The picture itself, for the bhajan page's shrine (R8): its address, or "" for a deity with a line emblem.
  app.locals.deityArt = (deity) => DEITY_ART[deityKey(deity)] || "";
  app.locals.deityInitial = deityInitial;
  // The app's four tabs: the app shell's tab bar and the admin pages' dock (services/appTabs.js).
  app.locals.appTabs = require("./services/appTabs").APP_TABS;
  // A pitch's key, "5P" -> "G" (linear on any input: audit P2.5).
  app.locals.westernKey = require("./services/helpers").getWesternScale;
}
// Swami's photo on the evening sky (the welcome screen and Home: views/partials/sd-hero-art.ejs), with its alt text
// and a srcset per format; its credits are in public/images/swami/credits.json (services/photoCredits.js).
{
  const photoCredits = require("./services/photoCredits");
  app.locals.swamiHero = {
    ...photoCredits.photo("brindavan"),
    avif: photoCredits.srcset("brindavan", "avif"),
    webp: photoCredits.srcset("brindavan", "webp")
  };
}

app.set("trust proxy", 1);
app.disable("x-powered-by");
// Behind Cloudflare (production), the visitor's own address, before any limit or log reads req.ip (release plan S1.4).
app.use(require("./middleware/clientAddress").useClientAddress);

// Request ID tracking
app.use((req, res, next) => {
  // A caller's own id is kept only when it is a short, plain token (it goes into every log line and
  // back into the response): audit P2.15.
  const given = req.headers["x-request-id"];
  const reqId = typeof given === "string" && /^[\w-]{1,64}$/.test(given) ? given : crypto.randomUUID();
  req.id = reqId;
  res.setHeader("X-Request-Id", reqId);
  res.locals.requestId = reqId;
  next();
});

app.use(
  cookieParser(process.env.SESSION_SECRET || "bhajan-planner-session-secret-gandhinagar-2026")
);

// This site's host for the Content Security Policy (only host-name characters).
function cspHost(req) {
  return String(req.get("host") || "localhost").replace(/[^a-zA-Z0-9.:[\]-]/g, "");
}

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        mediaSrc: ["'self'", "data:", "blob:", "https:"],
        imgSrc: ["'self'", "data:", "https:"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        styleSrcAttr: ["'unsafe-inline'"],
        fontSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "https://accounts.google.com"],
        scriptSrcAttr: ["'unsafe-inline'"],
        // Where pages may connect (audit P2.4): this site, the studio's broadcast socket to this
        // site, the audio bridge on this laptop (its one port) and R2 uploads. "ws:"/"wss:" to any host
        // used to let injected script send data anywhere.
        connectSrc: [
          "'self'",
          (req) => `wss://${cspHost(req)}`,
          ...(process.env.NODE_ENV === "production" ? [] : [(req) => `ws://${cspHost(req)}`]),
          "ws://127.0.0.1:17940",
          "https://*.r2.cloudflarestorage.com",
          "https://accounts.google.com",
          "https://oauth2.googleapis.com"
        ],
        // Google's sign-in button, and YouTube's player for a bhajan's recording (youtube-nocookie.com only).
        frameSrc: ["'self'", "https://accounts.google.com", "https://www.youtube-nocookie.com"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
        upgradeInsecureRequests: process.env.NODE_ENV === "production" ? [] : null
      }
    },
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    crossOriginResourcePolicy: { policy: "cross-origin" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" }
  })
);

app.use((req, res, next) => {
  const isLiveStudio =
    req.path === "/admin/live-stream" || req.path.startsWith("/admin/live-stream/");
  res.setHeader(
    "Permissions-Policy",
    isLiveStudio
      ? "camera=(), microphone=(self), geolocation=(), payment=()"
      : "camera=(), microphone=(), geolocation=(), payment=()"
  );
  next();
});

// The strict script policy (redesign R6.1): no inline script or handler anywhere, scripts only from this site and Google
// sign-in. It is reported, not enforced, on the development site first (services/pwaConfig.js says which site this
// is); a browser sends what it would block to /csp-report, which writes one line to the log. The enforced policy
// above is unchanged until it is switched on.
const { isDevelopmentPwa } = require("./services/pwaConfig");
const STRICT_SCRIPT_POLICY = "script-src 'self' https://accounts.google.com; script-src-attr 'none'; report-uri /csp-report";
app.use((req, res, next) => {
  if (isDevelopmentPwa(req)) res.setHeader("Content-Security-Policy-Report-Only", STRICT_SCRIPT_POLICY);
  next();
});
app.post(
  "/csp-report",
  rateLimit({ windowMs: 15 * 60 * 1000, max: 120, message: "Too many reports." }),
  express.json({ type: ["application/csp-report", "application/json", "application/reports+json"], limit: "16kb" }),
  (req, res) => {
    const body = req.body || {};
    const report = body["csp-report"] || (Array.isArray(body) && body[0] && body[0].body) || body;
    const field = (a, b) => String((report && (report[a] || report[b])) || "").slice(0, 200);
    console.warn(
      `[CSP report-only] ${field("violated-directive", "effectiveDirective")} would block ${field("blocked-uri", "blockedURL")} ` +
        `on ${field("document-uri", "documentURL")} (${field("source-file", "sourceFile")}:${field("line-number", "lineNumber")})`
    );
    res.status(204).end();
  }
);

// An address the app had before shows "We have moved" and nothing else (config/site.js).
app.use(require("./middleware/movedAddress").movedAddress);

// Reject oversized payloads before they can consume server resources. A whole year's Diwali import is several
// hundred KB of JSON: its route reads it after the admin check (audit P2.13; P6.12: past about 360 bhajans the
// import failed with "Unexpected token 'R'").
const DIWALI_IMPORT_CONFIRM_PATH = "/admin/diwali/import/confirm";
const parseJson = express.json({ limit: "100kb" });
app.use(express.urlencoded({ extended: true, limit: "100kb", parameterLimit: 100 }));
app.use((req, res, next) => (req.path === DIWALI_IMPORT_CONFIRM_PATH ? next() : parseJson(req, res, next)));
app.use(sanitizeInputs);
app.use(blockCrossSiteWrites);
app.use((req, res, next) => {
  if (
    req.path.startsWith("/api/activity/") ||
    req.path === "/api/admin/live-stream/r2/presign"
  ) {
    return next();
  }
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    return generalWriteLimit(req, res, next);
  }
  next();
});

// Legacy dev icon alias so stale cached manifests/HTML resolve cleanly
app.get("/images/icons/bhajan-planner-dev-192.png", (req, res) => {
  res.redirect(301, "/images/icons/dev/icon-192x192.png");
});

// Static Files — 7-day browser caching with ETag validation (sw.js always revalidates)
app.use(
  express.static(path.join(__dirname, "public"), {
    maxAge: "7d",
    etag: true,
    setHeaders: (res, filePath) => {
      // Service workers and every PWA manifest variant must be revalidated.
      // In particular, manifest.dev.json must never inherit the 7-day static cache.
      if (
        /(?:^|[\\/])sw\.js$/.test(filePath) ||
        /(?:^|[\\/])manifest(?:\.[a-z0-9_-]+)?\.json$/i.test(filePath)
      ) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
      }
      // Font files carry their version in the name (public/css/sandhya/fonts.css): they never change.
      if (/[\\/]fonts[\\/][^\\/]+\.woff2$/.test(filePath)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      }
    }
  })
);

// The phrases the page scripts use, one small script per language (multilingual module; routes/language.js).
// Served before the session: it is the same for everyone.
const { router: languageRoutes, serveClientScript } = require("./routes/language");
app.get("/i18n/:file", serveClientScript);

// Official Music Sheets PDF Storage
app.use(
  "/sheets",
  express.static(path.join(__dirname, "public", "sheets"), {
    maxAge: "7d",
    etag: true
  })
);

// Scoped Cache-Control & Vary headers (do not blanket-disable caching on read-only views)
const NO_STORE_PREFIXES = [
  "/admin",
  "/admin-login",
  "/forgot-password",
  "/logout",
  "/submit-form",
  "/singer/login",
  "/singer/logout",
  "/api/singer",
  "/api/admin",
  "/api/notifications"
];

// Which build answers: the app shell reloads itself when it was built by another (services/appVersion.js).
const { APP_VERSION } = require("./services/appVersion");
app.use((req, res, next) => {
  res.setHeader("X-App-Version", APP_VERSION);
  res.vary("X-App-Shell");
  res.vary("Sec-Fetch-Dest");

  const p = req.path.toLowerCase();
  const mustNoStore =
    req.method !== "GET" ||
    NO_STORE_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix + "/"));

  if (mustNoStore) {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");
  } else {
    res.set("Cache-Control", "private, no-cache");
  }
  next();
});

// Session Setup with persistent SQLite storage & sliding 90-day renewal
const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || "bhajan-planner-session-secret-gandhinagar-2026",
  store: sessionStore,
  proxy: true,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    // Secure whenever the request came over HTTPS (Railway's proxy says so): not only when NODE_ENV
    // happens to be "production" (audit P2.14).
    secure: "auto",
    sameSite: "lax",
    maxAge: SESSION_MAX_AGE_MS // 90-day persistent session
  }
});
app.use(sessionMiddleware);

// The live-stream broadcaster is the admin's studio page: its WebSocket upgrade must come from this
// site (Origin) with a valid admin session, besides the stream's token (audit P2.18).
function verifyIngestUpgrade(req) {
  return new Promise((resolve) => {
    let sameSite = false;
    try {
      sameSite = Boolean(req.headers.origin) && new URL(req.headers.origin).host === req.headers.host;
    } catch (_) {
      sameSite = false;
    }
    if (!sameSite) return resolve(false);
    // A response stand-in: the session is only read here, never written.
    const res = { getHeader() {}, setHeader() {}, writeHead() {}, end() {}, on() {} };
    sessionMiddleware(req, res, async () => {
      try {
        const { getValidatedAdmin } = require("./middleware/auth");
        resolve(Boolean(req.session && (await getValidatedAdmin(req))));
      } catch (_) {
        resolve(false);
      }
    });
  });
}

app.use(doubleCsrfProtection);

const { trackActivity } = require("./middleware/activityTracker");
app.use(trackActivity);

const { attachSinger } = require("./middleware/singerAuth");
app.use(attachSinger);

const { attachAuthLocals } = require("./middleware/authLocals");
app.use(attachAuthLocals);

// The language the page is answered in: res.locals.t, req.t, <html lang> (multilingual module, middleware/language.js).
const { attachLanguage } = require("./middleware/language");
app.use(attachLanguage);

// A page for a signed-in singer or an admin is personal (redesign R0.8). Who it is for goes with it (X-BP-Who), for
// the service worker's offline store (release plan S5): the singer pages a singer or an admin opens are kept on their
// own phone (an admin's own pages, under /admin, never are), and the store is emptied when someone else (or nobody)
// is signed in there. A person is named by a code from which their id cannot be read back.
const { offlineWho } = require("./services/offlineWho");
app.use((req, res, next) => {
  const session = req.session || {};
  const admin = res.locals.currentAdmin || session.admin || (session.adminUserId ? { id: session.adminUserId } : null);
  if (res.locals.currentSinger || admin) res.setHeader("X-BP-Personal", "1");
  res.setHeader("X-BP-Who", offlineWho({ admin, singer: res.locals.currentSinger }));
  next();
});

const BhajanReport = require("./models/BhajanReport");

const { getCachedMissingCount } = require("./services/helpers");
const { nextSessionCard } = require("./services/nextSession");
const { applyBaseLocals } = require("./services/viewLocals");
const { wantsJson } = require("./services/errorResponse");

let pendingReports = { value: 0, at: 0 };
async function cachedPendingReportCount() {
  if (Date.now() - pendingReports.at < 30000) return pendingReports.value;
  const value = await BhajanReport.count({ where: { status: "pending" } });
  pendingReports = { value, at: Date.now() };
  return value;
}

app.use(async (req, res, next) => {
  // csrfToken, pwa, page, pageCSS, the shell-fragment layout ... (services/viewLocals.js)
  applyBaseLocals(req, res);

  // The sidebar's counts: for whole admin pages only (they were counted for every admin JSON call and form
  // post too), the pending reports kept for 30 s (audit P4.9).
  if (res.locals.isAdminPage && req.session && req.session.admin && req.method === "GET" && !wantsJson(req)) {
    try {
      const [missingCount, pendingReportCount, adminNextSession] = await Promise.all([
        getCachedMissingCount(),
        cachedPendingReportCount(),
        // The sidebar's "Next session" card (redesign R4.1), kept for 30 s.
        nextSessionCard()
      ]);
      res.locals.missingCount = missingCount;
      res.locals.pendingReportCount = pendingReportCount;
      res.locals.adminNextSession = adminNextSession;
    } catch (_) {
      res.locals.missingCount = 0;
      res.locals.pendingReportCount = 0;
      res.locals.adminNextSession = null;
    }
  } else {
    res.locals.missingCount = 0;
    res.locals.pendingReportCount = 0;
    res.locals.adminNextSession = null;
  }
  next();
});

const homeRoutes = require("./routes/home");
const plannerRoutes = require("./routes/planner");
const apiRoutes = require("./routes/api");
const authRoutes = require("./routes/auth");
const adminRoutes = require("./routes/admin");
const masterBankRoutes = require("./routes/masterBank");
const analyticsRoutes = require("./routes/analytics");
const singerRoutes = require("./routes/singer");
const adminUserRoutes = require("./routes/adminUsers");
const notificationRoutes = require("./routes/notifications");
const bulletinRoutes = require("./routes/bulletin");
const diwaliRoutes = require("./routes/diwali");
const reportsRoutes = require("./routes/reports");
const singerHubRoutes = require("./routes/singerHub");
const liveStreamRoutes = require("./routes/liveStream");

// Native Single-DOM App Shell mapping for top-level browser navigation & refresh
const SHELL_TAB_MAP = {
  "/": "home",
  "/submit-form": "singer",
  "/master-bank": "bank",
  "/plan-view": "plan",
  "/database": "plan",
  "/my-hub": "hub",
  "/singer/hub": "hub",
  "/singer/login": "hub",
  "/singers": "hub",
  "/singer-dictionary": "hub",
  "/my-activity": "hub",
  "/about": "hub",
  "/privacy": "hub",
  "/my-reports": "home",
  "/notification-settings": "home"
};

app.use((req, res, next) => {
  if (req.method !== "GET") return next();
  // Tests render pages without the shell, except a test that sets BP_TEST_SHELL=1 to check the shell itself.
  if (process.env.NODE_ENV === "test" && process.env.BP_TEST_SHELL !== "1") return next();

  // Do not wrap fragment fetches, embed requests, or standalone views
  if (
    req.headers["x-app-shell"] === "1" ||
    req.query._fragment === "1" ||
    req.query._embed === "1" ||
    req.query.embed === "1" ||
    req.query.standalone === "1" ||
    req.headers["sec-fetch-dest"] === "iframe" ||
    (Boolean(req.headers["referer"]) && req.headers["referer"].includes("_embed=1"))
  ) {
    return next();
  }

  const cleanPath = req.path.toLowerCase();

  // Admin routes and auth pages render standalone with admin layout
  if (
    cleanPath.startsWith("/admin") ||
    cleanPath === "/admin-login" ||
    cleanPath.startsWith("/forgot-password") ||
    cleanPath === "/logout" ||
    cleanPath === "/singer/logout"
  ) {
    return next();
  }

  const acceptsHtml = req.accepts
    ? req.accepts("html")
    : req.headers.accept && req.headers.accept.includes("text/html");
  if (!acceptsHtml) return next();
  if (req.xhr || req.headers["x-requested-with"] === "XMLHttpRequest") return next();

  let matchedTab = SHELL_TAB_MAP[cleanPath];
  if (!matchedTab) {
    if (cleanPath.startsWith("/bhajan/")) matchedTab = "bank";
    else if (cleanPath.startsWith("/bulletins")) matchedTab = "home";
  }

  if (!matchedTab) return next();

  // For top-level browser visits to shell tab routes:
  // Hook res.render so the route handler executes, compiles data, and renders its view fragment first (SSR).
  // The fragment is injected directly into the active pane of app-shell, delivering instant 0ms FCP and never a blank viewport.
  const originalRender = res.render.bind(res);
  let hasRenderedShell = false;

  res.render = function (view, options, callback) {
    if (hasRenderedShell) {
      return originalRender(view, options, callback);
    }
    hasRenderedShell = true;

    let opts = typeof options === "object" ? Object.assign({}, options) : {};
    let cb = typeof options === "function" ? options : callback;

    const mergedLocals = Object.assign({}, res.locals, opts);
    mergedLocals.layout = "layouts/fragment";
    mergedLocals.isShellFragment = true;
    mergedLocals._embed = true;

    req.app.render(view, mergedLocals, (err, fragmentHtml) => {
      if (err) {
        console.error("[SSR] Failed to render initial fragment for " + view + ":", err.message);
        return originalRender(
          "app-shell",
          {
            layout: false,
            pageTitle: opts.pageTitle || "Bhajan Planner",
            initialTab: matchedTab,
            initialRoute: req.originalUrl,
            currentAdmin: req.session?.admin || null,
            currentSinger: req.session?.singer || null,
            initialFragmentHtml: "",
            initialPageCss: opts.pageCSS || "",
            pwa: res.locals.pwa,
            isDevelopmentPwa: res.locals.isDevelopmentPwa
          },
          cb
        );
      }

      let finalFragment = fragmentHtml;
      if (!finalFragment.includes("shell-fragment-root")) {
        const pageTitle = escapeHtml(opts.pageTitle || res.locals.pageTitle || "Bhajan Planner");
        const pageCSS = escapeHtml(opts.pageCSS || res.locals.pageCSS || "");
        const pageId = escapeHtml(opts.page || res.locals.page || "");
        const csrfToken = escapeHtml(res.locals.csrfToken || "");
        finalFragment = `<div class="shell-fragment-root" data-page-title="${pageTitle}" data-page-css="${pageCSS}" data-page-id="${pageId}" data-csrf-token="${csrfToken}">${finalFragment}</div>`;
      }

      return originalRender(
        "app-shell",
        {
          layout: false,
          pageTitle: opts.pageTitle || "Bhajan Planner",
          initialTab: matchedTab,
          initialRoute: req.originalUrl,
          currentAdmin: req.session?.admin || null,
          currentSinger: req.session?.singer || null,
          initialFragmentHtml: finalFragment,
          initialPageCss: opts.pageCSS || "",
          pwa: res.locals.pwa,
          isDevelopmentPwa: res.locals.isDevelopmentPwa
        },
        cb
      );
    });
  };

  return next();
});

app.use("/", homeRoutes);
app.use("/", plannerRoutes);
app.use("/", masterBankRoutes);
app.use("/", apiRoutes);
app.use("/", authRoutes);
app.use("/", adminRoutes);
app.use("/", analyticsRoutes);
app.use("/", singerRoutes);
app.use("/", adminUserRoutes);
app.use("/", notificationRoutes);
app.use("/", bulletinRoutes);
app.use("/", diwaliRoutes);
app.use("/", reportsRoutes);
app.use("/", singerHubRoutes);
app.use("/", liveStreamRoutes);
app.use("/", languageRoutes);

// Errors: JSON for scripts, the app's error page for people (services/errorResponse.js, audit P3.7).
const { sendError, newRef } = require("./services/errorResponse");
// The answers below speak the request's language (multilingual module L5; English on the admin pages).
const { say } = require("./services/i18n");

// 404 Not Found Handler
app.use((req, res) => {
  sendError(req, res, 404, { code: "not_found", json: { error: say(req, "srv.notFound") } });
});

// CSRF token error handler
app.use((error, req, res, next) => {
  if (error && (error.code === "EBADCSRFTOKEN" || error.message === "invalid csrf token")) {
    return sendError(req, res, 403, {
      title: say(req, "srv.expired.title"),
      message: say(req, "srv.expired.text"),
      code: "csrf_expired",
      json: { error: say(req, "srv.expired.json") }
    });
  }
  next(error);
});

// Global 500 error handler
app.use((error, req, res, _next) => { // four arguments: that is how Express knows an error handler
  if (error?.type === "entity.too.large") {
    return sendError(req, res, 413, {
      code: "too_large",
      message: say(req, "srv.tooLarge")
    });
  }
  if (error?.type === "entity.parse.failed") {
    // A body that is not valid JSON is the client's mistake, not a server error.
    return sendError(req, res, 400, { code: "bad_json", message: say(req, "srv.badJson") });
  }
  if (error?.name === "MulterError") {
    const tooBig = error.code === "LIMIT_FILE_SIZE";
    return sendError(req, res, tooBig ? 413 : 400, {
      code: tooBig ? "file_too_large" : "bad_upload",
      message: tooBig
        ? "The file is too large for this upload."
        : "The upload could not be read. Choose the file again and send it once more."
    });
  }
  const ref = newRef();
  logger.error({ reqId: req.id || "NO-REQ-ID", ref, err: error }, "Unhandled request error");
  return sendError(req, res, 500, {
    ref,
    message: say(req, "srv.failed.text"),
    json: { ref, error: say(req, "srv.failed.json", { ref }) }
  });
});

// ============================================================
// CRASH RESILIENCE & GRACEFUL SHUTDOWN
// ============================================================

let serverInstance = null;
let isShuttingDown = false;

async function closeDatabaseCleanly() {
  try {
    await sequelize.query("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch (chkErr) {
    logger.warn({ err: chkErr }, "WAL checkpoint warning during shutdown");
  }
  await sequelize.close();
}

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info({ signal }, `Received ${signal}. Initiating graceful shutdown...`);

  try {
    const { stopSessionScheduler } = require("./services/sessionScheduler");
    stopSessionScheduler();
  } catch (_) {}

  try {
    const { shutdownLiveStream } = require("./services/liveStreamService");
    shutdownLiveStream();
  } catch (_) {}

  try {
    const { flushActivityBuffer } = require("./middleware/activityTracker");
    await flushActivityBuffer();
  } catch (err) {
    logger.error({ err }, "Error flushing activity buffer during shutdown");
  }

  // Pushes still queued (services/pushQueue.js) get a few seconds to go out.
  try {
    const { whenIdle } = require("./services/pushQueue");
    await Promise.race([whenIdle(), new Promise((resolve) => setTimeout(resolve, 4000).unref())]);
  } catch {
    // the shutdown goes on
  }

  // Railway sends SIGKILL 15 s after SIGTERM (railway.json drainingSeconds; its default is 0 s, which
  // cut every shutdown short): finish or give up before that.
  const forceExitTimer = setTimeout(() => {
    logger.error("Graceful shutdown timed out after 12s. Forcefully terminating.");
    process.exit(1);
  }, 12000);
  if (forceExitTimer.unref) forceExitTimer.unref();

  if (serverInstance) {
    if (typeof serverInstance.closeIdleConnections === "function") {
      serverInstance.closeIdleConnections();
    }
    const drainTimer = setTimeout(() => {
      if (serverInstance && typeof serverInstance.closeAllConnections === "function") {
        serverInstance.closeAllConnections();
      }
    }, 5000);
    if (drainTimer.unref) drainTimer.unref();

    serverInstance.close(async () => {
      clearTimeout(drainTimer);
      logger.info("HTTP server closed. Checkpointing & closing database connection pool...");
      try {
        await closeDatabaseCleanly();
        logger.info("Database pool closed. Shutdown complete.");
        process.exit(0);
      } catch (dbErr) {
        logger.error({ err: dbErr }, "Error closing database connection pool during shutdown");
        process.exit(1);
      }
    });
  } else {
    try {
      await closeDatabaseCleanly();
    } catch (_) {}
    process.exit(0);
  }
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// A promise nobody caught is logged and the app keeps running: it says nothing about the state of the
// rest of the process, and exiting took the whole site down for a mistake in one request (audit P3.1).
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection (the app keeps running)");
});

// An uncaught exception can leave anything half done, so the process still exits (Railway starts it
// again: restartPolicyType ALWAYS in railway.json). First: the reason with its stack in the log, a crash
// note the next start reports (services/crashReport.js), and the buffered activity rows saved, for at
// most 3 seconds.
let fatalInProgress = false;
async function fatalExit(kind, err) {
  process.exitCode = 1;
  if (fatalInProgress) process.exit(1); // a second fatal error while going down
  fatalInProgress = true;
  try {
    logger.fatal({ err, kind }, kind === "start-up" ? "Server start-up failed" : "Uncaught exception: the app exits and restarts");
  } catch {
    // nothing more to do while exiting
  }
  require("./services/crashReport").writeCrashNote(kind, err);
  setTimeout(() => process.exit(1), 3000);
  try {
    const { flushActivityBuffer } = require("./middleware/activityTracker");
    await flushActivityBuffer();
  } catch {
    // nothing more to do while exiting
  }
  process.exit(1);
}

process.on("uncaughtException", (error) => {
  fatalExit("uncaught exception", error);
});

// ============================================================
// START SERVER
// ============================================================
async function startServer() {
  try {
    await initializeDatabase();
    // The admins' corrections of the app's phrases, over the shipped text (multilingual module L6).
    await require("./services/uiTranslations")
      .loadIntoMemory()
      .catch((err) => logger.error({ err }, "Could not load the phrase corrections"));
    await sessionStoreReady;
    // Says once, in the log and the audit log, why the previous run ended (if it crashed).
    await require("./services/crashReport").reportPreviousCrash(logger);
    // Warm in-memory catalog caches right after DB init so first request is 0ms
    await Promise.allSettled([getMasterCatalog(), getSingersCatalog()]);

    return new Promise((resolve, reject) => {
      serverInstance = app.listen(PORT, () => {
        const { attachLiveStreamWebSocket } = require("./services/liveStreamService");
        attachLiveStreamWebSocket(serverInstance, { verifyUpgrade: verifyIngestUpgrade });
        logger.info(`🕉️ Sai Ram! Bhajan Scheduler running on port ${PORT}`);
        console.log(`🕉️ Sai Ram! Bhajan Scheduler is running on http://localhost:${PORT}`);
        resolve(serverInstance);
      });
      serverInstance.on("error", reject);
    });
  } catch (error) {
    console.error("❌ Server startup failed:", error);
    await fatalExit("start-up", error);
  }
}

if (require.main === module) {
  startServer();
}

module.exports = {
  app,
  startServer,
  gracefulShutdown,
  sessionStore,
  verifyIngestUpgrade,
  fatalExit,
  __resetAdminCounts: () => {
    pendingReports = { value: 0, at: 0 };
  }
};
