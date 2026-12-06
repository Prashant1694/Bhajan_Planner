// The analytics page's figures (release plan S6), from what really happened: only sessions held (up to today) count
// as sung; a bhajan is one bhajan however its title was typed (the Songbook's id, else its title's key); a singer is
// one singer however their name was typed, as lead or as partner; a bhajan for two deities counts for each.
// computeAnalytics() is pure (rows in, figures out) so the page, its PDF and the tests read the same numbers.
"use strict";

const { Op } = require("sequelize");
const { deityNamesOf, normalizeName, getLocalDateStr } = require("./helpers");
const { normalizeTitleKey } = require("./catalogCache");

const DAY_MS = 24 * 60 * 60 * 1000;

// The periods offered, the default first.
const RANGES = [
  { key: "12m", label: "Last 12 months", months: 12 },
  { key: "6m", label: "Last 6 months", months: 6 },
  { key: "3m", label: "Last 3 months", months: 3 },
  { key: "year", label: "This year" },
  { key: "all", label: "All time" },
  { key: "custom", label: "Chosen dates" }
];

const TEMPO_BUCKETS = [
  { key: "slow", label: "Slow" },
  { key: "mediumSlow", label: "Medium slow" },
  { key: "medium", label: "Medium" },
  { key: "mediumFast", label: "Medium fast" },
  { key: "fast", label: "Fast" }
];

// How early a bhajan was marked before its session (label: short, for a chart's axis; long: for words).
const MARKING_BUCKETS = [
  { key: "day", label: "Same day", long: "On the session's day", min: -Infinity, max: 0 },
  { key: "d1", label: "1 day", long: "1 day before", min: 1, max: 1 },
  { key: "d2", label: "2–3 days", long: "2–3 days before", min: 2, max: 3 },
  { key: "d4", label: "4–6 days", long: "4–6 days before", min: 4, max: 6 },
  { key: "w1", label: "7+ days", long: "A week or more before", min: 7, max: Infinity }
];

// A singer who has not sung for this long is "resting" (shown so the coordinators can ask them).
const RESTING_WEEKS = 8;
// A bhajan not sung for this long, that was sung before, is worth bringing back.
const NOT_SUNG_DAYS = 365;

const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const dayNumber = (s) => Math.round(Date.parse(`${s}T00:00:00Z`) / DAY_MS);
const fromDayNumber = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const addDaysTo = (s, n) => fromDayNumber(dayNumber(s) + n);

function addMonths(day, months) {
  const [y, m, d] = day.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}

/** Integer percentages summing to 100 (largest remainder); all 0 when nothing was counted. */
function allocatePercentages(counts) {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (total <= 0) return counts.map(() => 0);
  const exact = counts.map((n) => (n / total) * 100);
  const floored = exact.map((v) => Math.floor(v));
  let remainder = 100 - floored.reduce((sum, v) => sum + v, 0);
  const ranked = exact
    .map((v, idx) => ({ idx, frac: v - floored[idx], count: counts[idx] }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < ranked.length && remainder > 0; i += 1) {
    floored[ranked[i].idx] += 1;
    remainder -= 1;
  }
  return floored;
}

function classifyTempo(raw) {
  const sp = String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  if (sp === "slow" || sp === "vilambit") return "slow";
  if (sp === "medium slow") return "mediumSlow";
  if (sp === "medium" || sp === "madhya") return "medium";
  if (sp === "medium fast") return "mediumFast";
  if (sp === "fast" || sp === "drut") return "fast";
  return "unspecified";
}

/**
 * The period asked for (?range=, ?from=&to=), as days: { key, label, from, to, prev }. The end is never after today
 * (a session still to come has not been sung); prev is the period of the same length just before (none for all time).
 */
function resolveRange(query = {}, today = getLocalDateStr(), earliest = null) {
  const wanted = RANGES.find((r) => r.key === query.range) || null;
  let key = wanted ? wanted.key : "12m";
  let from;
  let to = today;
  if (query.from || query.to || key === "custom") {
    if (isDay(query.from) && isDay(query.to) && query.from <= query.to) {
      key = "custom";
      from = query.from;
      to = query.to > today ? today : query.to;
      if (from > to) from = to;
    } else {
      key = "12m";
    }
  }
  if (key !== "custom") {
    const def = RANGES.find((r) => r.key === key);
    if (def.months) from = addDays(addMonths(today, -def.months), 1);
    else if (key === "year") from = `${today.slice(0, 4)}-01-01`;
    else from = earliest && isDay(earliest) && earliest <= today ? earliest : addDays(addMonths(today, -12), 1);
  }
  const span = dayNumber(to) - dayNumber(from) + 1;
  const prev = key === "all" ? null : { from: addDaysTo(from, -span), to: addDaysTo(from, -1) };
  const label = key === "custom" ? "Chosen dates" : RANGES.find((r) => r.key === key).label;
  return { key, label, from, to, days: span, prev };
}

function addDays(day, n) {
  return addDaysTo(day, n);
}

// The local calendar day of a moment (marking time), in the app's time zone (app.js sets TZ).
function localDay(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// The periods a time line is drawn in: months for up to two years, else years.
function timeBuckets(from, to) {
  const months = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + (Number(to.slice(5, 7)) - Number(from.slice(5, 7))) + 1;
  if (months <= 24) {
    const list = [];
    for (let i = 0; i < months; i += 1) {
      const key = addMonths(`${from.slice(0, 7)}-01`, i).slice(0, 7);
      list.push({ key, kind: "month" });
    }
    return list;
  }
  const list = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y += 1) list.push({ key: String(y), kind: "year" });
  return list;
}

/**
 * The figures for a period. rows: every bhajan marked for a session up to the period's end (history counts for "first
 * time" and "not sung for a year"): { session_date, singer_name, partner_name, gender, title, deity, speed, raga,
 * master_id, created_at }. masters: the Songbook's bhajans { id, title, deity, raga, tempo }. roster: the singers
 * { id, name }. streams: live streams { session_date, started_at, ended_at, peak_listeners }. recordings: published
 * recordings { session_date, duration_seconds }.
 */
function computeAnalytics({ rows = [], masters = [], roster = [], streams = [], recordings = [], range, today }) {
  const { from, to } = range;
  const masterById = new Map(masters.map((m) => [Number(m.id), m]));
  const masterByTitle = new Map();
  for (const m of masters) {
    const k = normalizeTitleKey(m.title);
    if (k && !masterByTitle.has(k)) masterByTitle.set(k, m);
  }
  const rosterByName = new Map(roster.map((s) => [normalizeName(s.name), s]));

  // One key and one name for each bhajan and each singer, whatever the spelling.
  const spellings = new Map(); // key -> Map(spelling -> count)
  const noteSpelling = (key, text) => {
    if (!spellings.has(key)) spellings.set(key, new Map());
    const m = spellings.get(key);
    m.set(text, (m.get(text) || 0) + 1);
  };
  const usualSpelling = (key) => {
    const m = spellings.get(key);
    if (!m) return "";
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
  };
  function bhajanOf(row) {
    const master = (row.master_id && masterById.get(Number(row.master_id))) || masterByTitle.get(normalizeTitleKey(row.title)) || null;
    if (master) return { key: `m:${master.id}`, master };
    const key = `t:${normalizeTitleKey(row.title) || String(row.title || "").trim().toLowerCase()}`;
    noteSpelling(key, String(row.title || "").trim());
    return { key, master: null };
  }
  function singerKey(name) {
    const n = normalizeName(name);
    if (!n) return null;
    const known = rosterByName.get(n);
    if (!known) noteSpelling(`s:${n}`, String(name).trim().replace(/\s+/g, " "));
    return known ? `r:${known.id}` : `s:${n}`;
  }
  const singerName = (key) => {
    if (key.startsWith("r:")) {
      const s = roster.find((r) => `r:${r.id}` === key);
      return s ? s.name : "?";
    }
    return usualSpelling(key);
  };
  const bhajanTitle = (key, master) => (master ? master.title : usualSpelling(key));
  // A deity under its usual name ("Devi" is shown as the Deities list names it), two joined.
  const deityText = (x) => deityNamesOf(x.row.deity || (x.master && x.master.deity)).join(", ");

  // Every row, read once: its day, bhajan and singers.
  const all = rows
    .filter((r) => isDay(r.session_date) && r.session_date <= to)
    .map((r) => {
      const b = bhajanOf(r);
      const lead = singerKey(r.singer_name);
      const partner = singerKey(r.partner_name);
      return { row: r, day: r.session_date, bhajan: b.key, master: b.master, lead, partner: partner && partner !== lead ? partner : null };
    });
  const inRange = (from_, to_) => all.filter((x) => x.day >= from_ && x.day <= to_);
  const current = inRange(from, to);

  // When each bhajan and each singer was first and last sung (up to the period's end).
  const firstSung = new Map();
  const lastSung = new Map();
  const singerLast = new Map();
  const timesBefore = new Map();
  const sampleOf = new Map(); // a row of each bhajan (its Songbook entry and deity)
  for (const x of all) {
    if (!sampleOf.has(x.bhajan)) sampleOf.set(x.bhajan, x);
    if (!firstSung.has(x.bhajan) || x.day < firstSung.get(x.bhajan)) firstSung.set(x.bhajan, x.day);
    if (!lastSung.has(x.bhajan) || x.day > lastSung.get(x.bhajan)) lastSung.set(x.bhajan, x.day);
    timesBefore.set(x.bhajan, (timesBefore.get(x.bhajan) || 0) + 1);
    for (const s of [x.lead, x.partner]) if (s && (!singerLast.has(s) || x.day > singerLast.get(s))) singerLast.set(s, x.day);
  }

  function totals(list) {
    const sessions = new Set(list.map((x) => x.day));
    const bhajans = new Set(list.map((x) => x.bhajan));
    const singers = new Set();
    for (const x of list) {
      if (x.lead) singers.add(x.lead);
      if (x.partner) singers.add(x.partner);
    }
    return {
      sessions: sessions.size,
      sung: list.length,
      different: bhajans.size,
      singers: singers.size,
      perSession: sessions.size ? Math.round((list.length / sessions.size) * 10) / 10 : 0
    };
  }
  const now = totals(current);
  const before = range.prev ? totals(inRange(range.prev.from, range.prev.to)) : null;
  const firstTime = new Set(current.filter((x) => firstSung.get(x.bhajan) >= from).map((x) => x.bhajan)).size;
  const delta = (k) => (before ? now[k] - before[k] : null);
  const kpis = {
    ...now,
    firstTime,
    before,
    change: before
      ? { sessions: delta("sessions"), sung: delta("sung"), different: delta("different"), singers: delta("singers"), perSession: Math.round((now.perSession - before.perSession) * 10) / 10 }
      : null
  };

  // Over time.
  const buckets = timeBuckets(from, to).map((b) => ({ ...b, sung: 0, sessions: 0 }));
  const bucketOf = new Map(buckets.map((b) => [b.key, b]));
  const sessionsSeen = new Set();
  for (const x of current) {
    const b = bucketOf.get(buckets.length && buckets[0].kind === "year" ? x.day.slice(0, 4) : x.day.slice(0, 7));
    if (!b) continue;
    b.sung += 1;
    if (!sessionsSeen.has(x.day)) {
      sessionsSeen.add(x.day);
      b.sessions += 1;
    }
  }

  // Deities: a bhajan for two deities counts for each.
  const byDeity = new Map();
  for (const x of current) {
    const names = deityNamesOf(x.row.deity || (x.master && x.master.deity));
    for (const name of names.length ? names : ["Not given"]) byDeity.set(name, (byDeity.get(name) || 0) + 1);
  }
  const deityEntries = [...byDeity.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const deityPcts = allocatePercentages(deityEntries.map(([, n]) => n));
  const deities = deityEntries.map(([name, count], i) => ({ name, count, pct: deityPcts[i] }));
  const deitySessions = new Map();
  for (const x of current) {
    for (const name of deityNamesOf(x.row.deity || (x.master && x.master.deity))) {
      if (!deitySessions.has(name)) deitySessions.set(name, new Set());
      deitySessions.get(name).add(x.day);
    }
  }
  for (const d of deities) d.sessions = deitySessions.has(d.name) ? deitySessions.get(d.name).size : 0;

  // Tempo, slow to fast (the Songbook's tempo when the entry gave none).
  const tempoCounts = Object.fromEntries([...TEMPO_BUCKETS.map((b) => [b.key, 0]), ["unspecified", 0]]);
  for (const x of current) {
    let k = classifyTempo(x.row.speed);
    if (k === "unspecified" && x.master) k = classifyTempo(x.master.tempo);
    tempoCounts[k] += 1;
  }
  const tempoList = [...TEMPO_BUCKETS, { key: "unspecified", label: "Not given" }];
  const tempoPcts = allocatePercentages(tempoList.map((b) => tempoCounts[b.key]));
  const tempo = tempoList.map((b, i) => ({ key: b.key, label: b.label, count: tempoCounts[b.key], pct: tempoPcts[i] }));

  // Raags: the entry's, else the Songbook's; the ten most sung, the rest together.
  const byRaag = new Map();
  let raagNotGiven = 0;
  for (const x of current) {
    const raw = String(x.row.raga || (x.master && x.master.raga) || "").trim();
    if (!raw || raw === "-") {
      raagNotGiven += 1;
      continue;
    }
    const k = raw.toLowerCase().replace(/\s+/g, " ");
    noteSpelling(`g:${k}`, raw.replace(/\s+/g, " "));
    byRaag.set(k, (byRaag.get(k) || 0) + 1);
  }
  const raagSorted = [...byRaag.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const raags = raagSorted.slice(0, 10).map(([k, count]) => ({ name: usualSpelling(`g:${k}`), count }));
  const raagOther = raagSorted.slice(10).reduce((sum, [, n]) => sum + n, 0);

  // The bhajans most sung in the period.
  const perBhajan = new Map();
  for (const x of current) {
    const e = perBhajan.get(x.bhajan) || { key: x.bhajan, master: x.master, count: 0, singers: new Set(), deity: deityText(x) };
    e.count += 1;
    if (x.lead) e.singers.add(x.lead);
    perBhajan.set(x.bhajan, e);
  }
  const mostSung = [...perBhajan.values()]
    .sort((a, b) => b.count - a.count || String(lastSung.get(b.key)).localeCompare(String(lastSung.get(a.key))))
    .slice(0, 15)
    .map((e) => ({ title: bhajanTitle(e.key, e.master), masterId: e.master ? e.master.id : null, deity: e.deity, count: e.count, singers: e.singers.size, lastSung: lastSung.get(e.key) }));
  const sungOnce = [...perBhajan.values()].filter((e) => e.count === 1).length;

  // Sung before, not for a year: worth bringing back (the ones sung most often first).
  const yearAgo = addDays(to, -NOT_SUNG_DAYS);
  const notForAYear = [...lastSung.entries()]
    .filter(([, day]) => day < yearAgo)
    .map(([key, day]) => {
      const x = sampleOf.get(key);
      return { title: bhajanTitle(key, x.master), masterId: x.master ? x.master.id : null, deity: deityText(x), lastSung: day, times: timesBefore.get(key) };
    })
    .sort((a, b) => b.times - a.times || a.lastSung.localeCompare(b.lastSung))
    .slice(0, 15);

  // Singers: how often each took part (lead or partner), on how many evenings, and when last.
  const perSinger = new Map();
  for (const x of current) {
    for (const [s, role] of [[x.lead, "lead"], [x.partner, "partner"]]) {
      if (!s) continue;
      const e = perSinger.get(s) || { key: s, lead: 0, partner: 0, days: new Set() };
      e[role] += 1;
      e.days.add(x.day);
      perSinger.set(s, e);
    }
  }
  const singers = [...perSinger.values()]
    .map((e) => ({
      name: singerName(e.key),
      lead: e.lead,
      partner: e.partner,
      sessions: e.days.size,
      lastSang: singerLast.get(e.key),
      weeksSince: Math.floor((dayNumber(to) - dayNumber(singerLast.get(e.key))) / 7)
    }))
    .sort((a, b) => b.lead + b.partner - (a.lead + a.partner) || b.sessions - a.sessions || a.name.localeCompare(b.name));
  // Roster singers who sang before but not in the last few weeks of the period.
  const restingSince = addDays(to, -RESTING_WEEKS * 7);
  const resting = roster
    .map((s) => ({ name: s.name, lastSang: singerLast.get(`r:${s.id}`) }))
    .filter((s) => s.lastSang && s.lastSang < restingSince)
    .map((s) => ({ ...s, weeksSince: Math.floor((dayNumber(to) - dayNumber(s.lastSang)) / 7) }))
    .sort((a, b) => a.lastSang.localeCompare(b.lastSang) || a.name.localeCompare(b.name));
  const neverSang = roster.filter((s) => !singerLast.has(`r:${s.id}`)).length;

  // Voices: the lead's voice as marked.
  const voices = { female: 0, male: 0, other: 0 };
  for (const x of current) {
    const g = String(x.row.gender || "").toLowerCase();
    if (g.startsWith("f")) voices.female += 1;
    else if (g.startsWith("m")) voices.male += 1;
    else voices.other += 1;
  }
  const voicePcts = allocatePercentages([voices.female, voices.male, voices.other]);
  voices.femalePct = voicePcts[0];
  voices.malePct = voicePcts[1];

  // Marking: how many days before its session each bhajan was marked.
  const leads = [];
  const markCounts = Object.fromEntries(MARKING_BUCKETS.map((b) => [b.key, 0]));
  for (const x of current) {
    const marked = x.row.created_at ? localDay(x.row.created_at) : null;
    if (!marked) continue;
    const days = dayNumber(x.day) - dayNumber(marked);
    if (days < -1) continue; // entered after the session (an archive typed in later): not a marking
    leads.push(Math.max(0, days));
    const bucket = MARKING_BUCKETS.find((b) => days >= b.min && days <= b.max) || MARKING_BUCKETS[0];
    markCounts[bucket.key] += 1;
  }
  const markPcts = allocatePercentages(MARKING_BUCKETS.map((b) => markCounts[b.key]));
  const marking = {
    counted: leads.length,
    medianDays: median(leads),
    buckets: MARKING_BUCKETS.map((b, i) => ({ key: b.key, label: b.label, long: b.long, count: markCounts[b.key], pct: markPcts[i] }))
  };

  // Listeners: the live streams of the period.
  const streamDay = (s) => (isDay(s.session_date) ? s.session_date : s.started_at ? localDay(s.started_at) : null);
  const periodStreams = streams
    .map((s) => ({ day: streamDay(s), peak: Number(s.peak_listeners) || 0, minutes: s.started_at && s.ended_at ? Math.max(0, Math.round((new Date(s.ended_at) - new Date(s.started_at)) / 60000)) : 0 }))
    .filter((s) => s.day && s.day >= from && s.day <= to);
  const byStreamDay = new Map();
  for (const s of periodStreams) {
    const e = byStreamDay.get(s.day) || { day: s.day, peak: 0, minutes: 0 };
    e.peak = Math.max(e.peak, s.peak);
    e.minutes += s.minutes;
    byStreamDay.set(s.day, e);
  }
  const streamDays = [...byStreamDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const best = streamDays.reduce((m, s) => (!m || s.peak > m.peak ? s : m), null);
  const listeners = {
    evenings: streamDays.length,
    hours: Math.round((streamDays.reduce((sum, s) => sum + s.minutes, 0) / 60) * 10) / 10,
    averagePeak: streamDays.length ? Math.round((streamDays.reduce((sum, s) => sum + s.peak, 0) / streamDays.length) * 10) / 10 : 0,
    best: best && best.peak > 0 ? { day: best.day, peak: best.peak } : null,
    days: streamDays.slice(-26)
  };

  // Recordings published for the period's sessions.
  const periodRecordings = recordings.filter((r) => isDay(r.session_date) && r.session_date >= from && r.session_date <= to);
  const recordedDays = new Set(periodRecordings.map((r) => r.session_date));
  const heldDays = new Set(current.map((x) => x.day));
  const recordingsOut = {
    count: periodRecordings.length,
    hours: Math.round((periodRecordings.reduce((sum, r) => sum + (Number(r.duration_seconds) || 0), 0) / 3600) * 10) / 10,
    sessionsRecorded: [...recordedDays].filter((d) => heldDays.has(d)).length,
    sessionsHeld: heldDays.size
  };

  return {
    range,
    today,
    kpis,
    timeline: buckets,
    deities,
    tempo,
    raags,
    raagOther,
    raagNotGiven,
    mostSung,
    sungOnce,
    notForAYear,
    singers,
    resting,
    neverSang,
    rosterSize: roster.length,
    voices,
    marking,
    listeners,
    recordings: recordingsOut,
    empty: current.length === 0
  };
}

/** Reads what the figures need from the database and computes them for the period asked for. */
async function analyticsFor(query = {}, today = getLocalDateStr()) {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const MasterBhajan = require("../models/MasterBhajan");
  const Singer = require("../models/Singer");
  const LiveStream = require("../models/LiveStream");
  const SessionAudio = require("../models/SessionAudio");
  const earliestRow = await BhajanSubmission.min("session_date");
  const range = resolveRange(query, today, earliestRow ? String(earliestRow).slice(0, 10) : null);
  const [rows, masters, roster, streams, recordings] = await Promise.all([
    BhajanSubmission.findAll({
      attributes: ["session_date", "singer_name", "partner_name", "gender", "title", "deity", "speed", "raga", "master_id", "created_at"],
      where: { session_date: { [Op.lte]: range.to } },
      raw: true
    }),
    MasterBhajan.findAll({ attributes: ["id", "title", "deity", "raga", "tempo"], raw: true }),
    Singer.findAll({ attributes: ["id", "name"], raw: true }),
    LiveStream.findAll({ attributes: ["session_date", "started_at", "ended_at", "peak_listeners"], raw: true }),
    SessionAudio.findAll({ attributes: ["session_date", "duration_seconds"], where: { is_published: true }, raw: true })
  ]);
  return computeAnalytics({ rows, masters, roster, streams, recordings, range, today });
}

module.exports = {
  RANGES,
  TEMPO_BUCKETS,
  MARKING_BUCKETS,
  RESTING_WEEKS,
  NOT_SUNG_DAYS,
  resolveRange,
  computeAnalytics,
  analyticsFor,
  allocatePercentages,
  classifyTempo,
  addMonths
};
