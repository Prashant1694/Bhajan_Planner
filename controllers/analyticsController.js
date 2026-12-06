const { Sequelize } = require("sequelize");

const BhajanSubmission = require("../models/BhajanSubmission");
const SessionAudio = require("../models/SessionAudio");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
const { getLocalDateStr, deityOrderKey, SPEED_ORDER } = require("../services/helpers");
const { getMasterCatalog } = require("../services/catalogCache");
const i18n = require("../services/i18n");

// The Archives' title in the reader's language, as the menu names it (multilingual module L10).
const archivesTitle = (res) => (res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE)).t("common.nav.archives");

const { cleanAndStemBhajanTitle } = require("../services/fuzzyMatcher");
const { analyticsFor, RANGES } = require("../services/analyticsService");
const { buildAnalyticsPdf } = require("../services/analyticsPdfService");
const { columnLayout, columnPath, chartValues, dayLabel, periodLong, tickText } = require("../public/js/analytics-charts");
const { serverFailed } = require("../services/errorResponse");


// The history page's model, reused until something it shows changes (audit P6.0: every visit loaded all history
// and published audio, and the midnight "Schedule Published" push sends everyone there at once). Writes to the
// tables it reads bump archiveVersion (again after commit: a request in between could cache the old rows); the
// catalog has its own version, and the day matters (only sessions up to today show). The 30-second limit covers
// a write that does not go through the models.
let archiveVersion = 0;
function bumpArchive(instanceOrOptions, maybeOptions) {
  archiveVersion += 1;
  const options = maybeOptions || instanceOrOptions;
  const transaction = options && options.transaction;
  if (transaction && typeof transaction.afterCommit === "function") {
    transaction.afterCommit(() => {
      archiveVersion += 1;
    });
  }
}
for (const model of [BhajanSubmission, SessionAudio, SessionAudioTimestamp]) {
  for (const hook of ["afterCreate", "afterUpdate", "afterDestroy", "afterUpsert", "afterBulkCreate", "afterBulkUpdate", "afterBulkDestroy"]) {
    model.addHook(hook, bumpArchive);
  }
}
const ARCHIVE_CACHE_MS = 30 * 1000;
let archiveCache = null;

exports.showDatabase = async (req, res) => {
  try {
    const todayStr = getLocalDateStr();
    const catalogForKey = await getMasterCatalog();
    const cacheKey = `${archiveVersion}|${catalogForKey.catalogVersion}|${todayStr}`;
    if (archiveCache && archiveCache.key === cacheKey && Date.now() - archiveCache.at < ARCHIVE_CACHE_MS) {
      return res.render("database", {
        sessions: archiveCache.sessions,
        initialSearch: (req.query.search || "").trim(),
        initialDate: (req.query.date || "").trim(),
        totalBhajans: archiveCache.totalBhajans,
        page: "database",
        pageTitle: archivesTitle(res)
      });
    }

    const [rawSubmissions, catalog, audioResult] = await Promise.all([
      BhajanSubmission.findAll({
        where: {
          session_date: { [Sequelize.Op.lte]: todayStr }
        },
        order: [
          ["session_date", "DESC"],
          ["list_order", "ASC"],
          ["created_at", "ASC"]
        ],
        raw: true
      }),
      getMasterCatalog(),
      SessionAudio.findAll({
        where: { is_published: true },
        include: [{ model: SessionAudioTimestamp, as: "timestamps" }]
      }).catch((audioErr) => {
        console.warn("Could not load archive session audio records:", audioErr.message);
        return [];
      })
    ]);

    const exactMap = catalog.byExactLowerTitle;
    const stemmedMap = catalog.byStemmedTitle; // (built once with the catalog)

    // The stored link comes first: it still holds after the Master Bank corrected a title.
    const findMaster = (submission) => {
      const linked = submission.master_id ? catalog.fullById.get(Number(submission.master_id)) : null;
      if (linked) return linked;
      const title = submission.title;
      if (!title) return null;
      const lower = String(title).trim().toLowerCase();
      if (exactMap.has(lower)) return exactMap.get(lower);
      const stemmed = cleanAndStemBhajanTitle(title);
      if (stemmed && stemmedMap.has(stemmed)) return stemmedMap.get(stemmed);
      return null;
    };

    const sessionsMap = new Map();

    rawSubmissions.forEach((s) => {
      const match = findMaster(s);
      s.master_id = match ? match.id : null;
      s.sheet_filename = match ? match.sheet_filename || null : null;

      if (!sessionsMap.has(s.session_date)) {
        sessionsMap.set(s.session_date, []);
      }
      sessionsMap.get(s.session_date).push(s);
    });

    const audioByDate = new Map();
    (audioResult || []).forEach((rec) => {
      audioByDate.set(rec.session_date, {
        id: rec.id,
        title: rec.title,
        audio_url: rec.audio_url,
        session_date: rec.session_date,
        timestamps: (rec.timestamps || []).map((t) => ({
          id: t.id,
          submission_id: t.submission_id,
          bhajan_title: t.bhajan_title,
          singer_name: t.singer_name,
          deity: t.deity,
          start_seconds: t.start_seconds
        }))
      });
    });

    const sessions = [];

    for (const [dateStr, bhajans] of sessionsMap) {
      bhajans.sort((a, b) => {
        if (a.list_order > 0 || b.list_order > 0) {
          if (a.list_order === 0) return 1;
          if (b.list_order === 0) return -1;
          return a.list_order - b.list_order;
        }
        const deityCompare = deityOrderKey(a.deity) - deityOrderKey(b.deity);
        if (deityCompare !== 0) return deityCompare;
        const speedCompare =
          (SPEED_ORDER[(a.speed || "").toLowerCase()] || 1) -
          (SPEED_ORDER[(b.speed || "").toLowerCase()] || 1);
        if (speedCompare !== 0) return speedCompare;
        return (a.singer_name || "")
          .toLowerCase()
          .localeCompare((b.singer_name || "").toLowerCase());
      });

      // "Thursday 26 November 2026" (redesign R3.2: the Archives' session cards).
      const [y, m, d] = dateStr.split("-").map(Number);
      const heading = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
        timeZone: "UTC"
      });

      const sessionAudio = audioByDate.get(dateStr) || null;
      if (sessionAudio && sessionAudio.timestamps) {
        const tsBySubId = new Map();
        const tsByTitle = new Map();
        sessionAudio.timestamps.forEach((t) => {
          if (t.submission_id) tsBySubId.set(String(t.submission_id), t);
          if (t.bhajan_title) tsByTitle.set(t.bhajan_title.trim().toLowerCase(), t);
        });

        bhajans.forEach((b) => {
          const matchedTs =
            (b.id && tsBySubId.get(String(b.id))) ||
            tsByTitle.get((b.title || "").trim().toLowerCase());
          if (matchedTs) {
            b.audioTimestamp = matchedTs;
          }
        });
      }

      sessions.push({ date: dateStr, heading, bhajans, sessionAudio });
    }

    const initialSearch = (req.query.search || "").trim();
    const initialDate = (req.query.date || "").trim();
    const totalBhajans = rawSubmissions.length;
    archiveCache = { key: cacheKey, at: Date.now(), sessions, totalBhajans };

    res.render("database", {
      sessions,
      initialSearch,
      initialDate,
      totalBhajans,
      page: "database",
      pageTitle: archivesTitle(res)
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] showDatabase error:`, error);
    serverFailed(req, res, error, "load the history");
  }
};

// Analytics (release plan S6): figures for a period, worked out from what was really sung (services/analyticsService.js).
// A period's figures are reused for two minutes, or until the history they come from changes (archiveVersion); the
// page and its PDF share them.
const ANALYTICS_TTL_MS = 2 * 60 * 1000;
const ANALYTICS_CACHE_MAX = 12;
const analyticsCache = new Map();
const oneParam = (v) => (typeof v === "string" ? v.slice(0, 20) : "");

function periodQuery(query = {}) {
  const range = oneParam(query.range);
  const from = oneParam(query.from);
  const to = oneParam(query.to);
  const day = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "");
  return {
    range: RANGES.some((r) => r.key === range) ? range : "",
    from: day(from),
    to: day(to)
  };
}

async function periodFigures(query, { fresh = false } = {}) {
  const wanted = periodQuery(query);
  const today = getLocalDateStr();
  const key = `${archiveVersion}|${today}|${wanted.range}|${wanted.from}|${wanted.to}`;
  const hit = analyticsCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < ANALYTICS_TTL_MS) return hit.data;
  const data = await analyticsFor(wanted, today);
  analyticsCache.delete(key);
  analyticsCache.set(key, { at: Date.now(), data });
  while (analyticsCache.size > ANALYTICS_CACHE_MAX) analyticsCache.delete(analyticsCache.keys().next().value);
  return data;
}

// The link to a period (the range chips, the PDF), keeping what was chosen.
function periodLink(base, range) {
  const params = new URLSearchParams();
  if (range.key === "custom") {
    params.set("from", range.from);
    params.set("to", range.to);
  } else if (range.key !== "12m") params.set("range", range.key);
  const q = params.toString();
  return q ? `${base}?${q}` : base;
}

// The page's charts, laid out on the server (the page shows them before its script redraws them to the screen's width).
function chartLayouts(data) {
  const values = chartValues(data);
  const lay = (list, opts) => {
    const layout = columnLayout(list, opts);
    for (const c of layout.columns) c.d = columnPath(c);
    return layout;
  };
  return {
    timeline: lay(values.timeline, { width: 720, height: 240 }),
    marking: lay(values.marking, { width: 520, height: 220 }),
    listeners: lay(values.listeners, { width: 720, height: 220 })
  };
}

exports.showAnalytics = async (req, res) => {
  try {
    const data = await periodFigures(req.query, { fresh: req.query.refresh === "1" });
    res.render("analytics", {
      a: data,
      charts: chartLayouts(data),
      ranges: RANGES.filter((r) => r.key !== "custom"),
      periodHref: (key) => periodLink("/admin/analytics", { key }),
      pdfHref: periodLink("/admin/analytics.pdf", data.range),
      dayLabel,
      periodLong,
      tickText,
      pageTitle: "Analytics",
      isAdminPage: true,
      page: "analytics"
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] showAnalytics error:`, error);
    serverFailed(req, res, error, "load the analytics");
  }
};

// The same figures and charts as a PDF (services/analyticsPdfService.js).
exports.analyticsPdf = async (req, res) => {
  try {
    const data = await periodFigures(req.query);
    const pdf = await buildAnalyticsPdf(data, { madeAt: new Date() });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="analytics-${data.range.from}-to-${data.range.to}.pdf"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(pdf);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] analyticsPdf error:`, error);
    serverFailed(req, res, error, "make the analytics PDF");
  }
};

exports._analyticsForTests = { periodQuery, periodLink, clearCache: () => analyticsCache.clear() };
