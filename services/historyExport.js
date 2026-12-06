// The session history as a spreadsheet (release plan S8f): every bhajan sung (or marked), one row each, the newest
// session first and each session in its lineup's order: the date, the session, its place, the deity, the bhajan, the
// singer and the partner, the voice, the pitch, the tempo, the raag and its Songbook number. A range of dates is
// optional. Coordinators open it in Excel or Google Sheets to look back, filter and count.
"use strict";

const ExcelJS = require("exceljs");
const { Op } = require("sequelize");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionPermission = require("../models/SessionPermission");
const { sortLineup } = require("./lineup");
const { getWesternScale } = require("./helpers");

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function voiceWord(gender) {
  const g = String(gender || "").trim();
  if (/^f|^lad/i.test(g)) return "Ladies";
  if (/^m|^gent/i.test(g)) return "Gents";
  return g;
}

function dateOf(ymd) {
  const [y, m, d] = String(ymd).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function sessionWord(ymd, perm) {
  const weekday = dateOf(ymd).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  if (!perm) return `${weekday} bhajans`;
  const kind = perm.type === "festival" ? "Festival" : "Special";
  return perm.description ? `${kind}: ${perm.description}` : `${kind} (${weekday})`;
}

/** { workbook, sessions, bhajans } for the dates from..to (both optional, YYYY-MM-DD). */
async function historyWorkbook({ from = "", to = "" } = {}) {
  const range = {};
  if (DAY.test(from)) range[Op.gte] = from;
  if (DAY.test(to)) range[Op.lte] = to;
  const where = Object.getOwnPropertySymbols(range).length ? { session_date: range } : {};
  const [rows, perms] = await Promise.all([BhajanSubmission.findAll({ where, raw: true }), SessionPermission.findAll({ raw: true })]);
  const permOf = new Map(perms.map((p) => [String(p.date), p]));
  const byDate = new Map();
  for (const row of rows) {
    const date = String(row.session_date);
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(row);
  }
  const dates = [...byDate.keys()].sort((a, b) => b.localeCompare(a));

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Bhajan Planner";
  const sheet = workbook.addWorksheet("Session history", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [
    { header: "Date", key: "date", width: 13, style: { numFmt: "d mmm yyyy" } },
    { header: "Session", key: "session", width: 26 },
    { header: "Place", key: "place", width: 7 },
    { header: "Deity", key: "deity", width: 13 },
    { header: "Bhajan", key: "title", width: 42 },
    { header: "Singer", key: "singer", width: 22 },
    { header: "Partner", key: "partner", width: 22 },
    { header: "Voice", key: "voice", width: 8 },
    { header: "Pitch", key: "scale", width: 7 },
    { header: "Western", key: "western", width: 9 },
    { header: "Tempo", key: "speed", width: 9 },
    { header: "Raag", key: "raga", width: 16 },
    { header: "Songbook no.", key: "master", width: 12 }
  ];
  sheet.getRow(1).font = { bold: true };
  for (const date of dates) {
    const lineup = sortLineup(byDate.get(date));
    const session = sessionWord(date, permOf.get(date));
    lineup.forEach((row, index) => {
      const western = row.scale ? getWesternScale(row.scale) : "";
      sheet.addRow({
        date: dateOf(date),
        session,
        place: index + 1,
        deity: row.deity || "",
        title: row.title || "",
        singer: row.singer_name || "",
        partner: row.partner_name || "",
        voice: voiceWord(row.gender),
        scale: row.scale || "",
        western: western && western !== "-" ? western : "",
        speed: row.speed || "",
        raga: row.raga || "",
        master: Number(row.master_id) > 0 ? Number(row.master_id) : ""
      });
    });
  }
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columns.length } };
  return { workbook, sessions: dates.length, bhajans: rows.length };
}

module.exports = { historyWorkbook };
