const { Sequelize } = require("sequelize");
const sequelize = require("../config/database");

const BhajanSubmission = require("../models/BhajanSubmission");
const SessionPermission = require("../models/SessionPermission");
const SessionMeta = require("../models/SessionMeta");
const DeityRule = require("../models/DeityRule");
const Singer = require("../models/Singer");
const SessionAudio = require("../models/SessionAudio");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");

const {
  getThursdaySubmissionStatus,
  getLocalDateStr,
  normalizeName,
  getWesternScale,
  getDeityIcon
} = require("../services/helpers");
const { DEITY_ALIASES, DEITY_TITLE_MATCHERS } = require("../config/constants");
const { escapeHtml } = require("../services/securityHelpers");
const { VALID_DEITIES } = require("../config/constants");
const { generateToken } = require("../middleware/csrfProtection");
const { compareLineup } = require("../services/lineup");
const { sessionTimes, addDays } = require("../services/sessionTimes");
const i18n = require("../services/i18n");
const {
  getMasterCatalog,
  getSingersCatalog,
  invalidateSingerCache,
  findMasterForSubmission
} = require("../services/catalogCache");
const {
  normalizeBhajanTitle,
  getAvailableDates,
  ruleLimits,
  buildDeityStatus,
  buildDeityCardsData,
  buildSessionOptions
} = require("../services/plannerService");
const { isValidCalendarDate } = require("../services/validators");
const { generateSessionPlanPdf } = require("../services/sessionPdfService");
const { serverFailed } = require("../services/errorResponse");

function parseValidSessionDate(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  return isValidCalendarDate(s) ? s : null;
}

function renderStatusPage(res, status, { heading, messageHtml, details = null, backHref = "/submit-form", backLabel = "Go Back", variant = "warning" }) {
  return res.status(status).render("submission-status", {
    pageTitle: heading,
    page: "submit-form",
    heading,
    messageHtml,
    details,
    backHref,
    backLabel,
    variant
  });
}

// A signed-in singer's saved bhajans for Mark (redesign R7.7): the last twelve saved, each with the pitch they keep
// for it, else the songbook's pitch for their voice. Nothing when no singer is signed in, or when it cannot load.
async function loadSongbookPicks(singer) {
  if (!singer || !singer.id) return [];
  try {
    const SingerBookmark = require("../models/SingerBookmark");
    const MasterBhajan = require("../models/MasterBhajan");
    const marks = await SingerBookmark.findAll({
      where: { singer_id: singer.id },
      include: [{ model: MasterBhajan, as: "masterBhajan", attributes: ["id", "title", "deity", "shruti", "shruti_female", "tempo", "is_active"] }],
      order: [["created_at", "DESC"]],
      limit: 12
    });
    const female = /^f/i.test(String(singer.gender || ""));
    const clean = (v) => {
      const t = String(v || "").trim();
      return t && t !== "#N/A" ? t : "";
    };
    return marks
      .filter((m) => m.masterBhajan && m.masterBhajan.is_active !== false)
      .map((m) => {
        const b = m.masterBhajan;
        return {
          id: b.id,
          title: b.title,
          deity: b.deity || "",
          scale: clean(m.custom_scale) || clean(female ? b.shruti_female : b.shruti) || clean(b.shruti),
          tempo: clean(b.tempo)
        };
      });
  } catch (error) {
    console.warn("Mark: the singer's songbook did not load:", error.message);
    return [];
  }
}

exports.showSubmitForm = async (req, res) => {
  try {
    const isAdmin = Boolean(req.session && req.session.admin);

    // Devotees must be logged in as a singer to submit bhajans
    if (!isAdmin && (!req.session || !req.session.singer)) {
      const { safeRedirect } = require("../services/securityHelpers");
      const returnTo = encodeURIComponent(safeRedirect(req.originalUrl, "/submit-form"));
      const embedParam = req.query._embed === "1" ? "&_embed=1" : "";
      return res.redirect(`/singer/login?redirect=${returnTo}${embedParam}`);
    }

    const showSuccess = req.query.success === "true";
    let sessionDate = req.query.session_date;
    // The page's language (multilingual module L2): its words, and the session dates as that language writes them.
    const tr = res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE);
    const t = tr.t;
    const day = (date) => tr.date(date, "weekdayDayMonth");
    const options = () => buildSessionOptions(availableDates, isAdmin, tr);

    const { dates: availableDates, status: thuStatus } = await getAvailableDates();
    // A locked session is not offered to singers: picking one led to the history page (audit P6.5).
    if (!isAdmin && availableDates.size > 0) {
      const locked = await SessionMeta.findAll({
        where: { session_date: Array.from(availableDates.keys()), is_locked: true },
        attributes: ["session_date"],
        raw: true
      });
      for (const row of locked) availableDates.delete(row.session_date);
    }

    if (!sessionDate) {
      if (!isAdmin && thuStatus.opensAt8pmToday && process.env.NODE_ENV !== "test") {
        const msg = `${escapeHtml(t("mark.select.todayLocked"))}<br>${tr.rich("mark.select.opensTonight", { date: day(thuStatus.nextThursdayDate) })}`;
        if (availableDates.size > 0) {
          return res.render("session-select", {
            pageTitle: t("mark.select.heading"),
            page: "submit-form",
            heading: t("mark.select.availableHeading"),
            messageHtml: `${msg}<br><br>${escapeHtml(t("mark.select.specialBelow"))}`,
            options: options(),
            isAdmin
          });
        }
        return res.render("session-select", {
          pageTitle: t("mark.select.opensHeading"),
          page: "submit-form",
          heading: t("mark.select.opensHeading"),
          messageHtml: msg,
          options: [],
          isAdmin
        });
      }

      if (availableDates.size > 1) {
        return res.render("session-select", {
          pageTitle: t("mark.select.heading"),
          page: "submit-form",
          heading: t("mark.select.heading"),
          messageHtml: escapeHtml(t("mark.select.choose")),
          options: options(),
          isAdmin
        });
      }
      sessionDate = thuStatus.openThursday || thuStatus.nextThursdayDate;
    }

    const todayStr = getLocalDateStr();
    const isPastOrToday = todayStr >= sessionDate;

    const [sYear, sMonth, sDay] = sessionDate.split("-").map(Number);
    const dayOfWeek = new Date(sYear, sMonth - 1, sDay).getDay();
    const isThursday = dayOfWeek === 4;

    // Parallelize session metadata, permission, deity rules, and existing submissions
    const [meta, permission, sessionRules, defaultRules, results] = await Promise.all([
      SessionMeta.findByPk(sessionDate, { raw: true }),
      SessionPermission.findByPk(sessionDate, { raw: true }),
      DeityRule.findAll({ where: { session_date: sessionDate }, raw: true }),
      DeityRule.findAll({ where: { session_date: "default" }, raw: true }),
      BhajanSubmission.findAll({ where: { session_date: sessionDate }, raw: true })
    ]);

    const isManuallyLocked = Boolean(meta && meta.is_locked);
    const isNextThuUnopened =
      !isAdmin &&
      sessionDate === thuStatus.nextThursdayDate &&
      thuStatus.opensAt8pmToday &&
      process.env.NODE_ENV !== "test";

    if (!isAdmin && isManuallyLocked && !isPastOrToday) {
      // Said plainly, with the dates still open (it went to the history page without a word).
      return res.render("session-select", {
        pageTitle: t("mark.select.lockedTitle"),
        page: "submit-form",
        heading: t("mark.select.closedHeading"),
        messageHtml: tr.rich("mark.select.lockedFor", { date: day(sessionDate) }) +
          (availableDates.size > 0 ? `<br><br>${escapeHtml(t("mark.select.stillOpen"))}` : ""),
        options: options(),
        isAdmin
      });
    }
    if (!isAdmin && isPastOrToday) {
      return res.redirect("/database");
    }

    if (!isAdmin && isNextThuUnopened) {
      return res.render("session-select", {
        pageTitle: t("mark.select.heading"),
        page: "submit-form",
        heading: t("mark.select.opensHeading"),
        messageHtml: `${tr.rich("mark.select.opensTonight", { date: day(sessionDate) })}<br>${escapeHtml(t("mark.select.chooseUpcoming"))}`,
        options: options(),
        isAdmin
      });
    }

    if (!isAdmin && !isThursday && !permission) {
      return res.render("session-select", {
        pageTitle: t("mark.select.heading"),
        page: "submit-form",
        heading: t("mark.select.notOpenHeading"),
        messageHtml: `${tr.rich("mark.select.notEnabled", { date: day(sessionDate) })}<br>${escapeHtml(t("mark.select.chooseAvailable"))}`,
        options: options(),
        isAdmin
      });
    }

    const rules = sessionRules.length > 0 ? sessionRules : defaultRules;

    const { deityStatus, mandatoryFilled, totalMandatory, optionalFilled, totalOptional } =
      buildDeityStatus(rules, results);

    const deityCards = buildDeityCardsData(deityStatus);

    const sortedSubmissions = results.sort(
      (a, b) => new Date(a.created_at) - new Date(b.created_at)
    );

    const csrfToken =
      res.locals.csrfToken ||
      (typeof req.csrfToken === "function" ? req.csrfToken() : generateToken(req, res));

    // The session in words for the page's head (redesign R2.3), in the page's language, and the lineup in the plan's
    // order. Marking closes at midnight as the session day starts: on the day before (sessionTimes.closesAt).
    const times = sessionTimes(sessionDate, { special: Boolean(permission) && !isThursday, description: (permission && permission.description) || "" });
    const sessionInfo = {
      longDate: day(sessionDate),
      weekday: tr.date(sessionDate, "weekday"),
      closesOn: tr.date(addDays(sessionDate, -1), "weekday"),
      startTime: times.startsAt ? tr.date(times.startsAt, "time") : ""
    };

    // The bhajans this singer keeps (their songbook), with their own pitch: Mark's one-tap picks (redesign R7.7).
    const songbookPicks = await loadSongbookPicks(req.session?.singer);

    res.render("submit-form", {
      pageTitle: t("common.tab.singer"),
      page: "submit-form",
      pageCSS: null,
      sessionInfo,
      lineup: [...results].sort(compareLineup),
      sessionDate,
      mandatoryFilled,
      totalMandatory,
      optionalFilled,
      totalOptional,
      deityCards,
      isAdmin,
      showSuccess,
      submissions: sortedSubmissions,
      currentSinger: req.session?.singer || null,
      songbookPicks,
      csrfToken
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] showSubmitForm error:`, error);
    serverFailed(req, res, error, "load the submission form");
  }
};

exports.submitForm = async (req, res) => {
  const isAdmin = Boolean(req.session && req.session.admin);
  try {
    const {
      session_date,
      singer_name,
      gender,
      locked_gender,
      partner_name,
      deity,
      title,
      speed,
      scale,
      raga,
      level,
      language,
      master_bhajan_id
    } = req.body;

    if (!isAdmin && (!req.session || !req.session.singer)) {
      const embedParam = req.query._embed === "1" ? "&_embed=1" : "";
      return res.redirect(`/singer/login?redirect=${encodeURIComponent("/submit-form")}${embedParam}`);
    }

    const effectiveSingerName =
      !isAdmin && req.session?.singer ? req.session.singer.name.trim() : (singer_name || "").trim();

    if (!session_date || !effectiveSingerName || !deity || !title) {
      return renderStatusPage(res, 400, {
        heading: "Missing Required Fields",
        messageHtml: "Please fill in the session date, singer name, deity, and bhajan title.",
        backHref: "/submit-form"
      });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(session_date)) {
      return renderStatusPage(res, 400, {
        heading: "Invalid Session Date",
        messageHtml: "Invalid session date format.",
        backHref: "/submit-form"
      });
    }

    // A real day: "2027-02-31" passed the format check and was stored as 'Invalid date', which then sat under
    // "upcoming" for good (audit P6.1).
    if (!isValidCalendarDate(session_date)) {
      return renderStatusPage(res, 400, {
        heading: "Invalid Session Date",
        messageHtml: "That date does not exist. Please choose a session date from the form.",
        backHref: "/submit-form"
      });
    }

    // A singer marks only a date that is open for marking (the dates the form offers); a closed or past date
    // was accepted when posted directly (audit P6.1). Admins may still mark any date.
    if (!isAdmin) {
      const { dates: openDates } = await getAvailableDates();
      if (!openDates.has(session_date)) {
        return renderStatusPage(res, 400, {
          heading: "Session Not Open",
          messageHtml: "Marking is not open for that date. Please choose one of the session dates on the form.",
          backHref: "/submit-form"
        });
      }
    }

    // Free-text fields have limits (audit P2.5): an uncapped pitch once made every plan page and its PDF
    // spend seconds per row, and the gender is copied into the singer's own record.
    const tooLong = [
      ["scale", scale, 30],
      ["partner_name", partner_name, 100],
      ["raga", raga, 120],
      ["level", level, 30],
      ["language", language, 80]
    ].find(([, value, max]) => value != null && String(value).trim().length > max);
    const submittedGenderRaw = gender || locked_gender;
    if (
      tooLong ||
      (scale && !/^[0-9A-Za-z#.+/ ()-]*$/.test(String(scale).trim())) ||
      (submittedGenderRaw && !["Male", "Female", "Other"].includes(String(submittedGenderRaw)))
    ) {
      return renderStatusPage(res, 400, {
        heading: "Invalid Entry",
        messageHtml: "One of the fields is too long or contains characters that are not allowed. Please check the pitch and try again.",
        backHref: `/submit-form?session_date=${encodeURIComponent(session_date)}`
      });
    }

    if (!VALID_DEITIES.includes(deity)) {
      return renderStatusPage(res, 400, {
        heading: "Invalid Deity Category",
        messageHtml: "Please select a valid Mandir deity slot.",
        backHref: `/submit-form?session_date=${encodeURIComponent(session_date)}`
      });
    }

    if (!master_bhajan_id) {
      return renderStatusPage(res, 400, {
        heading: "Selection Required",
        messageHtml:
          "Cannot submit bhajan without selecting from dropdown. Manual entry without selecting a suggested bhajan is not allowed.",
        backHref: `/submit-form?session_date=${encodeURIComponent(session_date)}`
      });
    }

    const catalog = await getMasterCatalog();
    const masterBhajan = catalog.fullById.get(Number(master_bhajan_id));
    if (!masterBhajan || !masterBhajan.is_active) {
      return renderStatusPage(res, 400, {
        heading: "Invalid Bhajan",
        messageHtml:
          "Cannot submit bhajan without selecting from dropdown. The selected bhajan was not found in the active master list.",
        backHref: `/submit-form?session_date=${encodeURIComponent(session_date)}`
      });
    }

    if (normalizeBhajanTitle(masterBhajan.title) !== normalizeBhajanTitle(title)) {
      return renderStatusPage(res, 400, {
        heading: "Invalid Bhajan",
        messageHtml:
          "Cannot submit bhajan without selecting from dropdown. Title does not match the selected suggestion.",
        backHref: `/submit-form?session_date=${encodeURIComponent(session_date)}`
      });
    }

    const aliases = (DEITY_ALIASES[deity] || [deity]).map((a) => a.toLowerCase().trim());
    const titleMatcher = DEITY_TITLE_MATCHERS[deity];

    const bhajanDeities = (masterBhajan.deity || "")
      .split(/[,;&/]+/)
      .map((d) => d.toLowerCase().trim())
      .filter(Boolean);

    const deityMatches =
      aliases.some((alias) =>
        bhajanDeities.some((bd) => {
          if (bd === alias || bd.includes(alias) || alias.includes(bd)) return true;
          const tokenAliases = (DEITY_ALIASES[bd] || []).map((x) => x.toLowerCase().trim());
          return tokenAliases.includes(alias);
        })
      ) || Boolean(titleMatcher && titleMatcher.test(masterBhajan.title));

    if (!deityMatches) {
      return renderStatusPage(res, 400, {
        heading: "Deity Mismatch",
        messageHtml: `Cannot submit bhajan without selecting from dropdown. The selected bhajan does not belong to <strong>${escapeHtml(deity)}</strong>.`,
        backHref: `/submit-form?session_date=${encodeURIComponent(session_date)}`
      });
    }

    const todayStr = getLocalDateStr();
    const thuStatus = getThursdaySubmissionStatus();
    const isPastOrToday = todayStr >= session_date;
    const meta = await SessionMeta.findByPk(session_date, { raw: true });
    const isManuallyLocked = Boolean(meta && meta.is_locked);
    const isNextThuUnopened =
      !isAdmin &&
      session_date === thuStatus.nextThursdayDate &&
      thuStatus.opensAt8pmToday &&
      process.env.NODE_ENV !== "test";

    if (!isAdmin && (isManuallyLocked || isPastOrToday || isNextThuUnopened)) {
      let reasonMsg = "";
      if (isManuallyLocked) {
        reasonMsg = "This session has been locked by the coordinator.";
      } else if (isNextThuUnopened) {
        reasonMsg = `Submissions for next Thursday (${escapeHtml(session_date)}) will open today at 8:00 PM.`;
      } else {
        reasonMsg = `Submissions for session (${escapeHtml(session_date)}) closed on the night before at 11:59 PM. Submissions for this session are now locked.`;
      }
      return renderStatusPage(res, 403, {
        heading: "Session Locked",
        messageHtml: reasonMsg,
        backHref: isAdmin ? "/admin" : "/",
        backLabel: isAdmin ? "Return to Dashboard" : "Go Home",
        variant: "danger"
      });
    }

    // Pre-fetch cached singer catalog outside write transaction
    const singersCatalog = await getSingersCatalog();
    const normalizedInputName = normalizeName(effectiveSingerName);
    const submittedGender = gender || locked_gender;
    let cachedSinger =
      singersCatalog.rows.find((s) => normalizeName(s.name) === normalizedInputName) || null;
    let singerMutated = false;

    let newSubmission = null;
    await sequelize.transaction(async (t) => {
      const txMeta = await SessionMeta.findByPk(session_date, { transaction: t });
      if (!isAdmin && txMeta && txMeta.is_locked) {
        const err = new Error("LOCKED");
        err.reason = "This session has been locked by the coordinator.";
        throw err;
      }

      const allSubmissions = await BhajanSubmission.findAll({
        where: { session_date },
        transaction: t
      });

      const duplicateBhajan = allSubmissions.find(
        (submission) => normalizeBhajanTitle(submission.title) === normalizeBhajanTitle(title)
      );
      if (duplicateBhajan) {
        const err = new Error("DUPLICATE_BHAJAN");
        err.duplicate = duplicateBhajan;
        throw err;
      }

      if (!isAdmin) {
        let rules = await DeityRule.findAll({ where: { session_date }, transaction: t });
        if (rules.length === 0) {
          rules = await DeityRule.findAll({ where: { session_date: "default" }, transaction: t });
        }

        const { max: maxAllowed } = ruleLimits(rules.find((r) => r.deity_name === deity));

        if (maxAllowed === 0) {
          const err = new Error("DEITY_BLOCKED");
          err.deity = deity;
          throw err;
        }

        const existingEntries = allSubmissions.filter((s) => s.deity === deity);
        if (existingEntries.length >= maxAllowed) {
          const err = new Error("DEITY_LIMIT_EXCEEDED");
          err.deity = deity;
          err.lastEntry = existingEntries[existingEntries.length - 1];
          throw err;
        }
      }

      let resolvedGender = cachedSinger?.gender || submittedGender || null;
      if (!cachedSinger) {
        if (!isAdmin) {
          throw new Error("SINGER_NOT_FOUND");
        }
        const createdSinger = await Singer.create(
          {
            name: effectiveSingerName,
            gender: submittedGender || null
          },
          { transaction: t }
        );
        resolvedGender = createdSinger.gender || null;
        singerMutated = true;
      } else if (!cachedSinger.gender && submittedGender) {
        await Singer.update(
          { gender: submittedGender },
          { where: { id: cachedSinger.id }, transaction: t }
        );
        resolvedGender = submittedGender;
        singerMutated = true;
      }

      newSubmission = await BhajanSubmission.create(
        {
          session_date,
          singer_name: effectiveSingerName,
          gender: resolvedGender,
          partner_name: partner_name ? partner_name.trim() : null,
          title,
          master_id: masterBhajan.id,
          deity,
          scale: (scale && scale.trim()) || masterBhajan.shruti || "Not specified",
          speed: (speed && speed.trim()) || masterBhajan.tempo || "Medium",
          raga: (raga && raga.trim()) || masterBhajan.raga || null,
          level: (level && level.trim()) || masterBhajan.level || null,
          language: (language && language.trim()) || masterBhajan.language || null
        },
        { transaction: t }
      );
    });

    if (singerMutated) {
      invalidateSingerCache();
    }

    // Partner notification using cached singers catalog (zero extra DB table scan)
    if (partner_name && partner_name.trim() && newSubmission) {
      try {
        const notificationService = require("../services/notificationService");
        const partnerNormalized = normalizeName(partner_name);
        const latestSingers = singerMutated ? await getSingersCatalog() : singersCatalog;
        const partnerSinger = latestSingers.rows.find(
          (s) => normalizeName(s.name) === partnerNormalized
        );

        if (partnerSinger) {
          let dateText = session_date;
          try {
            const [y, m, d] = session_date.split("-").map(Number);
            const dateObj = new Date(y, m - 1, d);
            const dayName = dateObj.toLocaleDateString("en-US", { weekday: "long" });
            const dateFormatted = dateObj.toLocaleDateString("en-GB", {
              day: "numeric",
              month: "long"
            });
            dateText = `${dayName}, ${dateFormatted}`;
          } catch (_) {}

          await notificationService.createPersonalized({
            type: "partner_bhajan",
            title: "🔔 Bhajan Added With You",
            body: `${effectiveSingerName} added "${title}" with you as partner for ${dateText}. Tap to view.`,
            link: `/session-link?session_date=${session_date}`,
            eventKey: `partner_bhajan:${newSubmission.id}`,
            singerId: partnerSinger.id
          });
        }
      } catch (notifErr) {
        console.error("Partner notification failed:", notifErr.message);
      }
    }

    const adminQuery = isAdmin ? "&admin=true" : "";
    res.redirect(`/submit-form?session_date=${session_date}&success=true${adminQuery}`);
  } catch (error) {
    const adminParam = isAdmin ? "&admin=true" : "";
    const backUrl = `/submit-form?session_date=${encodeURIComponent(req.body.session_date || "")}${adminParam}`;

    if (error.message === "DUPLICATE_BHAJAN" && error.duplicate) {
      return renderStatusPage(res, 409, {
        heading: "Bhajan Already Added",
        messageHtml: `<strong>${escapeHtml(error.duplicate.title)}</strong> has already been submitted for this session by <strong>${escapeHtml(error.duplicate.singer_name)}</strong>.`,
        backHref: backUrl,
        backLabel: "Go back to the form",
        variant: "danger"
      });
    }
    if (error.message === "DEITY_BLOCKED") {
      return renderStatusPage(res, 409, {
        heading: "Slot Blocked",
        messageHtml: `The <strong>${escapeHtml(error.deity)}</strong> deity slot is blocked for this session.`,
        backHref: backUrl,
        variant: "danger"
      });
    }
    if (error.message === "DEITY_LIMIT_EXCEEDED" && error.lastEntry) {
      return renderStatusPage(res, 409, {
        heading: "Slot Already Taken",
        messageHtml: `Sorry, the <strong>${escapeHtml(error.deity)}</strong> deity slot has already been filled.`,
        details: {
          singer_name: error.lastEntry.singer_name,
          title: error.lastEntry.title,
          time: new Date(error.lastEntry.created_at).toLocaleTimeString()
        },
        backHref: backUrl,
        variant: "danger"
      });
    }
    if (error.message === "LOCKED") {
      return renderStatusPage(res, 403, {
        heading: "Session Locked",
        messageHtml: escapeHtml(error.reason),
        backHref: isAdmin ? "/admin" : "/",
        backLabel: isAdmin ? "Return to Dashboard" : "Go Home",
        variant: "danger"
      });
    }
    if (error.message === "SINGER_NOT_FOUND") {
      return renderStatusPage(res, 400, {
        heading: "Singer Profile Required",
        messageHtml: "Singer profile not found in directory. Please sign in through Singer Hub.",
        backHref: "/singer/login",
        backLabel: "Sign In"
      });
    }
    if (error.name === "SequelizeValidationError") {
      const msg =
        error.errors && error.errors.length
          ? error.errors.map((e) => e.message).join(", ")
          : error.message;
      return renderStatusPage(res, 400, {
        heading: "Submission Validation Error",
        messageHtml: `Please check your inputs: <strong>${escapeHtml(msg)}</strong>`,
        backHref: backUrl,
        backLabel: "Return to Form",
        variant: "danger"
      });
    }
    if (
      error.parent?.code === "SQLITE_BUSY" ||
      error.name === "SequelizeTimeoutError" ||
      (error.message && error.message.includes("database is locked"))
    ) {
      return renderStatusPage(res, 503, {
        heading: "Server Busy",
        messageHtml:
          "The database is currently processing multiple offerings. Please tap below to try again in a moment.",
        backHref: backUrl,
        backLabel: "Retry Submission",
        variant: "warning"
      });
    }
    if (error.name === "SequelizeUniqueConstraintError") {
      return renderStatusPage(res, 409, {
        heading: "Slot Already Taken",
        messageHtml: `Another devotee just submitted this bhajan or slot.`,
        details: {
          singer_name: "Another devotee",
          title: req.body.title || "Selected Bhajan",
          time: new Date().toLocaleTimeString()
        },
        backHref: backUrl,
        variant: "danger"
      });
    }
    console.error(`[Req ${req.id || ""}] submitForm error:`, error);
    return renderStatusPage(res, 500, {
      heading: "Unable to Complete Submission",
      messageHtml:
        "An unexpected error occurred while processing your bhajan submission. Your inputs remain available &mdash; please tap below to return and try again.",
      backHref: backUrl,
      backLabel: "Return to Form",
      variant: "danger"
    });
  }
};

// tr: the page's translator (the Live Plan, multilingual module L2) for the date picker's words; the PDF has none
// and keeps its English.
async function buildPlanViewData(rawDateInput, tr) {
  let sessionDate = parseValidSessionDate(rawDateInput);

  const [{ dates: availableDatesMap, status }, pastSessions, catalog] = await Promise.all([
    getAvailableDates(),
    BhajanSubmission.findAll({
      attributes: [[Sequelize.fn("DISTINCT", Sequelize.col("session_date")), "session_date"]],
      order: [["session_date", "DESC"]],
      limit: 20,
      raw: true
    }),
    getMasterCatalog()
  ]);

  const dateOptionsList = [];
  const seenDates = new Set();
  // A session in words for the picker (redesign R2.4): "Thu 3 Dec 2026 · this Thursday".
  const tp = tr || i18n.translator(i18n.DEFAULT_LOCALE);
  const dayWords = (d) => tp.date(d, "weekdayShortDayMonthYear");

  if (status.isThursdayLiveActive) {
    seenDates.add(status.todayStr);
    dateOptionsList.push({
      date: status.todayStr,
      label: `${dayWords(status.todayStr)} · ${tp.t("plan.pick.today")}`,
      isCurrent: false
    });
  }

  const upcomingThursday = status.openThursday || status.nextThursdayDate;
  if (upcomingThursday && !seenDates.has(upcomingThursday)) {
    seenDates.add(upcomingThursday);
    dateOptionsList.push({
      date: upcomingThursday,
      label: `${dayWords(upcomingThursday)} · ${tp.t("plan.pick.thisThursday")}`,
      isCurrent: false
    });
  }

  availableDatesMap.forEach((meta, d) => {
    if (!seenDates.has(d)) {
      seenDates.add(d);
      dateOptionsList.push({
        date: d,
        label: `${dayWords(d)} · ${meta.desc || (meta.kind ? tp.t(`mark.session.${meta.kind}`) : meta.label)}`,
        isCurrent: false
      });
    }
  });

  pastSessions.forEach((p) => {
    const d = p.session_date;
    if (!seenDates.has(d)) {
      seenDates.add(d);
      dateOptionsList.push({ date: d, label: dayWords(d), isCurrent: false });
    }
  });

  if (!sessionDate) {
    if (status.isThursdayLiveActive) {
      sessionDate = status.todayStr;
    } else {
      const activeAvailable = Array.from(availableDatesMap.keys()).sort();
      if (activeAvailable.length > 0) {
        sessionDate = activeAvailable[0];
      } else if (upcomingThursday) {
        sessionDate = upcomingThursday;
      } else if (pastSessions.length > 0) {
        sessionDate = pastSessions[0].session_date;
      } else {
        sessionDate = getLocalDateStr();
      }
    }
  }

  dateOptionsList.forEach((opt) => {
    opt.isCurrent = opt.date === sessionDate;
  });
  if (!seenDates.has(sessionDate)) {
    dateOptionsList.unshift({ date: sessionDate, label: dayWords(sessionDate), isCurrent: true });
  }

  const [results, sessionAudio] = await Promise.all([
    BhajanSubmission.findAll({ where: { session_date: sessionDate }, raw: true }),
    SessionAudio.findOne({
      where: { session_date: sessionDate, is_published: true },
      include: [{ model: SessionAudioTimestamp, as: "timestamps" }],
      order: [[{ model: SessionAudioTimestamp, as: "timestamps" }, "start_seconds", "ASC"]]
    }).catch((audioErr) => {
      console.warn("Could not load plan session audio:", audioErr.message);
      return null;
    })
  ]);

  const sorted = results.sort(compareLineup);

  const timestampMap = new Map();
  if (sessionAudio && sessionAudio.timestamps) {
    sessionAudio.timestamps.forEach((t) => {
      if (t.submission_id) timestampMap.set(`sub_${t.submission_id}`, t);
      if (t.bhajan_title) timestampMap.set(`title_${normalizeBhajanTitle(t.bhajan_title)}`, t);
    });
  }

  const planItems = [];
  const whatsappItems = [];

  sorted.forEach((item, index) => {
    const stepNum = index + 1;
    const matchedMaster = findMasterForSubmission(catalog, item);
    const sheetFilename = matchedMaster ? matchedMaster.sheet_filename : null;
    const raga = matchedMaster && matchedMaster.raga ? matchedMaster.raga : "";
    const westernKey = getWesternScale(item.scale);
    const deityIcon = getDeityIcon(item.deity);

    const itemTimestamp =
      (item.id && timestampMap.get(`sub_${item.id}`)) ||
      timestampMap.get(`title_${normalizeBhajanTitle(item.title)}`);

    let audioTimeFormatted = "";
    if (itemTimestamp && sessionAudio && sessionAudio.audio_url) {
      const m = Math.floor(itemTimestamp.start_seconds / 60);
      const s = itemTimestamp.start_seconds % 60;
      audioTimeFormatted = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }

    const nameParts = (item.singer_name || "").trim().split(/\s+/);
    const initials =
      nameParts.length > 1
        ? (nameParts[0][0] + nameParts[nameParts.length - 1][0]).toUpperCase()
        : nameParts[0]
          ? nameParts[0].substring(0, 2).toUpperCase()
          : "SB";

    const speedStr = (item.speed || "Medium").toLowerCase();
    let speedIcon = "🎵";
    if (speedStr.includes("fast")) speedIcon = "⚡";
    if (speedStr.includes("slow")) speedIcon = "🕊️";

    planItems.push({
      stepNum,
      id: item.id,
      singerName: item.singer_name,
      partnerName: item.partner_name || "",
      initials,
      title: item.title,
      deity: item.deity,
      deityIcon,
      scale: item.scale || "",
      westernKey,
      speed: item.speed || "Medium",
      speedIcon,
      raga,
      masterId: matchedMaster ? matchedMaster.id : null,
      sheetFilename,
      audioTimestamp: itemTimestamp || null,
      audioTimeFormatted
    });

    const scaleStr = `${item.scale || "N/A"}${westernKey !== "-" ? ` (${westernKey})` : ""}`;
    const tempoDisplay = item.speed
      ? item.speed.charAt(0).toUpperCase() + item.speed.slice(1)
      : "Medium";
    const partnerStr = item.partner_name ? ` (with ${item.partner_name})` : "";

    const waItem = `${index + 1}. [${item.deity}] ${item.title}\n   Singer: ${item.singer_name}${partnerStr}\n   Pitch: ${scaleStr} | Tempo: ${tempoDisplay}`;
    whatsappItems.push(waItem);
  });

  let sessionDateHuman = sessionDate;
  try {
    const [y, m, d] = sessionDate.split("-").map(Number);
    const dateObj = new Date(y, m - 1, d);
    sessionDateHuman = dateObj.toLocaleDateString("en-US", {
      weekday: "long",
      day: "2-digit",
      month: "short",
      year: "numeric"
    });
  } catch (_) {}

  return {
    sessionDate,
    sessionDateHuman,
    planItems,
    dateOptionsList,
    sorted,
    whatsappItems,
    sessionAudio,
    // The session's own entry (a special session's label and description), for the Live Plan's head (redesign R2.4).
    sessionMeta: availableDatesMap.get(sessionDate) || null
  };
}

exports.planView = async (req, res) => {
  try {
    const {
      sessionDate,
      sessionDateHuman,
      planItems,
      dateOptionsList,
      sorted,
      whatsappItems,
      sessionAudio,
      sessionMeta
    } = await buildPlanViewData(req.query.session_date, res.locals.i18n);
    const tr = res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE);
    const t = tr.t;

    const protocol = req.protocol || "http";
    const host = req.get("host") || "localhost:8000";
    const livePlanUrl = `${protocol}://${host}/plan-view?session_date=${sessionDate}`;

    let whatsappText = `*SRI SATHYA SAI SEVA ORGANISATION*\n*BHAJAN PROGRAM – ${sessionDateHuman}*\nTotal Bhajans: ${sorted.length}\n--------------------------------------------------\n\n`;
    whatsappText +=
      whatsappItems.length > 0
        ? whatsappItems.join("\n\n") + "\n\n"
        : "No bhajans scheduled for this date yet.\n\n";
    whatsappText += `--------------------------------------------------\nSai Ram to all Accompanists & Devotees\nLive Plan: ${livePlanUrl}`;
    const whatsappEncoded = encodeURIComponent(whatsappText);

    const isAdmin = Boolean(req.session && (req.session.admin || req.session.adminUserId));

    // The session in words (redesign R2.4): its day, its name and when it starts.
    const [py, pm, pd] = sessionDate.split("-").map(Number);
    const planDay = new Date(Date.UTC(py, pm - 1, pd, 12));
    const isThursdaySession = planDay.getUTCDay() === 4;
    const special = !isThursdaySession && sessionMeta;
    const planTimes = sessionTimes(sessionDate, { special: Boolean(special), description: (sessionMeta && sessionMeta.desc) || "" });

    res.render("plan-view", {
      pageTitle: t("common.tab.plan"),
      page: "plan-view",
      isToday: sessionDate === getLocalDateStr(),
      longDate: tr.date(sessionDate, "weekdayDayMonth"),
      printDate: tr.date(sessionDate, "long"),
      // A special session's own description is the coordinators' words (as written); its kind in the page's language.
      sessionTitle: isThursdaySession
        ? t("plan.title.thursday")
        : (special && (special.desc || (special.kind ? t(`mark.session.${special.kind}`) : special.label))) || t("plan.title.special"),
      startTime: planTimes.startsAt ? tr.date(planTimes.startsAt, "time") : "",
      sessionDate,
      sessionDateHuman,
      planItems,
      dateOptionsList,
      submissionsCount: sorted.length,
      isUpcoming: sessionDate >= getLocalDateStr(),
      isAdmin,
      whatsappText,
      whatsappEncoded,
      sessionAudio
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] planView error:`, error);
    serverFailed(req, res, error, "load the session plan");
  }
};

// A lone carriage return ends a line in a calendar file too, so every kind of line break becomes "\n"
// (audit P2.17: "\r" let typed text start a new calendar property).
function escapeIcsText(val) {
  return String(val || "")
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}
exports.__escapeIcsText = escapeIcsText;

exports.exportSessionIcs = async (req, res) => {
  try {
    const rawDate = typeof req.query.session_date === "string" ? req.query.session_date.trim() : "";
    let sessionDate = isValidCalendarDate(rawDate) ? rawDate : null;
    if (!sessionDate) {
      const { status } = await getAvailableDates();
      sessionDate = status.openThursday || status.nextThursdayDate || getLocalDateStr();
    }

    const submissions = await BhajanSubmission.findAll({
      where: { session_date: sessionDate },
      raw: true
    });
    // The plan's order (services/lineup.js): the calendar file lists the bhajans as the plan page does.
    const sorted = submissions.sort(compareLineup);

    const compactDate = sessionDate.replace(/-/g, "");
    const dtStamp = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
    const linesText =
      sorted.length > 0
        ? sorted
            .map((item, idx) => `${idx + 1}. [${item.deity}] ${item.title} - ${item.singer_name} (${item.scale || "N/A"})`)
            .join("\n")
        : "Thursday Evening Satsang Bhajan Offerings (7:30 PM - 8:30 PM IST)";

    const icsContent = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//SSSSO Gandhinagar//Bhajan Planner//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      "BEGIN:VTIMEZONE",
      "TZID:Asia/Kolkata",
      "X-LIC-LOCATION:Asia/Kolkata",
      "BEGIN:STANDARD",
      "TZOFFSETFROM:+0530",
      "TZOFFSETTO:+0530",
      "TZNAME:IST",
      "DTSTART:19700101T000000",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      `UID:bhajan-session-${compactDate}@bhajanplanner.ssssogandhinagar`,
      `DTSTAMP:${dtStamp}`,
      `DTSTART;TZID=Asia/Kolkata:${compactDate}T193000`,
      `DTEND;TZID=Asia/Kolkata:${compactDate}T203000`,
      `SUMMARY:${escapeIcsText(`Sai Bhajan Session (${sessionDate})`)}`,
      `DESCRIPTION:${escapeIcsText(linesText)}`,
      `LOCATION:${escapeIcsText("Sri Sathya Sai Seva Organisation, Gandhinagar")}`,
      "BEGIN:VALARM",
      "TRIGGER:-PT60M",
      "ACTION:DISPLAY",
      "DESCRIPTION:Sai Bhajan Session starts in 1 hour",
      "END:VALARM",
      "END:VEVENT",
      "END:VCALENDAR"
    ].join("\r\n");

    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="bhajan-session-${sessionDate}.ics"`);
    res.send(icsContent);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] exportSessionIcs error:`, error);
    serverFailed(req, res, error, "export the calendar event");
  }
};

// A plan's PDF is built once and reused while the plan stays the same (audit P2.13: each request used
// to render it again). The key is the plan's content, so any change to it gives a new PDF.
const PDF_CACHE_MAX = 20;
const PDF_CACHE_MS = 10 * 60 * 1000;
const pdfCache = new Map();

async function cachedPlanPdf(sessionDate, sessionDateHuman, planItems) {
  const key = require("crypto")
    .createHash("sha256")
    .update(JSON.stringify([sessionDate, sessionDateHuman, planItems]))
    .digest("hex");
  const hit = pdfCache.get(key);
  if (hit && Date.now() - hit.at < PDF_CACHE_MS) return hit.pdf;
  const pdf = await generateSessionPlanPdf({ sessionDate, sessionDateHuman, planItems });
  pdfBuilds += 1;
  pdfCache.delete(key);
  pdfCache.set(key, { pdf, at: Date.now() });
  while (pdfCache.size > PDF_CACHE_MAX) pdfCache.delete(pdfCache.keys().next().value);
  return pdf;
}
let pdfBuilds = 0;
exports.__planPdfBuilds = () => pdfBuilds;

exports.exportSessionPdf = async (req, res) => {
  try {
    const { sessionDate, sessionDateHuman, planItems } = await buildPlanViewData(
      req.query.session_date
    );
    const pdfBuffer = await cachedPlanPdf(sessionDate, sessionDateHuman, planItems);
    const isDownload = req.query.download === "1";
    const disposition = isDownload ? "attachment" : "inline";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `${disposition}; filename="Bhajan_Plan_${sessionDate}.pdf"`
    );
    res.setHeader("Cache-Control", "no-store");
    return res.send(pdfBuffer);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] exportSessionPdf error:`, error);
    return serverFailed(req, res, error, "make the session PDF");
  }
};

exports.getPlan = async (req, res) => {
  try {
    const { session_date } = req.params;

    const results = await BhajanSubmission.findAll({
      where: { session_date },
      raw: true
    });

    const sorted = results.sort(compareLineup);

    const plan = sorted.map((item, index) => ({
      order: index + 1,
      session_date: item.session_date,
      singer: item.singer_name,
      partner: item.partner_name,
      title: item.title,
      deity: item.deity,
      scale: item.scale,
      speed: item.speed
    }));

    res.json(plan);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] getPlan error:`, error);
    res.status(500).json({ error: "Failed to retrieve session plan." });
  }
};

exports.sessionLink = async (req, res) => {
  try {
    let sessionDate = req.query.session_date || req.query.date;
    const { status: thuStatus } = await getAvailableDates();

    if (!sessionDate) {
      sessionDate = thuStatus.openThursday;
    }

    if (!sessionDate) {
      return res.redirect("/database");
    }

    const todayStr = getLocalDateStr();
    const isPastOrToday = todayStr >= sessionDate;

    const [sYear, sMonth, sDay] = sessionDate.split("-").map(Number);
    const dayOfWeek = new Date(sYear, sMonth - 1, sDay).getDay();
    const isThursday = dayOfWeek === 4;

    const [meta, permission] = await Promise.all([
      SessionMeta.findByPk(sessionDate, { raw: true }),
      SessionPermission.findByPk(sessionDate, { raw: true })
    ]);

    const isManuallyLocked = Boolean(meta && meta.is_locked);
    const isNextThuUnopened =
      sessionDate === thuStatus.nextThursdayDate && thuStatus.opensAt8pmToday;

    if (isPastOrToday || isManuallyLocked || isNextThuUnopened || (!isThursday && !permission)) {
      return res.redirect("/database");
    }

    return res.redirect(`/submit-form?session_date=${sessionDate}`);
  } catch (error) {
    console.error("sessionLink error:", error);
    res.redirect("/database");
  }
};
