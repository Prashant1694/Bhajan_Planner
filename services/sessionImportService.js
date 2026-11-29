// Import Sessions: turns pasted WhatsApp bhajan plans into past sessions.
//
// Reading the text never writes anything. The admin sees a preview (dates, bhajans, what
// already exists) and confirms it; only then is a backup taken and each session written in a
// transaction of its own. Only past dates are accepted: today's and future sessions belong to
// the live submission form.
const crypto = require("crypto");
const { Op } = require("sequelize");
const sequelize = require("../config/database");
const BhajanSubmission = require("../models/BhajanSubmission");
const Singer = require("../models/Singer");
const { normalizeName, getLocalDateStr } = require("./helpers");
const {
  getMasterCatalog,
  normalizeTitleKey,
  invalidateSingerCache
} = require("./catalogCache");
const { createBackup } = require("./backupService");

const DEITY_KEYWORDS = [
  {
    deity: "Ganesha",
    keywords: [
      "gajanana",
      "ganesha",
      "ganapathi",
      "vigneshwara",
      "vignesh",
      "gajananam",
      "ganayaka",
      "gajavadana",
      "gauri ganesh",
      "gauri sutaya",
      "vighna",
      "gananatha",
      "ganapati"
    ]
  },
  {
    deity: "Guru",
    keywords: [
      "guru",
      "gurunatha",
      "gurudeva",
      "subrahmanya",
      "sharavanabhava",
      "sadguru",
      "aruna ramana"
    ]
  },
  {
    deity: "Mata",
    keywords: [
      "devi",
      "mata",
      "jagadeeshwari",
      "amba",
      "durga",
      "bhawani",
      "janani",
      "amritanandamayi",
      "shakti",
      "raj rajeshwari",
      "parvati",
      "jaganmohini",
      "sharade",
      "gouri",
      "gauri",
      "triputa"
    ]
  },
  {
    deity: "Sai",
    keywords: [
      "sai",
      "baba",
      "parthi",
      "sathya",
      "puttaparthi",
      "shirdi",
      "partishwara",
      "sayeesha"
    ]
  },
  {
    deity: "Shiva",
    keywords: [
      "shiva",
      "shankara",
      "shambho",
      "hara",
      "bholenath",
      "nataraja",
      "mahadeva",
      "shankaram",
      "pashupati",
      "neelakantha",
      "lingam",
      "tatsat",
      "arunachal"
    ]
  },
  {
    deity: "Krishna",
    keywords: [
      "krishna",
      "gopal",
      "govinda",
      "radhey",
      "radhe",
      "madhav",
      "giridhari",
      "murlidhar",
      "kanna",
      "nandalal",
      "nanda",
      "kanhaiya",
      "radhika",
      "keshava",
      "muralidhara"
    ]
  },
  {
    deity: "Rama",
    keywords: [
      "rama",
      "raghu",
      "raghupathi",
      "ramachandra",
      "dasharatha",
      "ayodhya",
      "janaki",
      "raghuveer"
    ]
  },
  {
    deity: "Narayana",
    keywords: ["narayana", "hari", "vishnu", "govinda", "madhava", "vasudevaya", "vasudeva"]
  },
  { deity: "Vitthala", keywords: ["vitthala", "vithala", "panduranga", "pandhari"] },
  {
    deity: "Hanuman",
    keywords: ["hanuman", "maruti", "anjaneya", "aanjaneya", "ram duta", "vanara"]
  }
];

const STANDARD_DEITIES = [
  "Ganesha",
  "Guru",
  "Mata",
  "SarvaDharma",
  "Sai",
  "Shiva",
  "Krishna",
  "Rama",
  "Narayana",
  "Vitthala",
  "Hanuman"
];

// Used when a bhajan has no singer line; it is not added to the Singers Directory.
const PLACEHOLDER_SINGER = "Group / Devotee";

function cleanWhatsAppMarkdown(text) {
  if (!text) return "";
  return text
    .replace(/^\*+|\*+$/g, "")
    .replace(/^_+|_+$/g, "")
    .replace(/^~+|~+$/g, "")
    .trim();
}

function normalizeDeity(deity) {
  if (!deity) return "SarvaDharma";
  const d = deity.replace(/[*_~[\]]/g, "").trim();
  const lower = d.toLowerCase();
  if (["devi", "durga", "mata", "amba", "janani"].includes(lower)) return "Mata";
  if (["anjaneya", "maruti", "hanuman"].includes(lower)) return "Hanuman";
  if (["vittala", "vitthala", "vithhala", "vithala", "panduranga", "pandhari"].includes(lower)) {
    return "Vitthala";
  }
  if (["subrahmanya", "guru"].includes(lower)) return "Guru";
  if (["ganesha", "ganapathi", "vigneshwara"].includes(lower)) return "Ganesha";
  if (["sai", "baba"].includes(lower)) return "Sai";
  if (["shiva", "shankara", "mahadeva"].includes(lower)) return "Shiva";
  if (["krishna", "govinda", "gopala"].includes(lower)) return "Krishna";
  if (["rama", "ramachandra"].includes(lower)) return "Rama";
  if (["narayana", "vishnu", "hari"].includes(lower)) return "Narayana";
  if (["sarvadharma", "sarva dharma"].includes(lower)) return "SarvaDharma";
  return STANDARD_DEITIES.find((s) => s.toLowerCase() === lower) || "SarvaDharma";
}

function inferDeity(title) {
  if (!title) return "SarvaDharma";
  const lower = title.toLowerCase();
  for (const item of DEITY_KEYWORDS) {
    if (item.keywords.some((kw) => lower.includes(kw))) return item.deity;
  }
  return "SarvaDharma";
}

// ------------------------------------------------------------------------------------------
// Dates
// ------------------------------------------------------------------------------------------
const MONTHS = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12
};
const MONTH_NAMES = [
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
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAY_PATTERN =
  /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)\b/i;
const FIRST_IMPORT_YEAR = 2000;

function isRealDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoDate(year, month, day) {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function weekdayOf(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function humanDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${WEEKDAY_NAMES[weekdayOf(iso)]}, ${d} ${MONTH_NAMES[m - 1]} ${y}`;
}

function weekdayOnLine(line) {
  const match = line.match(WEEKDAY_PATTERN);
  if (!match) return null;
  const prefix = match[1].slice(0, 3).toLowerCase();
  return ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(prefix);
}

/**
 * Finds a date on one line of text. Returns null when there is none, otherwise
 * { text, kind, weekday, dmy, mdy, iso } where:
 * - kind "exact": the date can only mean one thing (iso is set, or null if it is not a real date);
 * - kind "numeric": a/b/yyyy, which may be day/month or month/day (dmy and mdy hold each reading,
 *   or null when that reading is not a real date).
 */
function readDateOnLine(line) {
  const weekday = weekdayOnLine(line);

  const exact = (text, year, month, day) => ({
    text,
    kind: "exact",
    weekday,
    iso: isRealDate(year, month, day) ? isoDate(year, month, day) : null
  });

  const url = line.match(/session_date=(\d{4})-(\d{2})-(\d{2})/i);
  if (url) return exact(url[0], Number(url[1]), Number(url[2]), Number(url[3]));

  const iso = line.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return exact(iso[0], Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const numeric = line.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/);
  if (numeric) {
    const a = Number(numeric[1]);
    const b = Number(numeric[2]);
    const year = Number(numeric[3]);
    return {
      text: numeric[0],
      kind: "numeric",
      weekday,
      a,
      b,
      dmy: isRealDate(year, b, a) ? isoDate(year, b, a) : null,
      mdy: isRealDate(year, a, b) ? isoDate(year, a, b) : null
    };
  }

  // "Oct 22, 2026", "October 22nd 2026"
  const monthFirst = line.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i
  );
  if (monthFirst) {
    return exact(
      monthFirst[0],
      Number(monthFirst[3]),
      MONTHS[monthFirst[1].slice(0, 3).toLowerCase()],
      Number(monthFirst[2])
    );
  }

  // "22 Oct 2026", "22nd October, 2026"
  const dayFirst = line.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?,?\s+(\d{4})\b/i
  );
  if (dayFirst) {
    return exact(
      dayFirst[0],
      Number(dayFirst[3]),
      MONTHS[dayFirst[2].slice(0, 3).toLowerCase()],
      Number(dayFirst[1])
    );
  }

  return null;
}

/**
 * Kept for older callers: the date on a line as YYYY-MM-DD, reading a/b/yyyy as day/month.
 * Returns null when there is no real date.
 */
function parseDateString(str) {
  if (!str) return null;
  const found = readDateOnLine(String(str));
  if (!found) return null;
  return found.kind === "exact" ? found.iso : found.dmy;
}

// Works out which reading of a/b/yyyy dates the text uses, from the dates that can only be read
// one way (13/05/2026 must be day/month). Returns "dmy", "mdy" or null.
function inferNumericOrder(found) {
  let dmy = 0;
  let mdy = 0;
  for (const date of found) {
    if (date.kind !== "numeric" || date.a === date.b) continue;
    if (date.dmy && !date.mdy) dmy++;
    if (date.mdy && !date.dmy) mdy++;
  }
  if (dmy > 0 && mdy === 0) return "dmy";
  if (mdy > 0 && dmy === 0) return "mdy";
  return null;
}

/**
 * Turns a found date into { iso, problem, warning, ambiguous }.
 * dateFormat: "auto" (work it out), "dmy" or "mdy".
 */
function resolveDate(found, dateFormat, inferredOrder, today) {
  let iso = null;
  let ambiguous = false;
  if (found.kind === "exact") {
    if (!found.iso) return { iso: null, problem: `"${found.text}" is not a real date.` };
    iso = found.iso;
  } else if (!found.dmy && !found.mdy) {
    return { iso: null, problem: `"${found.text}" is not a real date.` };
  } else if (dateFormat === "dmy" || dateFormat === "mdy") {
    iso = found[dateFormat];
    if (!iso) {
      const reading = dateFormat === "dmy" ? "day/month" : "month/day";
      return { iso: null, problem: `"${found.text}" is not a real date when read as ${reading}.` };
    }
  } else if (found.a === found.b || !found.dmy || !found.mdy) {
    iso = found.dmy || found.mdy; // only one reading is possible
  } else {
    const byWeekday = [found.dmy, found.mdy].filter(
      (candidate) => found.weekday !== null && weekdayOf(candidate) === found.weekday
    );
    if (byWeekday.length === 1) iso = byWeekday[0];
    else if (inferredOrder) iso = found[inferredOrder];
    else {
      ambiguous = true;
      return {
        iso: null,
        ambiguous,
        problem: `"${found.text}" could be ${humanDate(found.dmy)} or ${humanDate(found.mdy)}. Choose the date format below and check again.`
      };
    }
  }

  const year = Number(iso.slice(0, 4));
  if (year < FIRST_IMPORT_YEAR) {
    return { iso, problem: `${humanDate(iso)} is too long ago to be a session date.` };
  }
  if (iso === today) {
    return {
      iso,
      problem: "This is today's session. It is still open for submissions, so it cannot be imported today."
    };
  }
  if (iso > today) {
    return { iso, problem: `${humanDate(iso)} is in the future. Only past sessions can be imported.` };
  }
  let warning = null;
  if (found.weekday !== null && weekdayOf(iso) !== found.weekday) {
    warning = `The text says ${WEEKDAY_NAMES[found.weekday]}, but ${humanDate(iso)} is a ${WEEKDAY_NAMES[weekdayOf(iso)]}.`;
  }
  return { iso, problem: null, warning };
}

// ------------------------------------------------------------------------------------------
// Sections and bhajans
// ------------------------------------------------------------------------------------------
// "22-10-2026 Thursday" and "22.10.2026 (Thursday)" start with a number too, but they are dates.
function startsWithFullDate(trimmed) {
  return /^\d{1,2}[/.-]\d{1,2}[/.-]\d{4}\b/.test(trimmed) || /^\d{4}-\d{2}-\d{2}\b/.test(trimmed);
}

function isBhajanHeaderLine(line) {
  const trimmed = line.trim();
  if (startsWithFullDate(trimmed)) return false;
  if (/^\(?\d+\)?[.)\-–—\s]/.test(trimmed)) return true;
  if (/^[0-9]️?⃣/.test(trimmed) || /^🔟/.test(trimmed)) return true;
  return false;
}

function isDateOnlyLine(line) {
  return /^(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|\d{4}-\d{2}-\d{2})$/.test(line.trim());
}

// Whether two found dates can be the same day (a/b/yyyy may be read either way).
function datesMatch(a, b) {
  const options = (d) => (d.kind === "exact" ? [d.iso] : [d.dmy, d.mdy]).filter(Boolean);
  const other = options(b);
  return options(a).some((iso) => other.includes(iso));
}

// A line that is essentially a date ("Thursday, 29/10/2026", "📅 29 Oct 2026"), not a bhajan or a
// remark that happens to mention one ("Singer: Ravi (since 01/01/2020)").
function isDateHeadingLine(line, found) {
  const rest = line
    .replace(found.text, " ")
    .replace(new RegExp(WEEKDAY_PATTERN.source, "gi"), " ")
    .replace(/\b(?:date|session|bhajans?|plan|program(?:me)?|on)\b/gi, " ")
    .replace(/[\p{P}\p{S}\s]/gu, "");
  return rest.length <= 3;
}

const LINK_LINE = /https?:\/\//i;

function splitIntoSessionSections(fullText) {
  const lines = fullText.split(/\r?\n/);
  const sections = [];
  let currentLines = [];
  let currentDate = null; // the first date in the current section (link lines aside)

  function isNewSessionBoundary(line) {
    const t = line.trim();
    if (!t) return false;
    // Only split once the current session has at least one bhajan.
    const hasBhajan = currentLines.some((l) => isBhajanHeaderLine(l) && !isDateOnlyLine(l));
    const isHeader =
      /^(?:🕉️\s*)?\*?SRI SATHYA SAI SEVA ORGANISATION\*?/i.test(t) ||
      /^(?:📅\s*)?\*?(?:BHAJAN PROGRAM|LIVE BHAJAN PLAN)\s*[-–—]/i.test(t) ||
      /^Bhajan Plan\s*[-–—]/i.test(t) ||
      isDateOnlyLine(t);
    if (isHeader) return hasBhajan;
    // Plans pasted one after another with only a date heading between them: a heading with another
    // date starts the next session (they were merged into one, and the second date was lost).
    if (!hasBhajan || !currentDate || isBhajanHeaderLine(t) || LINK_LINE.test(t)) return false;
    const found = readDateOnLine(t);
    return Boolean(found && !datesMatch(found, currentDate) && isDateHeadingLine(t, found));
  }

  for (const line of lines) {
    if (isNewSessionBoundary(line)) {
      const joined = currentLines.join("\n").trim();
      if (joined.length > 0) {
        sections.push(joined);
        currentLines = [];
        currentDate = null;
      }
    }
    currentLines.push(line);
    if (!currentDate && line.trim() && !LINK_LINE.test(line)) currentDate = readDateOnLine(line);
  }
  const joined = currentLines.join("\n").trim();
  if (joined.length > 0) sections.push(joined);
  return sections;
}

function matchMaster(catalog, title) {
  const cleaned = title
    .replace(/\s*\(\d+.*?\)/g, "")
    .replace(/\(.*?\)/g, "")
    .trim();
  for (const candidate of [title, cleaned]) {
    const found = catalog.byExactLowerTitle.get(candidate.trim().toLowerCase());
    if (found) return found;
  }
  for (const candidate of [title, cleaned]) {
    const key = normalizeTitleKey(candidate);
    const found = key ? catalog.byNormTitle.get(key) : null;
    if (found) return found;
  }
  return null;
}

// One numbered bhajan block (the lines from "1." up to the next number) -> bhajan fields.
function parseBhajanBlock(block, catalog) {
  let title = "";
  let singerName = PLACEHOLDER_SINGER;
  let partnerName = null;
  let deity = "SarvaDharma";
  let scale = "Not specified";
  let speed = "medium";

  const blockText = block.join("\n");

  const pitchMatch = blockText.match(/(?:🎹\s*)?(?:Pitch|Scale)\s*:\s*([^|\n\r]+)/i);
  if (pitchMatch) scale = pitchMatch[1].trim();
  const tempoMatch = blockText.match(/(?:🥁\s*)?(?:Tempo|Speed)\s*:\s*([^|\n\r]+)/i);
  if (tempoMatch) speed = tempoMatch[1].trim().toLowerCase();

  // "👤 Prashant Bhatt (with Nisarg Chaudhry)", "Singer: ...", "Lead: ..."
  const singerLine = block.find((l) => /^(?:👤\s*|(?:Singer|Lead)\s*:\s*)/i.test(l));
  if (singerLine) {
    const rawSinger = singerLine.replace(/^(?:👤\s*|(?:Singer|Lead)\s*:\s*)/i, "").trim();
    const withMatch = rawSinger.match(/^(.*?)\s*\((?:with\s+)?(.*?)\)$/i);
    if (withMatch) {
      singerName = withMatch[1].trim();
      partnerName = withMatch[2].trim();
    } else {
      singerName = rawSinger;
    }
  }

  const bracketDeity = blockText.match(/\[([A-Za-z\s]+)\]/);
  if (bracketDeity) {
    deity = normalizeDeity(bracketDeity[1]);
  } else {
    const firstLineClean = block[0].replace(/^[0-9️⃣🔟().\s\-–—]+/, "").trim();
    const deityTokenMatch = firstLineClean.match(/^\*?([A-Za-z]+)\*?/);
    if (deityTokenMatch) {
      const testD = normalizeDeity(deityTokenMatch[1]);
      if (testD !== "SarvaDharma" || deityTokenMatch[1].toLowerCase() === "sarvadharma") {
        deity = testD;
      }
    }
  }

  const noteLine = block.find((l) => /^🎵/u.test(l));
  if (noteLine) {
    title = cleanWhatsAppMarkdown(noteLine.replace(/^🎵\s*/u, "").trim());
  } else {
    let firstLineContent = block[0].replace(/^[0-9️⃣🔟().\s\-–—]+/, "").trim();
    firstLineContent = firstLineContent.replace(/^\[[A-Za-z\s]+\]\s*/, "").trim();
    const checkD = normalizeDeity(firstLineContent);
    if (
      (checkD !== "SarvaDharma" || firstLineContent.toLowerCase() === "sarvadharma") &&
      block.length > 1 &&
      !singerLine
    ) {
      deity = checkD;
      title = cleanWhatsAppMarkdown(block[1]);
    } else {
      title = cleanWhatsAppMarkdown(firstLineContent);
    }
  }

  // Single-line legacy format: "1. Singer (Partner) – [Deity] Title – ..."
  if (block.length === 1 && block[0].includes("[") && block[0].includes("]")) {
    const planMatch = block[0].match(
      /^\d+[.)]\s*(.*?)\s*[-–—]\s*\[(.*?)\]\s*(.*?)(?:\s*[-–—]\s*(.*))?$/
    );
    if (planMatch) {
      const rawSinger = planMatch[1].trim();
      deity = normalizeDeity(planMatch[2].trim());
      title = planMatch[3].trim();
      const pMatch = rawSinger.match(/^(.*?)\s*\((.*?)\)$/);
      if (pMatch) {
        singerName = pMatch[1].trim();
        partnerName = pMatch[2].trim();
      } else {
        singerName = rawSinger;
      }
    }
  } else if (block.length === 1 && !title.includes("[") && block[0].includes("—")) {
    // Plain text "1. Title — Scale"
    const line = block[0].replace(/^\d+[.)]\s*/, "").trim();
    const parts = line.split(/\s*[-–—]\s*/);
    title = parts[0].trim();
    if (parts.length > 1) scale = parts[1].trim();
  }

  title = (title || "").trim();
  if (!title) return null;

  const master = matchMaster(catalog, title);
  if (master) {
    if (deity === "SarvaDharma" && master.deity) {
      deity = normalizeDeity(String(master.deity).split(/[,;&/]+/)[0]);
    }
    if (speed === "medium" && master.tempo) speed = String(master.tempo).toLowerCase();
  } else if (deity === "SarvaDharma") {
    deity = normalizeDeity(inferDeity(title.replace(/\(.*?\)/g, "").trim()));
  }

  return {
    title,
    singer_name: singerName || PLACEHOLDER_SINGER,
    partner_name: partnerName || null,
    deity,
    scale,
    speed,
    master_id: master ? master.id : null,
    master_title: master ? master.title : null
  };
}

function groupBlocks(lines, dateLineIndex) {
  const blocks = [];
  let currentBlock = [];
  const flush = () => {
    if (currentBlock.length > 0) blocks.push(currentBlock);
    currentBlock = [];
  };
  lines.forEach((line, index) => {
    if (index === dateLineIndex && !isBhajanHeaderLine(line)) return;
    if (/^[-–—─═]{3,}/.test(line)) return flush();
    if (/Sai Ram to all Accompanists/i.test(line) || /Live Plan:\s*http/i.test(line)) return flush();
    // A line that is only a date ("2026-10-22") starts with a number but is not a bhajan.
    if (isDateOnlyLine(line)) return flush();
    if (isBhajanHeaderLine(line)) {
      flush();
      currentBlock = [line];
    } else if (currentBlock.length > 0) {
      currentBlock.push(line);
    }
  });
  flush();
  return blocks;
}

/**
 * Reads pasted text into sessions. Writes nothing.
 * options: { dateFormat: "auto" | "dmy" | "mdy", today: "YYYY-MM-DD", catalog }
 */
function parseSessionText(fullText, options = {}) {
  const dateFormat = ["dmy", "mdy"].includes(options.dateFormat) ? options.dateFormat : "auto";
  const today = options.today || getLocalDateStr();
  const catalog = options.catalog || { byExactLowerTitle: new Map(), byNormTitle: new Map() };

  const sections = splitIntoSessionSections(String(fullText || ""));
  const prepared = sections.map((section) => {
    const lines = section
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    let found = null;
    let dateLineIndex = -1;
    for (let i = 0; i < lines.length; i++) {
      found = readDateOnLine(lines[i]);
      if (found) {
        dateLineIndex = i;
        break;
      }
    }
    return { lines, found, dateLineIndex };
  });
  const inferredOrder = inferNumericOrder(prepared.map((p) => p.found).filter(Boolean));

  const sessions = [];
  const seenDates = new Map();
  let ambiguousDates = false;
  prepared.forEach(({ lines, found, dateLineIndex }) => {
    if (lines.length === 0) return;
    const bhajans = [];
    const unreadable = [];
    for (const block of groupBlocks(lines, dateLineIndex)) {
      const bhajan = parseBhajanBlock(block, catalog);
      if (bhajan) bhajans.push({ ...bhajan, list_order: bhajans.length + 1 });
      else unreadable.push(block[0]);
    }
    if (!found && bhajans.length === 0) return; // stray text between plans

    const session = {
      number: sessions.length + 1,
      date: null,
      dateText: found ? found.text : null,
      dateLabel: null,
      status: "ready",
      problems: [],
      warnings: [],
      bhajans
    };
    if (!found) {
      session.status = "error";
      session.problems.push("No date was found for these bhajans.");
    } else {
      const resolved = resolveDate(found, dateFormat, inferredOrder, today);
      session.date = resolved.iso;
      session.dateLabel = resolved.iso ? humanDate(resolved.iso) : null;
      if (resolved.ambiguous) ambiguousDates = true;
      if (resolved.problem) {
        session.status = "error";
        session.problems.push(resolved.problem);
      }
      if (resolved.warning) session.warnings.push(resolved.warning);
    }
    if (bhajans.length === 0) {
      session.status = "error";
      session.problems.push("No bhajans were found under this date.");
    }
    unreadable.forEach((line) => session.warnings.push(`This line could not be read and is left out: "${line}"`));

    if (session.status === "ready" && seenDates.has(session.date)) {
      session.status = "skipped";
      session.problems.push(
        `The same date as session ${seenDates.get(session.date)} above; only that one is imported.`
      );
    } else if (session.status === "ready") {
      seenDates.set(session.date, session.number);
    }
    sessions.push(session);
  });

  return { sessions, dateFormat, ambiguousDates, today };
}

function fingerprintOf(parsed) {
  const ready = parsed.sessions
    .filter((s) => s.status === "ready")
    .map((s) => ({
      date: s.date,
      bhajans: s.bhajans.map((b) => [
        b.list_order,
        b.title,
        b.singer_name,
        b.partner_name,
        b.deity,
        b.scale,
        b.speed,
        b.master_id
      ])
    }));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ dateFormat: parsed.dateFormat, ready }))
    .digest("hex")
    .slice(0, 32);
}

function singerNamesIn(session) {
  const names = [];
  for (const b of session.bhajans) {
    if (b.singer_name && b.singer_name !== PLACEHOLDER_SINGER) names.push(b.singer_name);
    if (b.partner_name) names.push(b.partner_name);
  }
  return names;
}

/**
 * Parses the text and adds what the database already holds: how many bhajans each date has
 * now, and which singers are not in the Singers Directory yet. Writes nothing.
 */
async function previewSessionImport(fullText, options = {}) {
  const catalog = options.catalog || (await getMasterCatalog());
  const parsed = parseSessionText(fullText, { ...options, catalog });
  const ready = parsed.sessions.filter((s) => s.status === "ready");

  const counts = new Map();
  if (ready.length > 0) {
    const rows = await BhajanSubmission.findAll({
      attributes: ["session_date", [sequelize.fn("COUNT", sequelize.col("id")), "count"]],
      where: { session_date: { [Op.in]: ready.map((s) => s.date) } },
      group: ["session_date"],
      raw: true
    });
    rows.forEach((row) => counts.set(row.session_date, Number(row.count) || 0));
  }
  parsed.sessions.forEach((s) => {
    s.existingCount = s.date ? counts.get(s.date) || 0 : 0;
  });

  const known = new Set(
    (await Singer.findAll({ attributes: ["name"], raw: true })).map((s) => normalizeName(s.name))
  );
  const newSingers = new Map();
  ready.forEach((s) =>
    singerNamesIn(s).forEach((name) => {
      const key = normalizeName(name);
      if (key && !known.has(key) && !newSingers.has(key)) newSingers.set(key, name);
    })
  );

  return {
    ...parsed,
    newSingers: [...newSingers.values()],
    fingerprint: fingerprintOf(parsed),
    totals: {
      sessions: parsed.sessions.length,
      ready: ready.length,
      readyWithExisting: ready.filter((s) => s.existingCount > 0).length,
      bhajans: ready.reduce((sum, s) => sum + s.bhajans.length, 0),
      problems: parsed.sessions.filter((s) => s.status !== "ready").length
    }
  };
}

class ImportChangedError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 409;
  }
}

function rejected(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/**
 * Writes the sessions the admin saw in the preview.
 * options: { dateFormat, replaceDates, fingerprint, today }
 * - The text is read again; if the result differs from the preview, nothing is written.
 * - A backup (VACUUM INTO) is taken first; if that fails, nothing is written.
 * - Each session is one transaction. A date that already has bhajans is skipped unless it is
 *   in replaceDates (the dates the admin agreed to replace after seeing them in the preview).
 */
async function commitSessionImport(fullText, options = {}) {
  const preview = await previewSessionImport(fullText, options);
  if (!options.fingerprint || options.fingerprint !== preview.fingerprint) {
    throw new ImportChangedError(
      "The sessions changed since the preview (or the preview is missing). Please check the preview again before importing."
    );
  }
  const ready = preview.sessions.filter((s) => s.status === "ready");
  if (ready.length === 0) {
    throw rejected("There is no session ready to import.");
  }

  let backupFile;
  try {
    backupFile = await createBackup("before_import");
  } catch (err) {
    throw new Error(`A backup could not be taken first, so nothing was imported (${err.message}).`);
  }

  const replaceDates = new Set(Array.isArray(options.replaceDates) ? options.replaceDates : []);
  const results = [];
  let singersAdded = 0;
  for (const session of ready) {
    try {
      const outcome = await sequelize.transaction(async (transaction) => {
        const existing = await BhajanSubmission.count({
          where: { session_date: session.date },
          transaction
        });
        if (existing > 0 && !replaceDates.has(session.date)) {
          return { status: "skipped", existing };
        }
        if (existing > 0) {
          await BhajanSubmission.destroy({ where: { session_date: session.date }, transaction });
        }

        const directory = await Singer.findAll({ attributes: ["id", "name", "gender"], raw: true, transaction });
        const byName = new Map(directory.map((s) => [normalizeName(s.name), s]));
        let added = 0;
        for (const name of singerNamesIn(session)) {
          const key = normalizeName(name);
          if (!key || byName.has(key)) continue;
          const created = await Singer.create({ name: name.trim(), gender: null }, { transaction });
          byName.set(key, { id: created.id, name: created.name, gender: null });
          added++;
        }

        await BhajanSubmission.bulkCreate(
          session.bhajans.map((b) => ({
            session_date: session.date,
            singer_name: b.singer_name,
            gender: (byName.get(normalizeName(b.singer_name)) || {}).gender || null,
            partner_name: b.partner_name,
            title: b.title,
            deity: b.deity,
            scale: b.scale,
            speed: b.speed,
            list_order: b.list_order,
            master_id: b.master_id
          })),
          { transaction }
        );
        return { status: "imported", existing, added };
      });
      singersAdded += outcome.added || 0;
      results.push({
        date: session.date,
        dateLabel: session.dateLabel,
        status: outcome.status,
        count: outcome.status === "imported" ? session.bhajans.length : 0,
        replaced: outcome.status === "imported" ? outcome.existing : 0,
        message:
          outcome.status === "skipped"
            ? `Skipped: this date already has ${outcome.existing} bhajan(s).`
            : outcome.existing > 0
              ? `Replaced the ${outcome.existing} bhajan(s) that were there.`
              : null
      });
    } catch (err) {
      results.push({
        date: session.date,
        dateLabel: session.dateLabel,
        status: "failed",
        count: 0,
        replaced: 0,
        message: `Not imported: ${err.message}`
      });
    }
  }

  if (singersAdded > 0) invalidateSingerCache();
  const imported = results.filter((r) => r.status === "imported");
  return {
    backupFile,
    results,
    singersAdded,
    totals: {
      imported: imported.length,
      bhajans: imported.reduce((sum, r) => sum + r.count, 0),
      skipped: results.filter((r) => r.status === "skipped").length,
      failed: results.filter((r) => r.status === "failed").length
    }
  };
}

module.exports = {
  parseSessionText,
  previewSessionImport,
  commitSessionImport,
  ImportChangedError,
  readDateOnLine,
  parseDateString,
  normalizeDeity,
  inferDeity,
  DEITY_KEYWORDS,
  PLACEHOLDER_SINGER
};
