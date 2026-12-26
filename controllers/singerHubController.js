const bcrypt = require("bcrypt");
const { Op, fn, col, where: sequelizeWhere } = require("sequelize");
const Singer = require("../models/Singer");
const BhajanSubmission = require("../models/BhajanSubmission");
const BhajanReport = require("../models/BhajanReport");
const MasterBhajan = require("../models/MasterBhajan");
const SingerBookmark = require("../models/SingerBookmark");
const AdminUser = require("../models/AdminUser");
const SessionAudio = require("../models/SessionAudio");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
const { NINETY_DAYS_MS, resolveSingerForAdmin } = require("../middleware/singerAuth");
const { getLocalDateStr, cleanScale } = require("../services/helpers");
const { changeableIds } = require("../services/myEntries");
const { safeRedirect, DUMMY_BCRYPT_HASH } = require("../services/securityHelpers");
const { isValidCalendarDate } = require("../services/validators");
const { recordAudit } = require("../services/auditLog");
const {
  getMasterCatalog,
  getSingersCatalog,
  invalidateSingerCache
} = require("../services/catalogCache");

const PinRules = require("../services/singerPinService");
const i18n = require("../services/i18n");
const { serverFailed } = require("../services/errorResponse");

// The fields to save, and the answer to give, after a failed PIN (or setup code) attempt. Called inside
// PinRules.withSingerLock with a row read inside it, so parallel attempts cannot overwrite the count.
// t: the phrase function of the request's language (req.t, multilingual module).
async function recordFailedAttempt(singer, now, trustToken, t) {
  const upd = PinRules.failureUpdate(singer, now, { underAttack: PinRules.underAttack(now) });
  PinRules.noteGlobalFailure(now);
  await singer.update({
    failed_attempts: upd.failed_attempts,
    pin_failed_at: upd.pin_failed_at,
    locked_until: upd.locked_until,
    trusted_device_hash: PinRules.trustedAfterFailure(singer.trusted_device_hash, trustToken)
  });
  if (upd.lockMinutes) {
    return { status: 429, note: " " + t("signin.err.pausedNow", { minutes: upd.lockMinutes }) };
  }
  return { status: 403, note: upd.remaining ? " " + t("signin.err.attemptsLeft", { count: upd.remaining }) : "" };
}

// A singer whose account has no language yet takes the one this device chose (multilingual module): their other
// phones and their notifications then follow it. A language already on the account is left as it is.
async function adoptDeviceLanguage(req, singer) {
  try {
    const chosen = i18n.normalizeLocale(req.cookies && req.cookies[i18n.COOKIE_NAME]);
    if (!chosen || i18n.normalizeLocale(singer.preferred_language)) return;
    await Singer.update({ preferred_language: chosen }, { where: { id: singer.id } });
    invalidateSingerCache();
  } catch (err) {
    console.error("[language] could not keep the device's language on the account:", err.message);
  }
}

function pausedAnswer(lockedMs, t) {
  const mins = Math.ceil(lockedMs / 60000);
  return {
    status: 429,
    body: { error: t("signin.err.paused", { count: mins }) }
  };
}

// The device's own trust token (audit P2.6): kept in a cookie of its own, renewed at every sign-in.
function readTrustToken(req) {
  const token = req.cookies && req.cookies[PinRules.TRUST_COOKIE];
  return PinRules.validTrustToken(token) ? token : null;
}

function setTrustCookie(req, res, token) {
  res.cookie(PinRules.TRUST_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: Boolean(req.secure) || process.env.NODE_ENV === "production",
    maxAge: PinRules.TRUST_COOKIE_MAX_AGE_MS
  });
}

/**
 * Show the devotee login page
 */
exports.showLoginPage = async (req, res) => {
  try {
    // Signed in already (Back, a bookmark, a link from before the sign-in): never the PIN again. A whole page goes where
    // the sign-in was to lead; the app's own load is My Hub's tab, so it gets My Hub.
    if (req.session && req.session.singer) {
      const wanted = safeRedirect(req.query.redirect, "/my-hub");
      const inApp = req.get("X-App-Shell") === "1";
      return res.redirect(inApp || /^\/singer\/log(in|out)\b/i.test(wanted) ? "/my-hub" : wanted);
    }

    // Which names have a PIN is not shown (audit P2.6): the page always asks for the PIN. A singer the coordinators
    // marked as not singing these days is not listed (release plan S8a).
    const singers = await Singer.findAll({
      where: { is_active: true },
      order: [["name", "ASC"]],
      attributes: ["id", "name", "gender"],
      raw: true
    });

    const redirectUrl = safeRedirect(req.query.redirect, "/submit-form");
    const isExpired = req.query.expired === "true";

    res.render("singer-login", {
      pageTitle: req.t ? req.t("common.signIn") : "Sign in",
      singers: singers.map((s) => ({
        id: s.id,
        name: s.name,
        gender: s.gender
      })),
      redirectUrl,
      isExpired,
      pageCSS: null
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Error loading singer login page:`, error);
    serverFailed(req, res, error, "load the sign-in page");
  }
};

/**
 * Check if selected singer already has a PIN
 */
exports.checkSingerPinStatus = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) {
      return res.status(400).json({ error: i18n.say(req, "srv.singer.badId") });
    }
    const singer = await Singer.findByPk(id);
    if (!singer) {
      return res.status(404).json({ error: i18n.say(req, "srv.singer.notFound") });
    }
    // (Whether the name has a PIN is no longer public: audit P2.6.)
    res.json({
      name: singer.name,
      gender: singer.gender
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] checkSingerPinStatus error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.hub.pinStatusFailed") });
  }
};

/**
 * Singer sign-in (audit P2.6):
 * - with a PIN: the PIN, with a growing pause after repeated mistakes (not on the singer's own device);
 * - without a PIN yet: the one-time setup code a coordinator gave the singer, and a new PIN that is not
 *   too easy to guess. (Anyone could once claim a name that had no PIN by choosing one.)
 */
exports.login = async (req, res) => {
  const t = req.t || ((key, params) => i18n.t("en", key, params));
  try {
    const { singer_id, pin, confirm_pin, setup_code, redirect } = req.body;

    if (!singer_id) {
      return res.status(400).json({ error: t("signin.err.noName") });
    }

    const numericSingerId = parseInt(singer_id, 10);
    if (isNaN(numericSingerId) || numericSingerId <= 0) {
      return res.status(400).json({ error: t("signin.err.badName") });
    }

    const cleanPin = (pin || "").toString().trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ error: t("signin.err.badPin") });
    }

    // One attempt at a time per name: the row is read, checked and written inside the queue.
    const trustToken = readTrustToken(req) || PinRules.newTrustToken();
    const outcome = await PinRules.withSingerLock(numericSingerId, async () => {
      const singer = await Singer.scope("withSecrets").findByPk(numericSingerId);
      if (!singer) {
        await bcrypt.compare(cleanPin, DUMMY_BCRYPT_HASH);
        return { status: 404, body: { error: t("signin.err.notFound") } };
      }

      const now = Date.now();
      const lockedMs = PinRules.lockedForMs(singer, now);
      if (lockedMs && !PinRules.isTrustedDevice(singer, trustToken)) return pausedAnswer(lockedMs, t);

      if (!singer.pin) {
        if (!setup_code) {
          // How a first sign-in starts: not counted against the network (a hall of new singers).
          res.locals.rateLimitRefund = true;
          return {
            status: 403,
            body: {
              error: t("signin.err.noPin"),
              needsSetupCode: true
            }
          };
        }
        if (!PinRules.setupCodeMatches(singer, setup_code, now)) {
          const failed = await recordFailedAttempt(singer, now, trustToken, t);
          return {
            status: failed.status,
            body: {
              error: t("signin.err.badCode") + failed.note,
              needsSetupCode: true
            }
          };
        }
        if (confirm_pin === undefined || String(confirm_pin).trim() !== cleanPin) {
          return { status: 400, body: { error: t("signin.err.mismatch") } };
        }
        if (PinRules.isWeakPin(cleanPin)) {
          return { status: 400, body: { error: t("signin.err.weakPin") } };
        }
        const hashedPin = await bcrypt.hash(cleanPin, 10);
        await singer.update({
          pin: hashedPin,
          pin_set_at: new Date(now),
          pin_version: (Number(singer.pin_version) || 0) + 1,
          setup_code_hash: null,
          setup_code_expires_at: null,
          failed_attempts: 0,
          pin_failed_at: null,
          locked_until: null,
          last_login_at: new Date(now),
          trusted_device_hash: PinRules.trustedAfterSuccess(null, trustToken)
        });
        invalidateSingerCache();
        return { singer, isFirstPinSetup: true };
      }

      const isMatch = await bcrypt.compare(cleanPin, singer.pin);
      if (!isMatch) {
        const failed = await recordFailedAttempt(singer, now, trustToken, t);
        return { status: failed.status, body: { error: t("signin.err.wrongPin", { name: singer.name }) + failed.note } };
      }
      await singer.update({
        failed_attempts: 0,
        pin_failed_at: null,
        locked_until: null,
        last_login_at: new Date(now),
        trusted_device_hash: PinRules.trustedAfterSuccess(singer.trusted_device_hash, trustToken)
      });
      return { singer, isFirstPinSetup: false };
    });
    if (!outcome.singer) return res.status(outcome.status).json(outcome.body);
    const { singer, isFirstPinSetup } = outcome;
    setTrustCookie(req, res, trustToken);
    await adoptDeviceLanguage(req, singer);

    const existingVisitorId = req.session?.visitorId;
    const existingPushDevices = req.session?.pushDevices; // devices this browser registered (audit P2.12)
    const existingAdmin = req.session?.admin;
    const existingAdminUserId = req.session?.adminUserId;
    const existingAdminLastActive = req.session?.adminLastActive;
    const existingAdminSignedInAt = req.session?.adminSignedInAt;
    const validatedRedirect = safeRedirect(redirect, "/submit-form");

    req.session.regenerate((err) => {
      if (err) {
        console.error(`[Req ${req.id || ""}] Session regeneration failed:`, err);
        return res.status(500).json({ error: t("signin.err.failed") });
      }

      if (existingVisitorId) req.session.visitorId = existingVisitorId;
      if (Array.isArray(existingPushDevices)) req.session.pushDevices = existingPushDevices;
      if (existingAdmin) req.session.admin = existingAdmin;
      if (existingAdminUserId) req.session.adminUserId = existingAdminUserId;
      if (existingAdminLastActive) req.session.adminLastActive = existingAdminLastActive;
      if (existingAdminSignedInAt) req.session.adminSignedInAt = existingAdminSignedInAt;

      const now = Date.now();
      req.session.singer = {
        id: singer.id,
        name: singer.name,
        gender: singer.gender,
        preferred_scale: singer.preferred_scale || null,
        pinVersion: Number(singer.pin_version) || 0, // a changed or reset PIN ends this session
        pinVerifiedAt: now,
        lastSyncedAt: now
      };
      // (An admin's account is no longer linked to whichever singer they sign in as: the link is
      // chosen on the admin's own page.)

      req.session.save(() => {
        res.json({
          success: true,
          createdPin: isFirstPinSetup,
          redirect: validatedRedirect,
          singer: req.session.singer,
          showIntro: isFirstPinSetup
        });
      });
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Singer login error:`, error);
    res.status(500).json({ error: t("signin.err.authFailed") });
  }
};

/**
 * Render the full devotee hub (dashboard) with parallelized queries
 */
exports.showHubPage = async (req, res) => {
  try {
    const singerSession = req.session.singer;
    const isAdmin = Boolean(req.session && (req.session.admin || req.session.adminUserId));
    const embedParam = req.query._embed === "1" ? "&_embed=1" : "";

    if (!singerSession && !isAdmin) {
      return res.redirect(`/singer/login?redirect=${encodeURIComponent("/my-hub")}${embedParam}`);
    }

    if (!singerSession && isAdmin) {
      const adminId = req.session.adminUserId || req.session.admin?.id;
      const displayName = req.session.admin?.display_name || req.session.admin?.displayName;
      const username = req.session.admin?.username;
      const resolved = await resolveSingerForAdmin(adminId, displayName, username);
      if (resolved) {
        const now = Date.now();
        req.session.singer = {
          id: resolved.id,
          name: resolved.name,
          gender: resolved.gender,
          preferred_scale: resolved.preferred_scale || null,
          pinVerifiedAt: now,
          lastSyncedAt: now,
          isAdminLinked: true
        };
      }
    }

    if (!req.session.singer) {
      return res.redirect(`/singer/login?redirect=${encodeURIComponent("/my-hub")}${embedParam}`);
    }

    const singer = await Singer.findByPk(req.session.singer.id);
    if (!singer) {
      delete req.session.singer;
      return res.redirect(`/singer/login?redirect=${encodeURIComponent("/my-hub")}${embedParam}`);
    }

    const todayStr = getLocalDateStr(new Date());
    // The singer's bhajans, theirs or as a partner, whatever the capitals or spaces typed (release plan S2.6:
    // "ramesh patel" as a partner showed on Home, which compares that way, but not here).
    const plainName = String(singer.name || "").trim().toLowerCase();
    const sameName = (column) => sequelizeWhere(fn("lower", fn("trim", col(column))), plainName);
    const mine = [sameName("singer_name"), sameName("partner_name")];

    // Execute all 5 Hub queries in parallel instead of sequentially
    const [upcomingSubmissions, pastSubmissions, myBookmarks, myReports, singersCatalog] =
      await Promise.all([
        BhajanSubmission.findAll({
          where: {
            session_date: { [Op.gte]: todayStr },
            [Op.or]: mine
          },
          order: [
            ["session_date", "ASC"],
            ["created_at", "ASC"]
          ],
          limit: 10
        }),
        BhajanSubmission.findAll({
          where: {
            session_date: { [Op.lt]: todayStr },
            [Op.or]: mine
          },
          order: [["session_date", "DESC"]],
          limit: 30
        }),
        SingerBookmark.findAll({
          where: { singer_id: singer.id },
          include: [
            {
              model: MasterBhajan,
              as: "masterBhajan",
              attributes: { exclude: ["lyrics"] }
            }
          ],
          order: [["created_at", "DESC"]]
        }),
        BhajanReport.findAll({
          where: {
            [Op.or]: [
              { singer_id: singer.id },
              { reporter_name: singer.name },
              { visitor_id: `singer_${singer.id}` }
            ]
          },
          order: [["created_at", "DESC"]],
          limit: 15
        }),
        isAdmin ? getSingersCatalog() : Promise.resolve({ rows: [] })
      ]);

    const allSingers = isAdmin ? singersCatalog.rows : [];

    const parsedMyReports = myReports.map((r) => {
      const plain = typeof r.toJSON === "function" ? r.toJSON() : { ...r };
      if (typeof plain.categories === "string") {
        try {
          const parsed = JSON.parse(plain.categories);
          plain.categories = Array.isArray(parsed) ? parsed : [];
        } catch (_) {
          plain.categories = [];
        }
      } else if (!Array.isArray(plain.categories)) {
        plain.categories = [];
      }
      return plain;
    });

    // Attach published audio timestamps if present
    try {
      const pastSubIds = pastSubmissions.map((s) => s.id).filter(Boolean);
      const orConditions = [{ singer_name: singer.name }];
      if (pastSubIds.length > 0) {
        orConditions.push({ submission_id: { [Op.in]: pastSubIds } });
      }

      const singerTimestamps = await SessionAudioTimestamp.findAll({
        where: { [Op.or]: orConditions },
        include: [
          {
            model: SessionAudio,
            as: "sessionAudio",
            where: { is_published: true }
          }
        ]
      });

      const audioMap = new Map();
      singerTimestamps.forEach((st) => {
        if (st.submission_id) audioMap.set(`sub_${st.submission_id}`, st);
        if (st.sessionAudio && st.sessionAudio.session_date && st.bhajan_title) {
          audioMap.set(
            `${st.sessionAudio.session_date}_${st.bhajan_title.trim().toLowerCase()}`,
            st
          );
        }
      });

      pastSubmissions.forEach((sub) => {
        const matched =
          (sub.id && audioMap.get(`sub_${sub.id}`)) ||
          audioMap.get(`${sub.session_date}_${(sub.title || "").trim().toLowerCase()}`);
        if (matched) {
          sub.setDataValue("audioTimestamp", matched);
        }
      });
    } catch (audioErr) {
      console.warn("Could not load singer audio timestamps:", audioErr.message);
    }

    const verifiedAt = req.session?.singer?.pinVerifiedAt || Date.now();
    const elapsedMs = Math.max(0, Date.now() - verifiedAt);
    const daysRemaining = Math.max(
      1,
      Math.ceil((NINETY_DAYS_MS - elapsedMs) / (24 * 60 * 60 * 1000))
    );

    const deitySummary = {};
    pastSubmissions.forEach((sub) => {
      const d = sub.deity || "Other";
      deitySummary[d] = (deitySummary[d] || 0) + 1;
    });

    // Build next 4 Thursdays + parse unavailable dates for singer availability toggle (FEAT-03)
    const upcomingThursdays = [];
    const cursor = new Date();
    cursor.setHours(0, 0, 0, 0);
    const daysUntilThu = (4 - cursor.getDay() + 7) % 7;
    cursor.setDate(cursor.getDate() + daysUntilThu);
    for (let i = 0; i < 4; i++) {
      const thuDate = new Date(cursor.getTime());
      thuDate.setDate(cursor.getDate() + i * 7);
      const iso = getLocalDateStr(thuDate);
      const human = thuDate.toLocaleDateString("en-US", {
        weekday: "short",
        day: "numeric",
        month: "short"
      });
      upcomingThursdays.push({ date: iso, label: human });
    }

    let unavailableDates = [];
    try {
      const parsed = JSON.parse(singer.unavailable_dates || "[]");
      if (Array.isArray(parsed)) {
        unavailableDates = parsed.filter((d) => typeof d === "string" && isValidCalendarDate(d));
      }
    } catch (_) {}

    const showWelcome = req.query.welcome === "true";
    // The bhajans the singer may still withdraw or change (release plan S7b): theirs, marking open, not locked.
    const changeable = [...(await changeableIds(upcomingSubmissions, singer))];

    res.render("singer-hub", {
      pageTitle: `${singer.name} | ${(res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE)).t("common.tab.hub")}`,
      singer,
      isAdmin,
      allSingers,
      upcomingSubmissions,
      changeable,
      pastSubmissions,
      pastHistory: pastSubmissions,
      songbook: myBookmarks,
      bookmarks: myBookmarks,
      reports: parsedMyReports,
      myReports: parsedMyReports,
      myReportsCount: parsedMyReports.length,
      deitySummary,
      upcomingThursdays,
      unavailableDates,
      daysRemaining,
      showWelcome,
      todayStr,
      pageCSS: null
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Error loading singer hub:`, error);
    serverFailed(req, res, error, "load your Singer Hub");
  }
};
exports.showHub = exports.showHubPage;

/**
 * Devotee Logout (Preserves admin session if logged in)
 */
exports.logout = (req, res) => {
  const target = safeRedirect(req.query.redirect, "/singer/login");
  if (req.session) {
    delete req.session.singer;
    req.session.save(() => {
      res.redirect(target);
    });
  } else {
    res.redirect(target);
  }
};

/**
 * Admin: Switch or link active Singer profile in session
 */
exports.adminSwitchSinger = async (req, res) => {
  try {
    const isAdmin = Boolean(req.session && (req.session.admin || req.session.adminUserId));
    if (!isAdmin) {
      return res.status(403).json({ error: "Unauthorized: Admin access required." });
    }

    const { singer_id, pin, save_permanent } = req.body;
    if (!singer_id) {
      return res.status(400).json({ error: "Singer ID is required." });
    }

    const cleanPin = String(pin || "").trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ error: "Enter the selected singer's 4-digit PIN." });
    }

    // Never let a profile switch mint a PIN-verified session without proving
    // possession of the target singer's credential. (One attempt at a time per name, as at sign-in.)
    const now = Date.now();
    const numericId = parseInt(singer_id, 10) || 0;
    const outcome = await PinRules.withSingerLock(numericId, async () => {
      const found = await Singer.scope("withSecrets").findByPk(numericId);
      if (!found) {
        await bcrypt.compare(cleanPin, DUMMY_BCRYPT_HASH);
        return { status: 404, body: { error: "Singer record not found." } };
      }
      if (!found.pin) {
        await bcrypt.compare(cleanPin, DUMMY_BCRYPT_HASH);
        return { status: 403, body: { error: "This singer has no PIN yet. Give them a setup code (Singers page) so they can create one, then switch." } };
      }
      const lockedMs = PinRules.lockedForMs(found, now);
      if (lockedMs) {
        const mins = Math.ceil(lockedMs / 60000);
        return { status: 429, body: { error: `This singer profile is paused. Try again in ${mins} minute(s).` } };
      }
      if (!(await bcrypt.compare(cleanPin, found.pin))) {
        // An admin's switch: the admin pages stay English (multilingual module).
        const failed = await recordFailedAttempt(found, now, null, (key, params) => i18n.t("en", key, params));
        return { status: failed.status, body: { error: `Incorrect PIN for the selected singer.${failed.note}` } };
      }
      await found.update({ failed_attempts: 0, pin_failed_at: null, locked_until: null, last_login_at: new Date() });
      return { singer: found };
    });
    if (!outcome.singer) return res.status(outcome.status).json(outcome.body);
    const singer = outcome.singer;
    req.session.singer = {
      id: singer.id,
      name: singer.name,
      gender: singer.gender,
      preferred_scale: singer.preferred_scale || null,
      pinVersion: Number(singer.pin_version) || 0,
      pinVerifiedAt: now,
      lastSyncedAt: now,
      isAdminLinked: true
    };

    if (save_permanent) {
      const adminId = req.session.adminUserId || req.session.admin?.id;
      if (adminId) {
        await AdminUser.update({ singer_id: singer.id }, { where: { id: adminId } });
        const { invalidateAdminCache } = require("../middleware/auth");
        invalidateAdminCache(adminId);
        await recordAudit(req, "ADMIN_SINGER_LINK", `singer ${singer.id} (${singer.name})`, "the admin's account now opens this singer's hub (PIN checked)");
      }
    }

    req.session.save(() => {
      res.json({
        success: true,
        message: `Switched active singer to ${singer.name}`,
        singer: req.session.singer
      });
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] adminSwitchSinger error:`, error);
    res.status(500).json({ error: "Failed to switch singer profile." });
  }
};

/**
 * Change 4-digit PIN
 */
exports.changePin = async (req, res) => {
  try {
    const singerSession = req.session.singer;
    if (!singerSession) {
      return res.status(401).json({ error: i18n.say(req, "srv.auth.expired") });
    }

    const { current_pin, new_pin } = req.body;
    const cleanCurrent = (current_pin || "").toString().trim();
    const cleanNew = (new_pin || "").toString().trim();

    if (!/^\d{4}$/.test(cleanNew)) {
      return res.status(400).json({ error: i18n.say(req, "srv.hub.newPinDigits") });
    }

    const now = Date.now();
    const outcome = await PinRules.withSingerLock(singerSession.id, async () => {
      const singer = await Singer.scope("withSecrets").findByPk(singerSession.id);
      if (!singer) return { status: 404, body: { error: i18n.say(req, "srv.singer.notFound") } };
      if (!singer.pin) {
        return { status: 400, body: { error: i18n.say(req, "srv.hub.noPinYet") } };
      }
      const lockedMs = PinRules.lockedForMs(singer, now);
      if (lockedMs) {
        const mins = Math.ceil(lockedMs / 60000);
        return { status: 429, body: { error: i18n.say(req, "srv.hub.pinPaused", { count: mins, n: mins }) } };
      }
      if (!(await bcrypt.compare(cleanCurrent, singer.pin))) {
        const failed = await recordFailedAttempt(singer, now, readTrustToken(req), i18n.tFor(req));
        return { status: failed.status, body: { error: i18n.say(req, "srv.hub.wrongPin") + failed.note } };
      }
      if (PinRules.isWeakPin(cleanNew)) return { status: 400, body: { error: i18n.say(req, "signin.err.weakPin") } };

      const nextVersion = (Number(singer.pin_version) || 0) + 1;
      await singer.update({
        pin: await bcrypt.hash(cleanNew, 10),
        pin_set_at: new Date(now),
        pin_version: nextVersion, // signs out the other devices that used the old PIN
        failed_attempts: 0,
        pin_failed_at: null,
        locked_until: null
      });
      return { nextVersion };
    });
    if (!outcome.nextVersion) return res.status(outcome.status).json(outcome.body);
    const nextVersion = outcome.nextVersion;
    invalidateSingerCache();

    req.session.singer.pinVerifiedAt = now;
    req.session.singer.pinVersion = nextVersion; // this device stays signed in

    res.json({ success: true, message: i18n.say(req, "srv.hub.pinChanged") });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] changePin error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.hub.pinFailed") });
  }
};

/**
 * Check if a bhajan is in current singer's songbook
 */
exports.checkSongbookStatus = async (req, res) => {
  try {
    const singerId = req.session?.singer?.id;
    const { masterId } = req.params;

    if (!singerId) {
      return res.json({ loggedIn: false, bookmarked: false });
    }

    const bookmark = await SingerBookmark.findOne({
      where: { singer_id: singerId, master_id: masterId }
    });

    res.json({
      loggedIn: true,
      bookmarked: Boolean(bookmark),
      bookmark: bookmark || null
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] checkSongbookStatus error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.bank.statusFailed") });
  }
};

/**
 * Toggle bookmark in personal songbook
 */
// An admin with no singer profile passes requireSingerAuth (the hub has an admin view) but has no songbook: these
// answered with a crash (found by the route crawl test, audit P8.1).
function songbookSingerId(req, res) {
  const id = req.session && req.session.singer && req.session.singer.id;
  if (id) return id;
  res.status(403).json({ error: i18n.say(req, "srv.bank.noProfile"), bookmarks: [] });
  return null;
}

exports.toggleSongbook = async (req, res) => {
  try {
    const singerId = songbookSingerId(req, res);
    if (!singerId) return;
    const { master_id, custom_scale, notes } = req.body;

    if (!master_id) {
      return res.status(400).json({ error: i18n.say(req, "srv.bank.noBhajan") });
    }

    const catalog = await getMasterCatalog();
    const master =
      catalog.fullById.get(Number(master_id)) || (await MasterBhajan.findByPk(master_id));
    if (!master) {
      return res.status(404).json({ error: i18n.say(req, "srv.bank.notFound") });
    }

    const existing = await SingerBookmark.findOne({
      where: { singer_id: singerId, master_id }
    });

    if (existing) {
      await existing.destroy();
      return res.json({
        success: true,
        bookmarked: false,
        message: i18n.say(req, "srv.bank.removed", { title: master.title })
      });
    }

    const bookmark = await SingerBookmark.create({
      singer_id: singerId,
      master_id,
      custom_scale: custom_scale ? custom_scale.trim() : null,
      notes: notes ? notes.trim() : null
    });

    res.json({
      success: true,
      bookmarked: true,
      bookmark,
      message: i18n.say(req, "srv.bank.saved", { title: master.title })
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] toggleSongbook error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.bank.saveFailed") });
  }
};

/**
 * Update scale or notes in personal songbook
 */
exports.updateSongbookDetails = async (req, res) => {
  try {
    const singerId = songbookSingerId(req, res);
    if (!singerId) return;
    const { master_id, custom_scale, notes } = req.body;

    const bookmark = await SingerBookmark.findOne({
      where: { singer_id: singerId, master_id }
    });

    if (!bookmark) {
      return res.status(404).json({ error: i18n.say(req, "srv.bank.noEntry") });
    }

    await bookmark.update({
      custom_scale: custom_scale !== undefined ? custom_scale.trim() : bookmark.custom_scale,
      notes: notes !== undefined ? notes.trim() : bookmark.notes
    });

    res.json({
      success: true,
      bookmark,
      message: i18n.say(req, "srv.bank.detailsSaved")
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] updateSongbookDetails error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.bank.detailsFailed") });
  }
};

/**
 * Get full personal songbook list
 */
exports.getSongbookList = async (req, res) => {
  try {
    const singerId = songbookSingerId(req, res);
    if (!singerId) return;
    const bookmarks = await SingerBookmark.findAll({
      where: { singer_id: singerId },
      include: [
        {
          model: MasterBhajan,
          as: "masterBhajan",
          attributes: { exclude: ["lyrics"] }
        }
      ],
      order: [["created_at", "DESC"]]
    });

    res.json({ success: true, bookmarks });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] getSongbookList error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.bank.loadFailed") });
  }
};

/**
 * Update singer preferred pitch / default vocal scale
 */
exports.updatePreferredScale = async (req, res) => {
  try {
    const singerId = req.session?.singer?.id;
    const { preferred_scale } = req.body;
    if (!singerId) return res.status(401).json({ error: i18n.say(req, "srv.auth.signIn") });

    const singer = await Singer.findByPk(singerId);
    if (!singer) return res.status(404).json({ error: i18n.say(req, "srv.singer.notFound") });

    // The same pitch rule as Mark (release plan S2.9): a pitch saved here that Mark refused made marking fail later.
    const checked = cleanScale(preferred_scale);
    if (checked === null) return res.status(400).json({ error: i18n.say(req, "srv.hub.scaleBad") });
    const savedScale = checked || null;
    await singer.update({ preferred_scale: savedScale });
    invalidateSingerCache();

    if (req.session?.singer) {
      req.session.singer.preferred_scale = savedScale;
    }

    res.json({
      success: true,
      preferred_scale: savedScale,
      message: i18n.say(req, "srv.hub.scaleSaved")
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] updatePreferredScale error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.hub.scaleFailed") });
  }
};

/**
 * Toggle or set upcoming Thursday availability ("Available" vs "Traveling")
 */
exports.updateAvailability = async (req, res) => {
  try {
    const singerId = req.session?.singer?.id;
    if (!singerId) return res.status(401).json({ error: i18n.say(req, "srv.auth.signIn") });

    const singer = await Singer.findByPk(singerId);
    if (!singer) return res.status(404).json({ error: i18n.say(req, "srv.singer.notFound") });

    let existing = [];
    try {
      const parsed = JSON.parse(singer.unavailable_dates || "[]");
      if (Array.isArray(parsed)) {
        existing = parsed.filter((d) => typeof d === "string" && isValidCalendarDate(d));
      }
    } catch (_) {}

    let nextDates = existing;
    const { toggle_date, unavailable_dates } = req.body;
    if (typeof toggle_date === "string" && isValidCalendarDate(toggle_date.trim())) {
      const d = toggle_date.trim();
      if (existing.includes(d)) {
        nextDates = existing.filter((x) => x !== d);
      } else {
        nextDates = [...existing, d];
      }
    } else if (Array.isArray(unavailable_dates)) {
      nextDates = unavailable_dates
        .map((d) => String(d || "").trim())
        .filter((d) => isValidCalendarDate(d));
    } else {
      return res.status(400).json({ error: i18n.say(req, "srv.hub.badDates") });
    }

    // Past dates no longer matter, and a full list keeps the nearest upcoming dates: it kept the oldest 24, so once
    // 24 dates had built up a newly marked Thursday was silently dropped (audit P6.5).
    const todayStr = getLocalDateStr(new Date());
    const deduped = Array.from(new Set(nextDates)).filter((d) => d >= todayStr).sort().slice(0, 24);
    await singer.update({ unavailable_dates: JSON.stringify(deduped) });
    invalidateSingerCache();

    res.json({
      success: true,
      unavailable_dates: deduped
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] updateAvailability error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.hub.awayFailed") });
  }
};
