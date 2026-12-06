// (The security headers and Content Security Policy are set by helmet in app.js.)
const { sendError } = require("../services/errorResponse");
const i18n = require("../services/i18n");

/**
 * Memory-safe rate limiter with periodic cleanup.
 *
 * A mandir's singers share one Wi-Fi (one public address), and phones on mobile data share carrier
 * addresses, so limits are not simply "per address" (audit P2.13): sign-in limits count failures only
 * and are kept per address and name, a device's own polling is counted per device, submissions per
 * signed-in singer, and an IPv6 address counts as its /64 (one home or phone, not one of billions).
 */

// The client's address as limits see it: an IPv4-mapped IPv6 address as IPv4, IPv6 by its /64.
function ipKey(req) {
  let ip = String((req && (req.ip || (req.socket && req.socket.remoteAddress))) || "unknown");
  if (ip.startsWith("::ffff:") && ip.includes(".")) ip = ip.slice(7);
  if (!ip.includes(":")) return ip;
  const head = ip.split("%")[0].toLowerCase();
  const [left, right = ""] = head.split("::");
  const l = left ? left.split(":") : [];
  const r = right ? right.split(":") : [];
  const groups = head.includes("::") ? [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill("0"), ...r] : l;
  return `${groups.slice(0, 4).map((g) => g || "0").join(":")}::/64`;
}

// One device: the visitor cookie the server set on it (a cookie it does not send just counts as the address).
function deviceRateKey(req) {
  const vid = req.cookies && req.cookies.bp_vid;
  return /^sess_[a-f0-9]{16}$/.test(String(vid || "")) ? `${ipKey(req)}|${vid}` : ipKey(req);
}

function adminRateKey(req) {
  const s = req.session || {};
  const adminId = s.adminUserId || (s.admin && s.admin.id);
  return adminId ? `admin:${adminId}` : ipKey(req);
}

function singerOrIpKey(req) {
  const singerId = req.session && req.session.singer && req.session.singer.id;
  return singerId ? `singer:${singerId}` : deviceRateKey(req);
}

// Sign-in limits give the slot back for a success (or an answer the handler marks as not a guess, such as
// "this name has no PIN yet"): a successful sign-in is no reason to slow anyone.
const succeeded = (req, res) => res.statusCode < 400 || (res.locals && res.locals.rateLimitRefund === true);

// Every request takes its slot when it arrives, so a burst of parallel requests is counted at once (a
// count made only when answers went out let all of them through); `refundIf` gives the slot back.
function rateLimit({ windowMs, max, message, keyGenerator, refundIf }) {
  const hits = new Map();

  // Prune expired records every 5 minutes to prevent memory leaks
  const timer = setInterval(
    () => {
      const now = Date.now();
      for (const [k, v] of hits.entries()) {
        if (now - v.startedAt > windowMs) {
          hits.delete(k);
        }
      }
    },
    5 * 60 * 1000
  );
  if (timer.unref) timer.unref();

  const recordFor = (key, now) => {
    let record = hits.get(key);
    if (!record || now - record.startedAt > windowMs) {
      record = { startedAt: now, count: 0 };
      hits.set(key, record);
    }
    return record;
  };

  return (req, res, next) => {
    const key = keyGenerator ? keyGenerator(req) : ipKey(req);
    const now = Date.now();
    const record = recordFor(key, now);

    if (record.count >= max) {
      const retryAfter = Math.ceil((windowMs - (now - record.startedAt)) / 1000);
      res.setHeader("Retry-After", retryAfter);
      const minutes = Math.max(1, Math.ceil(retryAfter / 60));
      // A message that is a key (srv.limit.*) is said in the request's language; the admin limits' English as it is.
      const say = i18n.tFor(req);
      const errMsg = !message ? say("srv.limit.default") : message.startsWith("srv.limit.") ? say(message) : message;
      return sendError(req, res, 429, {
        title: say("error.429.title"),
        message: `${errMsg} ${say("srv.limit.again", { count: minutes, n: minutes })}`,
        code: "rate_limited",
        retryUrl: null,
        json: { error: errMsg, retryAfterSeconds: retryAfter }
      });
    }
    record.count += 1;
    if (refundIf) {
      res.on("finish", () => {
        if (refundIf(req, res) && hits.get(key) === record) record.count = Math.max(0, record.count - 1);
      });
    }
    next();
  };
}

function crossSiteBlocked(req, res, reason) {
  const say = i18n.tFor(req);
  return sendError(req, res, 403, {
    title: say("srv.crossSite.title"),
    message: say("srv.crossSite.text"),
    code: "cross_site",
    json: { error: reason }
  });
}

/**
 * Cross-Site Write Protection (defense-in-depth on state changes)
 */
function blockCrossSiteWrites(req, res, next) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const fetchSite = req.get("sec-fetch-site");
  if (fetchSite === "cross-site") return crossSiteBlocked(req, res, "Cross-site request blocked.");
  const origin = req.get("origin");
  if (origin) {
    const host = req.get("host");
    try {
      const originUrl = new URL(origin);
      if (originUrl.host.toLowerCase() !== host.toLowerCase()) {
        return crossSiteBlocked(req, res, "Invalid request origin.");
      }
    } catch (_) {
      return crossSiteBlocked(req, res, "Malformed request origin.");
    }
  }
  next();
}

/**
 * Deep Prototype Pollution and Null Byte Sanitizer
 */
function sanitizeInputs(req, res, next) {
  function clean(obj) {
    if (!obj || typeof obj !== "object") return;
    for (const key of Object.keys(obj)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        delete obj[key];
        continue;
      }
      if (typeof obj[key] === "string") {
        // Strip dangerous null bytes
        obj[key] = obj[key].replace(/\0/g, "");
      } else if (typeof obj[key] === "object") {
        clean(obj[key]);
      }
    }
  }

  if (req.body) clean(req.body);
  if (req.query) clean(req.query);
  if (req.params) clean(req.params);
  next();
}

// Both limits in turn (a per-device one and a looser per-address one, say).
function both(first, second) {
  return (req, res, next) => first(req, res, (err) => (err ? next(err) : second(req, res, next)));
}

const MIN15 = 15 * 60 * 1000;

module.exports = {
  ipKey,
  rateLimit,
  blockCrossSiteWrites,
  sanitizeInputs,
  generalWriteLimit: rateLimit({ windowMs: MIN15, max: 1500 }),
  // Admin sign-in: failed attempts only, per address.
  authLimit: rateLimit({
    windowMs: MIN15,
    max: 20,
    message: "Too many sign-in attempts. Please wait 15 minutes.",
    refundIf: succeeded
  }),
  // Singer sign-in: failed attempts only, per address and name (the id as the handler reads it), and a
  // looser cap per address (one Wi-Fi can carry the whole samiti). The names themselves pause after
  // repeated mistakes (P2.6).
  singerLoginLimit: both(
    rateLimit({
      windowMs: MIN15,
      max: 10,
      message: "srv.limit.pin",
      refundIf: succeeded,
      keyGenerator: (req) => `${ipKey(req)}|${parseInt(req.body && req.body.singer_id, 10) || 0}`
    }),
    rateLimit({
      windowMs: MIN15,
      max: 60,
      message: "srv.limit.pinNetwork",
      refundIf: succeeded
    })
  ),
  // "Forgot your PIN? Ask for a new one" on the sign-in page (release plan S7c): a few an hour per address (the
  // controller also keeps one request a day per name).
  pinResetAskLimit: rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 6,
    message: "srv.limit.pinReset"
  }),
  singerPinChangeLimit: rateLimit({
    windowMs: MIN15,
    max: 10,
    message: "srv.limit.pinChange",
    keyGenerator: singerOrIpKey
  }),
  reportSubmitLimit: both(
    rateLimit({
      windowMs: 30 * 60 * 1000,
      max: 25,
      message: "srv.limit.reports",
      keyGenerator: deviceRateKey
    }),
    rateLimit({ windowMs: 30 * 60 * 1000, max: 250, message: "srv.limit.reportsNetwork" })
  ),
  ticketRateLimit: both(
    rateLimit({
      windowMs: MIN15,
      max: 60,
      message: "srv.limit.tickets",
      keyGenerator: deviceRateKey
    }),
    rateLimit({ windowMs: MIN15, max: 900, message: "srv.limit.ticketsNetwork" })
  ),
  bhajanSubmitLimit: rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 30,
    message: "srv.limit.marks",
    keyGenerator: singerOrIpKey
  }),
  recoveryLimit: rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 15,
    message: "Too many recovery attempts. Please wait before trying again."
  }),
  activityLimit: rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 60,
    message: "srv.limit.activity",
    keyGenerator: deviceRateKey
  }),
  // Pages that cost real work to build (audit P2.13): per address, with room for a full hall.
  heavyPageLimit: rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 300,
    message: "srv.limit.page"
  }),
  // The submit form checks a bhajan's cooldown as the singer types: counted per device, with a looser
  // cap for the whole network.
  cooldownCheckLimit: both(
    rateLimit({ windowMs: 5 * 60 * 1000, max: 300, message: "srv.limit.checks", keyGenerator: deviceRateKey }),
    rateLimit({ windowMs: 5 * 60 * 1000, max: 3000, message: "srv.limit.checksNetwork" })
  ),
  planPdfLimit: rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 60,
    message: "srv.limit.pdf"
  }),
  // Cloudflare uploads (admin only, keyed by admin session). A 2-hour 24-bit stereo WAV master is about
  // 250 multipart parts, each needing one presigned URL, so presign has its own generous budget and is
  // exempt from the general write limit; the other upload calls happen a few times per publish.
  r2PresignLimit: rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 3000,
    message: "Too many upload URL requests. Wait a few minutes and retry the upload.",
    keyGenerator: adminRateKey
  }),
  r2UploadLimit: rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    message: "Too many upload requests. Wait a few minutes and try again.",
    keyGenerator: adminRateKey
  }),
  // A test push goes to the asking device only (audit P2.12); a few per address are plenty.
  testPushLimit: rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: "srv.limit.testPush"
  }),
  // Downloading a backup asks for the password again (audit P2.11): a few tries per admin.
  backupDownloadLimit: rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: "Too many backup download attempts. Please wait 15 minutes.",
    keyGenerator: adminRateKey
  })
};
