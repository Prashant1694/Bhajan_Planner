const { Sequelize } = require("sequelize");
const sequelize = require("../config/database");
const activityService = require("../services/activityService");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionPermission = require("../models/SessionPermission");
const SessionMeta = require("../models/SessionMeta");
const DeityRule = require("../models/DeityRule");
const AdminUser = require("../models/AdminUser");
const Singer = require("../models/Singer");
const SessionAudio = require("../models/SessionAudio");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
const bcrypt = require("bcrypt");
const path = require("path");
const { getAvailableDates, ruleLimits, DEFAULT_MIN_REQUIRED, DEFAULT_MAX_ALLOWED } = require("../services/plannerService");
const {
  isValidCalendarDate,
  validateCopySession,
  validateUpdatePermission,
  validateReorder,
  validateToggleLock,
  validateAdminSubmissionEdit
} = require("../services/validators");
const { createBackup, getOrGenerateBackup } = require("../services/backupService");
const {
  getLocalDateStr,
  deityOrderKey,
  DEITY_ORDER,
  getWesternScale,
  getDeityIcon,
  getMissingBhajanTitles,
  invalidateMissingCount
} = require("../services/helpers");
const {
  getMasterCatalog,
  normalizeTitleKey,
  findMasterByTitle,
  findMasterForSubmission
} = require("../services/catalogCache");
const { recordAudit } = require("../services/auditLog");
const entryChanges = require("../services/entryChanges");
const appSettings = require("../services/appSettings");
const { sendError, serverFailed } = require("../services/errorResponse");
const { sessionTimes, addDays } = require("../services/sessionTimes");
const LiveStream = require("../models/LiveStream");
const {
  previewSessionImport,
  commitSessionImport,
  ImportChangedError
} = require("../services/sessionImportService");

exports.dashboard = async (req, res) => {
  try {
    const today = new Date();
    const year = parseInt(req.query.year, 10) || today.getFullYear();
    const month = parseInt(req.query.month, 10) || today.getMonth() + 1;

    const startDateStr = `${year}-${String(month).padStart(2, "0")}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDateStr = `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

    const [
      submissions,
      permissions,
      totalSessions,
      catalog,
      totalSingers,
      nextSession,
      recentActivity
    ] = await Promise.all([
      BhajanSubmission.findAll({
        attributes: ["session_date"],
        where: {
          session_date: {
            [Sequelize.Op.between]: [startDateStr, endDateStr]
          }
        },
        raw: true
      }),
      SessionPermission.findAll({
        where: {
          date: {
            [Sequelize.Op.between]: [startDateStr, endDateStr]
          }
        },
        raw: true
      }),
      SessionMeta.count(),
      getMasterCatalog(),
      BhajanSubmission.count({
        distinct: true,
        col: "singer_name"
      }),
      SessionPermission.findOne({
        where: {
          date: {
            [Sequelize.Op.gte]: getLocalDateStr()
          }
        },
        order: [["date", "ASC"]]
      }),
      activityService.getRecent(10)
    ]);

    const totalBhajans = catalog.lightRows.length;
    // The month's cancelled sessions (release plan S8d).
    const cancelledDays = new Set(
      (
        await SessionMeta.findAll({
          where: { session_date: { [Sequelize.Op.between]: [startDateStr, endDateStr] }, cancelled_at: { [Sequelize.Op.ne]: null } },
          attributes: ["session_date"],
          raw: true
        })
      ).map((row) => String(row.session_date))
    );
    const permissionMap = {};
    const descriptionMap = {};

    permissions.forEach((p) => {
      permissionMap[p.date] = p.type;
      descriptionMap[p.date] = p.description;
    });

    const eventCounts = {};
    submissions.forEach((s) => {
      eventCounts[s.session_date] = (eventCounts[s.session_date] || 0) + 1;
    });

    const monthNames = [
      "January",
      "February",
      "March",
      "April",
      "May",
      "June",
      "July",
      "August",
      "September",
      "October",
      "November",
      "December"
    ];

    const currentMonthName = monthNames[month - 1];
    const daysInMonth = new Date(year, month, 0).getDate();
    const firstDayIndex = new Date(year, month - 1, 1).getDay();

    const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const calendarDays = [];

    const todayDate = new Date();
    const isCurrentMonth = todayDate.getFullYear() === year && todayDate.getMonth() + 1 === month;
    const todayStrGlobal = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, "0")}-${String(todayDate.getDate()).padStart(2, "0")}`;

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const count = eventCounts[dateStr] || 0;
      const perm = permissionMap[dateStr];
      const desc = descriptionMap[dateStr] || "";

      const dow = new Date(year, month - 1, day).getDay();
      const isThursday = dow === 4;
      const isPast = dateStr < todayStrGlobal;

      let colorClass = "day-none";
      let pillText = count ? `${count} Bhajans` : "";
      let pillClass = "";

      if (perm === "special") {
        colorClass = "day-special";
      } else if (perm === "festival") {
        colorClass = "day-festival-perm";
      } else if (count > 0) {
        colorClass = isThursday ? "day-thursday" : "day-festival";
      } else if (isThursday && !isPast) {
        colorClass = "day-thursday-upcoming";
        pillText = "Thursday Session";
        pillClass = "pill-muted";
      } else if (isThursday && isPast) {
        colorClass = "day-thursday-missed";
        pillText = "Missed Session";
        pillClass = "pill-missed";
      }

      let mobileIndicatorText = "";
      let mobileIndicatorClass = "";
      if (count > 0) {
        mobileIndicatorText = String(count);
        mobileIndicatorClass = "mobile-count-pill";
      } else if (isThursday && !isPast) {
        mobileIndicatorText = "Thu";
        mobileIndicatorClass = "mobile-thu-indicator";
      } else if (isThursday && isPast) {
        mobileIndicatorText = "✕";
        mobileIndicatorClass = "mobile-missed-indicator";
      }

      calendarDays.push({
        day,
        dateStr,
        perm: perm || "",
        cancelled: cancelledDays.has(dateStr),
        desc,
        colorClass,
        isToday: isCurrentMonth && todayDate.getDate() === day,
        pillText,
        pillClass,
        mobileIndicatorText,
        mobileIndicatorClass
      });
    }

    const calendarData = {
      weekdays,
      leadingEmptyCount: firstDayIndex,
      days: calendarDays
    };

    // Build 1-tap WhatsApp open-slot reminder summary for next open Thursday
    let openSlotSummary = null;
    try {
      const { dates: availDates, status: thuStatus } = await getAvailableDates();
      const targetDate = thuStatus.openThursday || thuStatus.nextThursdayDate || Array.from(availDates.keys()).sort()[0];
      if (targetDate) {
        const [targetSubs, targetRules, defaultRules] = await Promise.all([
          BhajanSubmission.findAll({
            attributes: ["deity"],
            where: { session_date: targetDate },
            raw: true
          }),
          DeityRule.findAll({ where: { session_date: targetDate }, raw: true }),
          DeityRule.findAll({ where: { session_date: "default" }, raw: true })
        ]);
        const activeRules = targetRules.length > 0 ? targetRules : defaultRules;
        const deityCounts = {};
        targetSubs.forEach((s) => {
          const d = (s.deity || "").trim().toLowerCase();
          if (d) deityCounts[d] = (deityCounts[d] || 0) + 1;
        });
        const neededDeities = activeRules
          .filter((r) => (r.min_required || 0) > (deityCounts[(r.deity_name || "").trim().toLowerCase()] || 0))
          .map((r) => r.deity_name);

        const protocol = req.protocol || "https";
        const host = req.get("host") || "bhajanplanner.app";
        const submitUrl = `${protocol}://${host}/submit-form?session_date=${encodeURIComponent(targetDate)}`;
        const neededLine =
          neededDeities.length > 0
            ? `Needed categories: ${neededDeities.join(", ")}.`
            : "All mandatory deities covered — additional devotional offerings welcome!";
        const openSlotWhatsappText = `Sai Ram! Bhajan slots are open for ${targetDate} (Thursday 7:30 PM).\nBooked so far: ${targetSubs.length} bhajan(s).\n${neededLine}\nSubmit your bhajan here: ${submitUrl}`;
        openSlotSummary = {
          targetDate,
          totalBooked: targetSubs.length,
          neededDeities,
          openSlotWhatsappText,
          openSlotWhatsappEncoded: encodeURIComponent(openSlotWhatsappText)
        };
      }
    } catch (_) {}

    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextYear = month === 12 ? year + 1 : year;

    res.render("admin-dashboard", {
      page: "dashboard",
      pageTitle: "Dashboard",
      isAdminPage: true,
      year,
      month,
      currentMonthName,
      calendarData,
      openSlotSummary,
      prevMonth,
      prevYear,
      nextMonth,
      nextYear,
      eventCounts,
      permissionMap,
      descriptionMap,
      stats: {
        totalSessions,
        totalBhajans,
        totalSingers,
        nextSession
      },
      recentActivity
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] admin dashboard error:`, error);
    serverFailed(req, res, error, "load the admin dashboard");
  }
};

exports.sessionView = async (req, res) => {
  try {
    const { date } = req.params;
    if (!isValidCalendarDate(date)) {
      return res.status(400).render("admin-error", {
        statusCode: 400,
        errorTitle: "Not a session date",
        errorMessage: "A session's date is written year-month-day, like 2026-11-12.",
        technicalDetail: "Invalid session_date parameter",
        backUrl: "/admin",
        isAdminPage: true,
        pageTitle: "Not a session date"
      });
    }

    const [submissions, meta, sessionPerm, catalog, recentSessions, sessionAudio] =
      await Promise.all([
        BhajanSubmission.findAll({ where: { session_date: date } }),
        SessionMeta.findByPk(date),
        SessionPermission.findByPk(date),
        getMasterCatalog(),
        BhajanSubmission.findAll({
          attributes: ["session_date", [Sequelize.fn("COUNT", Sequelize.col("id")), "bhajan_count"]],
          where: { session_date: { [Sequelize.Op.ne]: date } },
          group: ["session_date"],
          order: [["session_date", "DESC"]],
          limit: 12,
          raw: true
        }),
        SessionAudio.findOne({
          where: { session_date: date },
          include: [{ model: SessionAudioTimestamp, as: "timestamps" }],
          order: [[{ model: SessionAudioTimestamp, as: "timestamps" }, "start_seconds", "ASC"]]
        }).catch((audioErr) => {
          console.warn("Could not load session audio:", audioErr.message);
          return null;
        })
      ]);

    const sorted = submissions.sort((a, b) => {
      if (a.list_order > 0 || b.list_order > 0) {
        if (a.list_order === 0) return 1;
        if (b.list_order === 0) return -1;
        return a.list_order - b.list_order;
      }
      const deityCompare = deityOrderKey(a.deity) - deityOrderKey(b.deity);
      if (deityCompare !== 0) return deityCompare;
      return a.singer_name.toLowerCase().localeCompare(b.singer_name.toLowerCase());
    });

    const isLocked = meta ? meta.is_locked : false;

    const enrichedSubmissions = sorted.map((sub, idx) => {
      const plain = sub.get ? sub.get({ plain: true }) : { ...sub };
      const matched = findMasterForSubmission(catalog, plain);
      if (matched) plain.sheet_filename = matched.sheet_filename || null;
      // The lyrics link only for an entry that is in the catalogue now: a stored id of an archived
      // bhajan would link to a page that says it has been archived.
      plain.master_id = matched ? matched.id : null;
      plain.displayOrder = idx + 1;
      plain.westernScale = getWesternScale(plain.scale);
      plain.deityIcon = getDeityIcon(plain.deity);
      return plain;
    });

    let humanDate = date;
    let dayOfWeek = "";
    try {
      const [y, m, d] = date.split("-").map(Number);
      const dateObj = new Date(y, m - 1, d);
      dayOfWeek = dateObj.toLocaleDateString("en-US", { weekday: "long" });
      humanDate = dateObj.toLocaleDateString("en-US", {
        weekday: "long",
        day: "numeric",
        month: "short",
        year: "numeric"
      });
    } catch (_) {}

    const uniqueSingers = new Set(
      enrichedSubmissions.map((s) =>
        String(s.singer_name || "")
          .trim()
          .toLowerCase()
      )
    ).size;
    const deityCounts = {};
    const speedCounts = { slow: 0, medium: 0, fast: 0 };

    enrichedSubmissions.forEach((s) => {
      const d = s.deity || "Unknown";
      deityCounts[d] = (deityCounts[d] || 0) + 1;
      const sp = (s.speed || "medium").toLowerCase();
      if (speedCounts[sp] !== undefined) speedCounts[sp]++;
      else speedCounts.medium++;
    });

    const uniqueDeities = Object.keys(deityCounts).length;
    const speedBreakdown = {
      med: speedCounts.medium,
      fast: speedCounts.fast,
      slow: speedCounts.slow
    };

    const ganeshaOpening =
      enrichedSubmissions.length > 0 &&
      String(enrichedSubmissions[0].deity || "")
        .toLowerCase()
        .includes("ganesh");
    // The deity rules of this date as Mark reads them (its own, else the usual ones): "Before you lock" checked for a
    // Sai bhajan whatever the rules said (release plan S3.5).
    const [dateRules, usualRules] = await Promise.all([
      DeityRule.findAll({ where: { session_date: date }, raw: true }),
      DeityRule.findAll({ where: { session_date: "default" }, raw: true })
    ]);
    const rulesInForce = dateRules.length ? dateRules : usualRules;
    const markedPerDeity = new Map();
    enrichedSubmissions.forEach((s) => {
      const deity = String(s.deity || "").trim();
      markedPerDeity.set(deity, (markedPerDeity.get(deity) || 0) + 1);
    });
    const ruleShortfalls = [];
    const ruleExcess = [];
    DEITY_ORDER.forEach((deity) => {
      const { min, max } = ruleLimits(rulesInForce.find((r) => r.deity_name === deity));
      const marked = markedPerDeity.get(deity) || 0;
      if (marked < min) ruleShortfalls.push({ deity, marked, needed: min });
      if (marked > max) ruleExcess.push({ deity, marked, allowed: max });
    });

    const consecutiveRepeats = [];
    const consecutiveSingerRepeats = [];
    const duplicateRagas = [];
    for (let i = 0; i < enrichedSubmissions.length - 1; i++) {
      const cur = enrichedSubmissions[i];
      const nxt = enrichedSubmissions[i + 1];
      if (String(cur.deity || "").toLowerCase() === String(nxt.deity || "").toLowerCase()) {
        consecutiveRepeats.push({
          index1: i + 1,
          index2: i + 2,
          deity: cur.deity,
          song1: cur.title,
          song2: nxt.title
        });
      }
      if (
        cur.singer_name &&
        nxt.singer_name &&
        cur.singer_name.trim().toLowerCase() === nxt.singer_name.trim().toLowerCase()
      ) {
        consecutiveSingerRepeats.push({
          index1: i + 1,
          index2: i + 2,
          singer: cur.singer_name
        });
      }
      const curMaster = cur.master_id ? catalog.fullById.get(cur.master_id) : null;
      const nxtMaster = nxt.master_id ? catalog.fullById.get(nxt.master_id) : null;
      if (
        curMaster &&
        nxtMaster &&
        curMaster.raga &&
        nxtMaster.raga &&
        curMaster.raga.trim().toLowerCase() === nxtMaster.raga.trim().toLowerCase()
      ) {
        duplicateRagas.push({
          index1: i + 1,
          index2: i + 2,
          raga: curMaster.raga
        });
      }
    }

    // Sung recently (in the days before this session the Rules page sets, as Mark counts them: release plan S3.6)
    // + singers away that day: by name for the console (2026-12-07; the active ones, A to Z), and those with a bhajan
    // marked that day as a check.
    const recentRepeatTitles = [];
    const unavailableConflicts = [];
    const awayThatDay = [];
    const recentDays = await appSettings.recentlySungDays();
    try {
      const [priorRows, allSingers] = await Promise.all([
        BhajanSubmission.findAll({
          attributes: ["session_date", "title", "master_id"],
          where: { session_date: { [Sequelize.Op.lt]: date, [Sequelize.Op.gte]: addDays(date, -recentDays) } },
          order: [["session_date", "DESC"]],
          raw: true
        }),
        Singer.findAll({
          attributes: ["name", "unavailable_dates", "is_active"],
          where: { unavailable_dates: { [Sequelize.Op.ne]: null } },
          order: [["name", "ASC"]],
          raw: true
        })
      ]);

      const priorTitleToDate = new Map();
      const priorMasterToDate = new Map();
      priorRows.forEach((r) => {
        const norm = normalizeTitleKey(r.title || "");
        if (norm && !priorTitleToDate.has(norm)) {
          priorTitleToDate.set(norm, r.session_date);
        }
        if (r.master_id && !priorMasterToDate.has(Number(r.master_id))) {
          priorMasterToDate.set(Number(r.master_id), r.session_date);
        }
      });

      enrichedSubmissions.forEach((s) => {
        const norm = normalizeTitleKey(s.title || "");
        // By catalogue id first: the same bhajan counts even if its title was corrected since.
        const lastSungDate =
          (s.master_id && priorMasterToDate.get(Number(s.master_id))) ||
          (norm && priorTitleToDate.get(norm));
        if (lastSungDate) {
          recentRepeatTitles.push({
            title: s.title,
            lastSungDate
          });
        }
      });

      const unavailableSet = new Set();
      allSingers.forEach((sg) => {
        try {
          const arr = JSON.parse(sg.unavailable_dates || "[]");
          if (Array.isArray(arr) && arr.includes(date)) {
            unavailableSet.add((sg.name || "").trim().toLowerCase());
            if (!require("../services/notMarked").isInactive(sg) && sg.name) awayThatDay.push(sg.name);
          }
        } catch (_) {}
      });

      enrichedSubmissions.forEach((s) => {
        const singerLower = (s.singer_name || "").trim().toLowerCase();
        const partnerLower = (s.partner_name || "").trim().toLowerCase();
        if (singerLower && unavailableSet.has(singerLower)) {
          unavailableConflicts.push({ singer: s.singer_name, title: s.title });
        } else if (partnerLower && unavailableSet.has(partnerLower)) {
          unavailableConflicts.push({ singer: s.partner_name, title: s.title });
        }
      });
    } catch (_) {}

    const protocol = req.protocol || "http";
    const host = req.get("host") || "localhost:8000";
    const livePlanUrl = `${protocol}://${host}/plan-view?session_date=${date}`;

    const whatsappItems = enrichedSubmissions.map((item, idx) => {
      const scaleStr = item.scale
        ? `${item.scale}${item.westernScale && item.westernScale !== "-" ? ` (${item.westernScale})` : ""}`
        : "N/A";
      const speedStr = item.speed
        ? item.speed.charAt(0).toUpperCase() + item.speed.slice(1)
        : "Medium";
      const partnerStr = item.partner_name ? ` (with ${item.partner_name})` : "";

      return `${idx + 1}. [${item.deity}] ${item.title}\n   Singer: ${item.singer_name}${partnerStr}\n   Pitch: ${scaleStr} | Tempo: ${speedStr}`;
    });

    let whatsappText = `*SRI SATHYA SAI SEVA ORGANISATION*\n*BHAJAN SESSION – ${humanDate}*\nTotal Bhajans: ${enrichedSubmissions.length}\n--------------------------------------------------\n\n`;
    whatsappText +=
      whatsappItems.length > 0
        ? whatsappItems.join("\n\n") + "\n\n"
        : "No bhajans scheduled for this date yet.\n\n";
    whatsappText += `--------------------------------------------------\nSai Ram to all Accompanists & Devotees\nLive Plan: ${livePlanUrl}`;
    const whatsappEncoded = encodeURIComponent(whatsappText);

    const isUpcoming = date >= getLocalDateStr();

    // Cancelled or moved, and who plays (release plan S8d, S8e).
    const cancellation = await require("../services/sessionCancel")
      .cancellationOf(date)
      .catch(() => null);
    let accompanists = {};
    try {
      accompanists = JSON.parse((meta && meta.accompanists) || "{}") || {};
    } catch {
      accompanists = {};
    }

    // The console's banner and numbers (redesign R4.2): when the session starts, and the listeners at the last stream
    // on or before this date.
    const times = sessionTimes(date, {
      special: Boolean(sessionPerm),
      description: sessionPerm ? sessionPerm.description : ""
    });
    // Where marking stands for singers, by the same rule as the sidebar's card (release plan S2.5): the banner said
    // "Marking open" on the session day and before next Thursday's marking opened at 8 PM.
    const { stateOf, STATE_WORDS } = require("../services/nextSession");
    const markingState = cancellation ? "cancelled" : isUpcoming ? stateOf(date, times, new Date(), getLocalDateStr(), Boolean(isLocked)) : null;
    // (The console keeps its "Marking locked": the sidebar's card has room for "Locked" only.)
    const markingWords = markingState === "cancelled" ? "Cancelled" : markingState === "locked" ? "Marking locked" : markingState ? STATE_WORDS[markingState] : "";
    // While marking is open: who has not marked yet, to remind (release plan S8a).
    const notMarked = markingState === "open" ? await require("../services/notMarked").notMarkedFor(date).catch(() => null) : null;
    // A notice from the last action on this session (a copy, a removal with its Undo), shown once.
    let consoleNotice = null;
    if (req.session && req.session.consoleNotice && req.session.consoleNotice.date === date) {
      consoleNotice = req.session.consoleNotice;
      delete req.session.consoleNotice;
    }
    const startTime = times.startsAt
      ? times.startsAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })
      : "";
    const lastStream = await LiveStream.findOne({
      where: { session_date: { [Sequelize.Op.lte]: date }, started_at: { [Sequelize.Op.ne]: null } },
      attributes: ["session_date", "peak_listeners"],
      order: [["started_at", "DESC"]],
      raw: true
    }).catch(() => null);

    res.render("admin-session-view", {
      date,
      startTime,
      lastStream,
      humanDate,
      dayOfWeek,
      sessionPerm,
      submissions: enrichedSubmissions,
      isLocked,
      isUpcoming,
      markingState,
      markingWords,
      notMarked,
      cancellation,
      accompanists,
      consoleNotice,
      sessionAudio,
      totalBhajans: enrichedSubmissions.length,
      uniqueSingers,
      uniqueDeities,
      speedBreakdown,
      deityCounts,
      speedCounts,
      ganeshaOpening,
      ruleShortfalls,
      ruleExcess,
      recentDays,
      consecutiveRepeats,
      consecutiveSingerRepeats,
      duplicateRagas,
      recentRepeatTitles,
      unavailableConflicts,
      awayThatDay,
      whatsappText,
      whatsappEncoded,
      livePlanUrl,
      recentSessions,
      pageTitle: `Session · ${humanDate || date}`,
      isAdminPage: true,
      page: "sessions"
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] sessionView error:`, error);
    serverFailed(req, res, error, "load this session");
  }
};

exports.editSubmissionForm = async (req, res) => {
  try {
    const submission = await BhajanSubmission.findByPk(req.params.id);
    if (!submission) {
      return res.status(404).render("admin-error", {
        statusCode: 404,
        errorTitle: "Entry not found",
        errorMessage: "That bhajan entry is not there any more: it may have been deleted.",
        technicalDetail: "Entry not found",
        backUrl: "/admin",
        isAdminPage: true,
        pageTitle: "Entry not found"
      });
    }
    res.render("admin-edit-submission", {
      s: submission,
      deities: DEITY_ORDER,
      error: null,
      pageTitle: "Edit the entry",
      isAdminPage: true,
      page: "sessions"
    });
  } catch (error) {
    serverFailed(req, res, error, "open this submission for editing");
  }
};

exports.updateSubmission = async (req, res) => {
  try {
    const submission = await BhajanSubmission.findByPk(req.params.id);
    if (!submission) {
      return res.status(404).render("admin-error", {
        statusCode: 404,
        errorTitle: "Entry not found",
        errorMessage: "That bhajan entry is not there any more: it may have been deleted.",
        technicalDetail: "Entry not found",
        backUrl: "/admin",
        isAdminPage: true,
        pageTitle: "Entry not found"
      });
    }

    const validation = validateAdminSubmissionEdit(req.body);
    if (!validation.valid) {
      const mergedDraft = {
        ...submission.toJSON(),
        session_date: (req.body.session_date || submission.session_date || "").toString().trim(),
        singer_name: (req.body.singer_name ?? submission.singer_name ?? "").toString(),
        partner_name: (req.body.partner_name ?? submission.partner_name ?? "").toString(),
        title: (req.body.title ?? submission.title ?? "").toString(),
        deity: (req.body.deity ?? submission.deity ?? "").toString(),
        scale: (req.body.scale ?? submission.scale ?? "").toString(),
        speed: (req.body.speed ?? submission.speed ?? "medium").toString(),
        raga: (req.body.raga ?? submission.raga ?? "").toString()
      };
      return res.status(400).render("admin-edit-submission", {
        s: mergedDraft,
        deities: DEITY_ORDER,
        error: validation.errors.join(" "),
        pageTitle: "Edit the entry",
        isAdminPage: true,
        page: "sessions"
      });
    }

    const changes = { ...validation.data };
    // The deity from the list (release plan S3.2: a typed "ganesh" made a deity the rules and counts did not know);
    // an older entry keeps the one it has.
    if (!DEITY_ORDER.includes(changes.deity) && changes.deity !== submission.deity) {
      return res.status(400).render("admin-edit-submission", {
        s: { ...submission.toJSON(), ...changes },
        deities: DEITY_ORDER,
        error: "Choose the deity from the list.",
        pageTitle: "Edit the entry",
        isAdminPage: true,
        page: "sessions"
      });
    }
    // A new title is a different bhajan: link it to its catalogue entry, or to none.
    if (String(changes.title || "").trim() !== String(submission.title || "").trim()) {
      const master = findMasterByTitle(await getMasterCatalog(), changes.title);
      changes.master_id = master ? master.id : null;
    }
    const before = submission.toJSON();
    await submission.update(changes);
    invalidateMissingCount();
    // Recorded with what changed, and the singers on it told when it is still to come (release plan S3.7, S3.8).
    const after = submission.toJSON();
    const what = entryChanges.describeChanges(before, after);
    if (what) {
      await recordAudit(req, "ENTRY_EDIT", `entry ${submission.id} (${before.session_date})`, what);
      if (entryChanges.singersCare(before, after)) await entryChanges.tellSingers("changed", before, after);
    }
    res.redirect(`/admin/date/${validation.data.session_date}`);
  } catch (error) {
    serverFailed(req, res, error, "save the submission");
  }
};

// Cancel or move a session, and put it back (release plan S8d; services/sessionCancel.js). Every admin, as making a
// special session is; every phone is told, and the audit log keeps it.
const longDay = (ymd) => {
  const [y, m, d] = String(ymd).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
};
function consoleNoticeTo(req, res, date, text) {
  if (req.session) req.session.consoleNotice = { date, text };
  res.redirect(`/admin/date/${date}`);
}

exports.cancelSession = async (req, res) => {
  const date = String(req.params.date || "");
  if (!isValidCalendarDate(date)) return res.redirect("/admin");
  try {
    const { cancelSession, tellEveryone } = require("../services/sessionCancel");
    const body = req.body || {};
    const moveTo = String(body.move_to || "").trim();
    const moving = body.mode ? body.mode === "move" : Boolean(moveTo);
    if (moving && !moveTo) return consoleNoticeTo(req, res, date, "Choose the day to move it to.");
    const result = await cancelSession(date, { note: body.note, moveTo: moving ? moveTo : "" });
    if (result.error) return consoleNoticeTo(req, res, date, result.error);
    await tellEveryone(result.movedTo ? "moved" : "cancelled", date, { note: result.note, movedTo: result.movedTo, at: result.at });
    const count = `${result.entries} ${result.entries === 1 ? "bhajan" : "bhajans"}`;
    await recordAudit(
      req,
      result.movedTo ? "SESSION_MOVE" : "SESSION_CANCEL",
      `session ${date}`,
      [result.movedTo ? `moved to ${result.movedTo}` : "cancelled", count, result.note].filter(Boolean).join("; ")
    );
    consoleNoticeTo(
      req,
      res,
      date,
      result.movedTo
        ? `Moved to ${longDay(result.movedTo)}: its ${count} went with it${result.createdSession ? ", and that day is a Special Session now" : ""}. Every phone was told.`
        : `Cancelled. Every phone was told.${result.entries ? ` Its ${count} are put aside; they come back if you restore the session.` : ""}`
    );
  } catch (error) {
    console.error(`[Req ${req.id || ""}] cancelSession error:`, error);
    consoleNoticeTo(req, res, date, "The session could not be cancelled. Try again.");
  }
};

exports.restoreSession = async (req, res) => {
  const date = String(req.params.date || "");
  if (!isValidCalendarDate(date)) return res.redirect("/admin");
  try {
    const { restoreSession, tellEveryone } = require("../services/sessionCancel");
    const result = await restoreSession(date);
    if (result.error) return consoleNoticeTo(req, res, date, result.error);
    const upcoming = date >= getLocalDateStr();
    if (upcoming) await tellEveryone("restored", date, {});
    await recordAudit(req, "SESSION_RESTORE", `session ${date}`, `${result.back} bhajans back`);
    const back = result.back ? `: its ${result.back} ${result.back === 1 ? "bhajan is" : "bhajans are"} back` : "";
    const moved = result.movedTo ? ` The bhajans moved to ${longDay(result.movedTo)} stay there.` : "";
    consoleNoticeTo(req, res, date, `The session is on again${back}.${moved}${upcoming ? " Every phone was told." : ""}`);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] restoreSession error:`, error);
    consoleNoticeTo(req, res, date, "The session could not be restored. Try again.");
  }
};

// Who plays the harmonium and the tabla (release plan S8e): on the Live Plan and its PDF. A name emptied is gone.
const ACCOMPANIST_KEYS = ["harmonium", "tabla", "other"];
exports.saveAccompanists = async (req, res) => {
  const date = String(req.params.date || "");
  if (!isValidCalendarDate(date)) return res.redirect("/admin");
  try {
    const body = req.body || {};
    const value = {};
    for (const key of ACCOMPANIST_KEYS) {
      const name = String(body[key] || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      if (name) value[key] = name;
    }
    const [meta] = await SessionMeta.findOrCreate({ where: { session_date: date }, defaults: { is_locked: false } });
    await meta.update({ accompanists: Object.keys(value).length ? JSON.stringify(value) : null });
    consoleNoticeTo(req, res, date, Object.keys(value).length ? "Saved who plays." : "Who plays is cleared.");
  } catch (error) {
    console.error(`[Req ${req.id || ""}] saveAccompanists error:`, error);
    consoleNoticeTo(req, res, date, "Who plays could not be saved. Try again.");
  }
};

// The session history as a spreadsheet (release plan S8f; services/historyExport.js), all of it or ?from=&to=.
exports.exportHistory = async (req, res) => {
  try {
    const { historyWorkbook } = require("../services/historyExport");
    const { workbook } = await historyWorkbook({ from: String(req.query.from || ""), to: String(req.query.to || "") });
    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader("Content-Disposition", `attachment; filename=bhajan-history-${getLocalDateStr()}.xlsx`);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Cache-Control", "no-store");
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error(`[Req ${req.id || ""}] exportHistory error:`, error);
    serverFailed(req, res, error, "export the session history");
  }
};

// "Remind them" under the console's "Not marked yet" (release plan S8a): a push of their own to each singer ticked,
// while marking is open; at most one a day to each. The console says who got it and who has no phone to get it on.
exports.remindNotMarked = async (req, res) => {
  const date = String(req.params.date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.redirect("/admin");
  const back = `/admin/date/${date}`;
  const notice = (text) => {
    if (req.session) req.session.consoleNotice = { date, text };
    res.redirect(back);
  };
  try {
    const { markingIsOpen, remindNotMarked } = require("../services/notMarked");
    if (!(await markingIsOpen(date))) return notice("Marking is not open for this session: no reminder was sent.");
    const raw = req.body ? req.body.singer_ids : null;
    const ids = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return notice("Tick the singers to remind first.");
    const result = await remindNotMarked(date, ids);
    const people = (list) => `${list.length} ${list.length === 1 ? "singer" : "singers"}`;
    const parts = [];
    if (result.sent.length) parts.push(`Reminder sent to ${people(result.sent)}.`);
    if (result.noPhone.length) parts.push(`No phone with reminders on for ${result.noPhone.join(", ")}: they see it in the app's bell only.`);
    if (result.already.length) parts.push(`Already reminded today: ${result.already.join(", ")}.`);
    if (result.skipped) parts.push(`${people({ length: result.skipped })} marked or became away meanwhile.`);
    if (result.sent.length) {
      await recordAudit(req, "MARKING_NUDGE", `session ${date}`, `Reminded: ${result.sent.join(", ")}`.slice(0, 1000));
    }
    notice(parts.join(" ") || "No reminder was sent.");
  } catch (error) {
    console.error(`[Req ${req.id || ""}] remindNotMarked error:`, error);
    notice("The reminders could not be sent. Try again.");
  }
};

// A removed entry can be put back from the console for a while (release plan S3.8): the admin who removed it sees
// "Undo" there. It is kept in their session only.
const UNDO_MINUTES = 30;

exports.deleteSubmission = async (req, res) => {
  try {
    const submission = await BhajanSubmission.findByPk(req.params.id);
    if (submission) {
      const before = submission.toJSON();
      const date = before.session_date;
      await submission.destroy();
      invalidateMissingCount();
      await recordAudit(req, "ENTRY_REMOVE", `entry ${before.id} (${date})`, entryChanges.describeEntry(before));
      if (req.session) {
        req.session.removedEntry = { entry: before, removedAt: Date.now() };
        req.session.consoleNotice = { date, text: `Removed “${before.title}” (${before.singer_name}).`, undo: true };
      }
      await entryChanges.tellSingers("removed", before);
      res.redirect(`/admin/date/${date}`);
    } else {
      res.redirect("/admin");
    }
  } catch (error) {
    serverFailed(req, res, error, "delete the submission");
  }
};

exports.restoreSubmission = async (req, res) => {
  try {
    const kept = req.session && req.session.removedEntry;
    if (!kept || !kept.entry || Date.now() - kept.removedAt > UNDO_MINUTES * 60 * 1000) {
      if (req.session) delete req.session.removedEntry;
      return res.redirect("/admin");
    }
    const entry = { ...kept.entry };
    delete req.session.removedEntry;
    let restored;
    try {
      restored = await BhajanSubmission.create(entry); // with its id, so links to it (recording starts) still work
    } catch (err) {
      if (!err || err.name !== "SequelizeUniqueConstraintError") throw err;
      delete entry.id;
      restored = await BhajanSubmission.create(entry);
    }
    invalidateMissingCount();
    await recordAudit(req, "ENTRY_RESTORE", `entry ${restored.id} (${entry.session_date})`, entryChanges.describeEntry(entry));
    req.session.consoleNotice = { date: entry.session_date, text: `Put back “${entry.title}” (${entry.singer_name}).` };
    await entryChanges.tellSingers("changed", null, restored.toJSON());
    res.redirect(`/admin/date/${entry.session_date}`);
  } catch (error) {
    serverFailed(req, res, error, "put the bhajan back");
  }
};

exports.showRules = async (req, res) => {
  try {
    const date = req.query.date || "default";

    const defaultDeities = DEITY_ORDER;

    const existingDefaultRules = await DeityRule.findAll({
      where: { session_date: "default" }
    });
    const existingSet = new Set(existingDefaultRules.map((r) => r.deity_name));
    const missingDefaults = defaultDeities
      .filter((d) => !existingSet.has(d))
      .map((d) => ({
        session_date: "default",
        deity_name: d,
        min_required: 0,
        max_allowed: 2
      }));
    if (missingDefaults.length > 0) {
      await DeityRule.bulkCreate(missingDefaults, { ignoreDuplicates: true });
    }

    let rules =
      date === "default" && missingDefaults.length === 0
        ? existingDefaultRules
        : await DeityRule.findAll({ where: { session_date: date } });

    if (rules.length === 0 && date !== "default") {
      rules = await DeityRule.findAll({ where: { session_date: "default" } });
    }

    rules.sort((a, b) => deityOrderKey(a.deity_name) - deityOrderKey(b.deity_name));

    res.render("admin-rules", {
      rules,
      date,
      recentDays: await appSettings.recentlySungDays(),
      recentChoices: appSettings.RECENTLY_SUNG_CHOICES,
      recentSaved: req.query.recent_saved === "1",
      pageTitle: date === "default" ? "Deity rules" : `Deity rules for ${date}`,
      isAdminPage: true,
      page: "rules"
    });
  } catch (error) {
    serverFailed(req, res, error, "load the deity rules");
  }
};

// "Sung recently" for the console's "Before you lock" and for Mark (release plan S3.6), on the Rules page.
exports.saveRecentlySung = async (req, res) => {
  try {
    const before = await appSettings.recentlySungDays();
    if (!(await appSettings.setRecentlySungDays(req.body.days))) return res.redirect("/admin/rules");
    const after = await appSettings.recentlySungDays();
    if (after !== before) await recordAudit(req, "SETTING_RECENTLY_SUNG", "sung recently", `${before} -> ${after} days`);
    res.redirect("/admin/rules?recent_saved=1");
  } catch (error) {
    serverFailed(req, res, error, "save the setting");
  }
};

// A rule's two numbers: whole numbers from 0 to 99, an empty field meaning the default (it was saved as null,
// which then blocked the deity; a bad value failed with a 500; audit P6.2).
function readRuleLimits(rule) {
  const read = (value, fallback) => (value === null || value === undefined || value === "" ? fallback : Number(value));
  const min = read(rule.min_required, DEFAULT_MIN_REQUIRED);
  const max = read(rule.max_allowed, DEFAULT_MAX_ALLOWED);
  const name = String(rule.deity_name || "").trim();
  if (!name || !DEITY_ORDER.includes(name)) return { error: "An unknown deity was sent. Please reload the page." };
  if (![min, max].every((n) => Number.isInteger(n) && n >= 0 && n <= 99)) {
    return { error: `${name}: each number must be a whole number from 0 to 99.` };
  }
  if (min > max) return { error: `${name}: the number required cannot be more than the number allowed.` };
  return { rule: { deity_name: name, min_required: min, max_allowed: max } };
}

exports.updateRules = async (req, res) => {
  try {
    const date = req.body.date || "default";
    if (!Array.isArray(req.body.rules) || (date !== "default" && !isValidCalendarDate(String(date)))) {
      return res.status(400).json({ success: false, error: "The rules could not be read. Please reload the page and try again." });
    }
    const newRules = [];
    for (const raw of req.body.rules) {
      const checked = readRuleLimits(raw || {});
      if (checked.error) return res.status(400).json({ success: false, error: checked.error });
      newRules.push(checked.rule);
    }
    await sequelize.transaction(async (t) => {
      for (const rule of newRules) {
        const existing = await DeityRule.findOne({
          where: { session_date: date, deity_name: rule.deity_name },
          transaction: t
        });
        if (existing) {
          await existing.update(
            {
              min_required: rule.min_required,
              max_allowed: rule.max_allowed
            },
            { transaction: t }
          );
        } else {
          await DeityRule.create(
            {
              session_date: date,
              deity_name: rule.deity_name,
              min_required: rule.min_required,
              max_allowed: rule.max_allowed
            },
            { transaction: t }
          );
        }
      }
    });
    res.json({ success: true, message: "Rules successfully saved!" });
  } catch {
    res.status(500).json({ error: "Failed to save deity rules." });
  }
};

exports.updatePermission = async (req, res) => {
  try {
    const validation = validateUpdatePermission(req.body);
    if (!validation.valid) {
      return res.status(400).json({ error: "Validation failed", details: validation.errors });
    }
    const { date, type, description } = validation.data;
    if (type === "clear") {
      await SessionPermission.destroy({ where: { date } });
    } else {
      await SessionPermission.upsert({ date, type, description });
    }
    res.json({ success: true });
  } catch (error) {
    console.error("updatePermission error:", error);
    res.status(500).json({ error: "Unable to update session permissions." });
  }
};

exports.toggleLock = async (req, res) => {
  try {
    const validation = validateToggleLock(req.body);
    if (!validation.valid) {
      return res.status(400).json({ error: "Validation failed", details: validation.errors });
    }
    const { date, is_locked } = validation.data;
    await SessionMeta.upsert({ session_date: date, is_locked });

    if (is_locked) {
      try {
        const { triggerSchedulePublished } = require("../services/sessionScheduler");
        await triggerSchedulePublished(date);
      } catch (err) {
        console.error("Schedule published notification failed:", err.message);
      }
    }

    res.json({ success: true });
  } catch (error) {
    console.error("toggleLock error:", error);
    res.status(500).json({ error: "Unable to update session lock." });
  }
};

exports.reorderBhajans = async (req, res) => {
  try {
    const validation = validateReorder(req.body);
    if (!validation.valid) {
      return res.status(400).json({ error: "Validation failed", details: validation.errors });
    }
    const orderData = validation.data;
    await sequelize.transaction(async (t) => {
      for (const item of orderData) {
        await BhajanSubmission.update(
          { list_order: item.order },
          { where: { id: item.id }, transaction: t }
        );
      }
    });
    res.json({ success: true });
  } catch (error) {
    console.error("reorderBhajans error:", error);
    res.status(500).json({ error: "Unable to save new order." });
  }
};

exports.copySession = async (req, res) => {
  try {
    const validation = validateCopySession(req.body);
    if (!validation.valid) {
      return res.status(400).json({ error: "Validation failed", details: validation.errors });
    }
    const { source_date, target_date } = validation.data;
    // Not into a cancelled session (release plan S8d): restore it first.
    if (await require("../services/sessionCancel").cancellationOf(target_date)) {
      if (req.session) req.session.consoleNotice = { date: target_date, text: "This session is cancelled: restore it before copying bhajans into it." };
      return res.redirect(`/admin/date/${target_date}`);
    }

    const tally = { source: 0, copied: 0, skipped: 0 };
    await sequelize.transaction(async (t) => {
      const sourceSubs = await BhajanSubmission.findAll({
        where: { session_date: source_date },
        raw: true,
        transaction: t
      });

      // A title the target already has is not copied again: copying twice gave two of every bhajan (audit P6.3).
      const targetSubs = await BhajanSubmission.findAll({
        where: { session_date: target_date },
        attributes: ["title"],
        raw: true,
        transaction: t
      });
      const inTarget = new Set(targetSubs.map((s) => normalizeTitleKey(s.title || "")));
      const newSubs = [];
      tally.source = sourceSubs.length;
      for (const s of sourceSubs) {
        const key = normalizeTitleKey(s.title || "");
        if (inTarget.has(key)) {
          tally.skipped++;
          continue;
        }
        inTarget.add(key);
        delete s.id;
        s.session_date = target_date;
        s.list_order = 0;
        s.created_at = new Date();
        newSubs.push(s);
      }
      if (newSubs.length > 0) {
        await BhajanSubmission.bulkCreate(newSubs, { transaction: t });
      }
      tally.copied = newSubs.length;
    });

    // What happened, said on the console (release plan S3.3: it reloaded without a word, even when nothing was copied).
    const plural = (n) => `${n} ${n === 1 ? "bhajan" : "bhajans"}`;
    let text;
    if (!tally.source) text = `The session of ${source_date} has no bhajans: nothing was copied.`;
    else if (!tally.copied) text = `Nothing was copied: all ${plural(tally.skipped)} of ${source_date} are here already.`;
    else {
      text = `${plural(tally.copied)} copied from ${source_date}, after the ones already here.`;
      if (tally.skipped) text += ` ${plural(tally.skipped)} already here ${tally.skipped === 1 ? "was" : "were"} left out.`;
    }
    if (req.session) req.session.consoleNotice = { date: target_date, text };
    if (tally.copied) await recordAudit(req, "SESSION_COPY", `session ${target_date}`, `${plural(tally.copied)} from ${source_date}`);
    res.redirect(`/admin/date/${encodeURIComponent(target_date)}`);
  } catch (e) {
    console.error("copySession error:", e);
    serverFailed(req, res, e, "copy the session");
  }
};

exports.showDangerResetHistory = (req, res) => {
  res.render("admin-danger-reset", { page: "danger", pageTitle: "Reset session history", error: null });
};

exports.dangerResetHistory = async (req, res) => {
  try {
    const { confirmation, admin_password } = req.body;
    if ((confirmation || "").trim() !== "DELETE ALL HISTORY") {
      return res.status(400).render("admin-danger-reset", {
        page: "danger",
        pageTitle: "Reset session history",
        error: "The words typed are not DELETE ALL HISTORY. Nothing was deleted."
      });
    }

    const adminId = req.session?.admin?.id || req.session?.adminUserId;
    if (!adminId) {
      return sendError(req, res, 401, { message: "Your admin session has ended. Sign in again.", signIn: true });
    }

    const admin = await AdminUser.scope("withSecrets").findByPk(adminId);
    if (!admin) {
      return sendError(req, res, 401, { message: "Your admin session has ended. Sign in again.", signIn: true });
    }

    const passwordMatches = await bcrypt.compare(admin_password || "", admin.password_hash);
    if (!passwordMatches) {
      return res.status(403).render("admin-danger-reset", {
        page: "danger",
        pageTitle: "Reset session history",
        error: "That password is not right. Nothing was deleted."
      });
    }

    await createBackup("before_danger_reset");

    await sequelize.transaction(async (t) => {
      await BhajanSubmission.destroy({ where: {}, truncate: true, transaction: t });
      await SessionMeta.destroy({ where: {}, truncate: true, transaction: t });
    });
    invalidateMissingCount();
    await recordAudit(req, "HISTORY_RESET", "all session history", "every bhajan submission and session note deleted (a backup was made first)");

    try {
      await sequelize.query("DROP TABLE IF EXISTS bhajan_submissions");
    } catch (_) {}

    res.render("admin-danger-reset-complete", {
      page: "danger",
      pageTitle: "Session history deleted",
      isAdminPage: true,
    });
  } catch (error) {
    console.error("dangerResetHistory error:", error);
    serverFailed(req, res, error, "reset the history");
  }
};

function renderDownloadBackup(res, status, error) {
  return res.status(status).render("admin-download-backup", {
    page: "backup",
    pageTitle: "Download a backup",
    isAdminPage: true,
    error: error || null
  });
}

// The copy holds every admin's account and the whole history, so the password is asked again
// (audit P2.11); a link or a stolen session alone no longer downloads it.
exports.showDownloadBackup = (req, res) => renderDownloadBackup(res, 200, null);

exports.downloadBackup = async (req, res) => {
  try {
    const adminId = req.session?.adminUserId || req.session?.admin?.id;
    const admin = adminId ? await AdminUser.scope("withSecrets").findByPk(adminId) : null;
    const password = typeof req.body?.admin_password === "string" ? req.body.admin_password : "";
    const ok = Boolean(admin && admin.password_hash && password && (await bcrypt.compare(password, admin.password_hash)));
    if (!ok) {
      await recordAudit(req, "BACKUP_DOWNLOAD_REFUSED", "database backup", "wrong password");
      return renderDownloadBackup(res, 403, "That password is not right.");
    }
    const backupPath = await getOrGenerateBackup();
    await recordAudit(req, "BACKUP_DOWNLOAD", path.basename(backupPath), null);
    res.download(backupPath, path.basename(backupPath));
  } catch (err) {
    console.error("downloadBackup error:", err);
    serverFailed(req, res, err, "prepare the backup");
  }
};

function renderImportSessions(res, status, locals = {}) {
  return res.status(status).render("admin-import-sessions", {
    rawText: "",
    dateFormat: "auto",
    preview: null,
    result: null,
    error: null,
    notice: null,
    ...locals,
    page: "import-sessions",
    pageTitle: "Import past sessions"
  });
}

exports.showImportSessions = (req, res) => {
  renderImportSessions(res, 200);
};

// Two steps: "preview" reads the text and shows what would be imported (nothing is written);
// "confirm" writes exactly what the preview showed, after a backup.
exports.processImportSessions = async (req, res) => {
  const rawText = typeof req.body.raw_text === "string" ? req.body.raw_text : "";
  const dateFormat = ["dmy", "mdy"].includes(req.body.date_format) ? req.body.date_format : "auto";
  const step = req.body.step === "confirm" ? "confirm" : "preview";

  if (!rawText.trim()) {
    return renderImportSessions(res, 400, {
      error: "Please paste the WhatsApp plan (or other session text) first."
    });
  }

  try {
    if (step === "preview") {
      const preview = await previewSessionImport(rawText, { dateFormat });
      return renderImportSessions(res, 200, {
        rawText,
        dateFormat,
        preview,
        error:
          preview.totals.sessions === 0
            ? "No sessions were found. Each plan needs a date, such as 22/10/2026, 2026-10-22 or Oct 22, 2026, followed by numbered bhajans."
            : null
      });
    }

    const replaceDates =
      req.body.replace_existing === "1"
        ? String(req.body.replace_dates || "")
            .split(",")
            .map((d) => d.trim())
            .filter((d) => isValidCalendarDate(d))
        : [];
    const result = await commitSessionImport(rawText, {
      dateFormat,
      replaceDates,
      fingerprint: String(req.body.fingerprint || "")
    });
    invalidateMissingCount();
    await recordAudit(
      req,
      "SESSIONS_IMPORT",
      `${result.totals.imported} session(s)`,
      `${result.totals.bhajans} bhajan(s); ${result.totals.skipped} skipped, ${result.totals.failed} failed; replaced dates: ${replaceDates.join(", ") || "none"}`
    );
    await activityService.log(
      req.session.admin,
      "SESSIONS_IMPORTED",
      `Imported ${result.totals.imported} past session(s) with ${result.totals.bhajans} bhajan(s); ` +
        `${result.totals.skipped} skipped, ${result.totals.failed} failed. Backup: ${path.basename(result.backupFile)}.`
    );
    return renderImportSessions(res, 200, { result });
  } catch (error) {
    if (error instanceof ImportChangedError) {
      try {
        const preview = await previewSessionImport(rawText, { dateFormat });
        return renderImportSessions(res, 409, { rawText, dateFormat, preview, notice: error.message });
      } catch {
        // Shown as a plain error below.
      }
    }
    const status = error.statusCode || 500;
    if (status >= 500) console.error(`[Req ${req.id || ""}] processImportSessions error:`, error);
    return renderImportSessions(res, status, { rawText, dateFormat, error: error.message });
  }
};

exports.showMissingBhajans = async (req, res) => {
  try {
    const { titles: rawMissingTitles, catalog } = await getMissingBhajanTitles();

    const totalMissing = rawMissingTitles.length;
    const PAGE_SIZE = 50;
    const totalPages = Math.max(1, Math.ceil(totalMissing / PAGE_SIZE));
    let currentPage = parseInt(req.query.page, 10) || 1;
    if (currentPage < 1) currentPage = 1;
    if (currentPage > totalPages) currentPage = totalPages;

    const startIndex = (currentPage - 1) * PAGE_SIZE;
    const pageTitles = rawMissingTitles.slice(startIndex, startIndex + PAGE_SIZE);

    const missingBhajans = pageTitles.map((submittedTitle) => ({
      submittedTitle
    }));

    const isSuperAdmin = Boolean(
      res.locals.isSuperAdmin ||
        (req.session &&
          req.session.admin &&
          String(req.session.admin.role || "").toLowerCase() === "super_admin")
    );

    res.render("admin-missing-bhajans", {
      page: "missing-bhajans",
      pageTitle: "Missing bhajans",
      isSuperAdmin,
      missingBhajans,
      totalMissing,
      missingCount: totalMissing,
      masterTotalCount: catalog.lightRows.length,
      currentPage,
      totalPages,
      hasPrev: currentPage > 1,
      hasNext: currentPage < totalPages,
      pageSize: PAGE_SIZE,
      startIndex: totalMissing === 0 ? 0 : startIndex + 1,
      endIndex: Math.min(startIndex + pageTitles.length, totalMissing)
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] showMissingBhajans error:`, error);
    serverFailed(req, res, error, "load the missing bhajans");
  }
};
