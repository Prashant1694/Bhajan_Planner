const { Sequelize } = require("sequelize");
const SessionPermission = require("../models/SessionPermission");
const {
  getLocalDateStr,
  getThursdaySubmissionStatus,
  isSessionActiveOrUpcoming
} = require("./helpers");
const { escapeHtml } = require("./securityHelpers");
const { VALID_DEITIES } = require("../config/constants");

const normalizeBhajanTitle = (title) =>
  String(title || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase();

/**
 * Fetches available upcoming/active session dates
 */
const getAvailableDates = async () => {
  const todayStr = getLocalDateStr();
  const status = getThursdaySubmissionStatus();

  const specialDays = await SessionPermission.findAll({
    where: { date: { [Sequelize.Op.gte]: todayStr } },
    order: [["date", "ASC"]],
    raw: true
  });

  const dates = new Map();
  if (status.isThursdayLiveActive) {
    dates.set(status.todayStr, {
      kind: "today",
      label: "Today's Thursday Bhajan",
      desc: "Active Session (7:30 PM - 8:30 PM)"
    });
  }
  if (status.openThursday) {
    dates.set(status.openThursday, {
      kind: "thursday",
      label: "Upcoming Thursday",
      desc: "Regular Session"
    });
  }
  specialDays.forEach((p) => {
    if (isSessionActiveOrUpcoming(p.date, p.description)) {
      const kind = p.type === "festival" ? "festival" : "special";
      const label = kind === "festival" ? "Festival" : "Special";
      dates.set(p.date, { kind, label, desc: p.description || "" });
    }
  });
  // A session the coordinators cancelled is not one to mark for (release plan S8d).
  if (dates.size) {
    const cancelled = await require("./sessionCancel").cancelledAmong([...dates.keys()]);
    for (const date of cancelled.keys()) dates.delete(date);
  }
  return { dates, status };
};

// A deity rule's limits. An emptied field was saved as null, and 0 >= null is true: the deity counted as full
// (audit P6.2). An empty field means the default: none required, two allowed.
const DEFAULT_MIN_REQUIRED = 0;
const DEFAULT_MAX_ALLOWED = 2;
function ruleLimits(rule) {
  return {
    min: rule && Number.isInteger(rule.min_required) ? rule.min_required : DEFAULT_MIN_REQUIRED,
    max: rule && Number.isInteger(rule.max_allowed) ? rule.max_allowed : DEFAULT_MAX_ALLOWED
  };
}

/**
 * Computes deity status map and card counts for a session
 */
function buildDeityStatus(rules, submissions) {
  const deityStatus = {};
  const ALL_DEITIES = VALID_DEITIES;

  ALL_DEITIES.forEach((d) => {
    const { min, max } = ruleLimits(rules.find((r) => r.deity_name === d));
    const rule = { min_required: min, max_allowed: max };
    deityStatus[d] = {
      taken: false,
      count: 0,
      by: "",
      bhajan: "",
      scale: "",
      speed: "",
      mandatory: rule.min_required > 0,
      minReq: rule.min_required,
      maxAllowed: rule.max_allowed
    };
  });

  submissions.forEach((bhajan) => {
    if (deityStatus[bhajan.deity]) {
      deityStatus[bhajan.deity].taken = true;
      deityStatus[bhajan.deity].by = bhajan.singer_name;
      deityStatus[bhajan.deity].bhajan = bhajan.title;
      deityStatus[bhajan.deity].scale = bhajan.scale || "Not specified";
      deityStatus[bhajan.deity].speed = bhajan.speed;
      deityStatus[bhajan.deity].count += 1;
    }
  });

  const mandatoryFilled = Object.values(deityStatus).filter(
    (d) => d.mandatory && d.count >= 1
  ).length;
  const totalMandatory = Object.values(deityStatus).filter((d) => d.mandatory).length;

  const optionalFilled = Object.values(deityStatus).filter(
    (d) => !d.mandatory && d.count >= 1
  ).length;
  const totalOptional = Object.values(deityStatus).filter(
    (d) => !d.mandatory && d.maxAllowed > 0
  ).length;

  return {
    deityStatus,
    mandatoryFilled,
    totalMandatory,
    optionalFilled,
    totalOptional
  };
}

function escapeJsSingleQuoted(val) {
  return escapeHtml(String(val || "")).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Builds structured deity card view-models from deity status map (for EJS partial rendering)
 */
function buildDeityCardsData(deityStatus) {
  const toCardModel = (deity) => {
    const status = deityStatus[deity] || { count: 0, maxAllowed: 2, minReq: 0, mandatory: false };
    const countClass = `count-${Math.min(status.count || 0, 3)}`;
    if (status.maxAllowed === 0) {
      return {
        deity,
        blocked: true,
        countClass
      };
    }
    const isFull = status.count >= status.maxAllowed;
    const bhajanText = `${status.count} Bhajan${status.count === 1 ? "" : "s"}`;
    return {
      deity,
      blocked: false,
      isFull,
      // How many are marked and how many the session takes (the Mark page's tiles say "1 of 2").
      count: status.count || 0,
      maxAllowed: status.maxAllowed,
      countClass,
      cardClass: `deity-card ${isFull ? "taken" : "available"} ${countClass}`,
      badgeText: isFull ? `${status.count} Taken` : bhajanText,
      by: status.by || "",
      bhajan: status.bhajan || "",
      scale: status.scale || "",
      speed: status.speed || "",
      mandatory: Boolean(status.mandatory),
      minReq: status.minReq || 0,
      mandatoryFulfilled: (status.count || 0) >= (status.minReq || 0)
    };
  };

  const otherDeities = [
    "Guru",
    "Mata",
    "SarvaDharma",
    "Sai",
    "Shiva",
    "Krishna",
    "Rama",
    "Narayana",
    "Vitthala"
  ];

  return {
    ganeshaCard: toCardModel("Ganesha"),
    otherDeityCards: otherDeities.map(toCardModel),
    hanumanCard: toCardModel("Hanuman")
  };
}

/**
 * Generates deity HTML cards from deity status map (legacy wrapper)
 */
function generateDeityCardsHtml(deityStatus) {
  const generateCard = (deity) => {
    const status = deityStatus[deity];
    let cardClass;
    let statusBadge;
    let onclick;
    const countClass = `count-${Math.min(status.count, 3)}`;

    const starSvg = `<svg class="req-star-svg" width="11" height="11" viewBox="0 0 24 24" fill="currentColor" style="display:inline-block; vertical-align:-1px; margin-right:3px;"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
    const checkSvg = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="display:inline-block; vertical-align:-1px; margin-right:2px;"><polyline points="20 6 9 17 4 12"/></svg>`;

    if (status.maxAllowed === 0) {
      return `<div class="deity-card disabled ${countClass}" style="opacity:0.4; pointer-events:none;"><div class="deity-name">${escapeHtml(deity)}</div><span class="badge badge-taken" style="background:#e03131;">Blocked</span></div>`;
    }

    const isFull = status.count >= status.maxAllowed;
    const bhajanText = `${status.count} Bhajan${status.count === 1 ? "" : "s"}`;

    if (isFull) {
      cardClass = `deity-card taken ${countClass}`;
      statusBadge = `<span class="badge badge-taken">${checkSvg} ${status.count} Taken</span>`;
      onclick = `onclick="showDetails('${escapeJsSingleQuoted(deity)}', '${escapeJsSingleQuoted(status.by)}', '${escapeJsSingleQuoted(status.bhajan)}', '${escapeJsSingleQuoted(status.scale)}', '${escapeJsSingleQuoted(status.speed)}')" style="cursor:pointer;"`;
    } else {
      cardClass = `deity-card available ${countClass}`;
      statusBadge = `<span class="badge badge-available">${bhajanText}</span>`;
      onclick = "";
    }

    let mandatoryLabel = "";
    if (status.mandatory) {
      if (status.count >= status.minReq) {
        mandatoryLabel = `<div class="rule-warning rule-fulfilled">${starSvg} Required (${status.minReq}) ${checkSvg}</div>`;
      } else {
        mandatoryLabel = `<div class="rule-warning">${starSvg} Required (${status.minReq})</div>`;
      }
    }

    return `
      <div class="${cardClass}" data-deity="${escapeHtml(deity)}" ${onclick}>
        <div class="deity-name">${escapeHtml(deity)}</div>
        ${statusBadge}
        ${mandatoryLabel}
      </div>
    `;
  };

  const ganeshaCardHtml = generateCard("Ganesha");
  const otherDeities = [
    "Guru",
    "Mata",
    "SarvaDharma",
    "Sai",
    "Shiva",
    "Krishna",
    "Rama",
    "Narayana",
    "Vitthala"
  ];
  let otherDeitiesHtml = "";
  otherDeities.forEach((d) => {
    otherDeitiesHtml += generateCard(d);
  });
  const hanumanCard = generateCard("Hanuman").replace("deity-card", "deity-card hanuman-card");

  return { ganeshaCardHtml, otherDeitiesHtml, hanumanCard };
}

/**
 * Builds structured session option objects for views/session-select.ejs. With the page's translator (tr), the kind
 * of session and its date are in the page's language (multilingual module L2); without one, as they always were.
 */
// The bhajan chosen on the Songbook or a bhajan's page ("Mark this bhajan") rides along to the session picked
// (release plan S2.7: with two sessions open it was dropped here).
const CARRIED_PARAMS = ["prefill_title", "prefill_deity", "prefill_scale", "prefill_speed", "master_id"];
function carriedQuery(query) {
  return CARRIED_PARAMS.filter((key) => query && typeof query[key] === "string" && query[key].trim())
    .map((key) => `&${key}=${encodeURIComponent(query[key].trim().slice(0, 200))}`)
    .join("");
}

function buildSessionOptions(availableDates, isAdmin, tr, carry = "") {
  const sortedDates = Array.from(availableDates.keys()).sort();
  const adminParam = (isAdmin ? "&admin=true" : "") + carry;
  return sortedDates.map((date) => {
    const info = availableDates.get(date);
    const type = tr && info.kind ? tr.t(`mark.session.${info.kind}`) : info.label;
    const descText = info.desc ? ` — ${info.desc}` : "";
    return {
      date,
      dateText: tr ? tr.date(date, "weekdayDayMonth") : date,
      type,
      href: `/submit-form?session_date=${encodeURIComponent(date)}${adminParam}`,
      label: `${type} (${date})${descText}`,
      variant: "primary"
    };
  });
}

module.exports = {
  normalizeBhajanTitle,
  getAvailableDates,
  buildDeityStatus,
  buildDeityCardsData,
  generateDeityCardsHtml,
  buildSessionOptions,
  carriedQuery,
  ruleLimits,
  DEFAULT_MIN_REQUIRED,
  DEFAULT_MAX_ALLOWED
};
