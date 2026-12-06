// The Songbook's edit history (release plan S8g): each change an admin makes to a bhajan (added, corrected, its
// recording linked, archived, restored) goes in the audit log with what changed, and the bhajan's page shows its
// last changes to the admins. A long text (the words, the raag's notes) is named, not copied.
"use strict";

const { Op } = require("sequelize");
const AdminAuditLog = require("../models/AdminAuditLog");
const { recordAudit } = require("./auditLog");

const FIELDS = [
  ["title", "title"],
  ["deity", "deity"],
  ["level", "level"],
  ["tempo", "tempo"],
  ["raga", "raag"],
  ["raga_notes", "raag notes", "long"],
  ["shruti", "pitch (gents)"],
  ["shruti_female", "pitch (ladies)"],
  ["language", "language"],
  ["lyrics", "words", "long"],
  ["sheet_filename", "sheet"],
  ["recording_url", "recording"],
  ["title_deva", "title in Devanagari"],
  ["lyrics_deva", "words in Devanagari", "long"]
];

const text = (value) => (value == null ? "" : String(value).trim());
const shown = (value) => {
  const t = text(value);
  if (!t) return "none";
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
};

/** What changed between the stored bhajan and the fields saved (only the fields given count), in words. */
function describeBhajanChanges(before, after) {
  const changes = [];
  for (const [key, label, long] of FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(after || {}, key) || after[key] === undefined) continue;
    const was = text(before ? before[key] : "");
    const now = text(after[key]);
    if (was === now) continue;
    if (long) changes.push(!was ? `${label} added` : !now ? `${label} removed` : `${label} changed`);
    else changes.push(`${label}: ${shown(was)} → ${shown(now)}`);
  }
  return changes;
}

function targetOf(bhajan) {
  return `bhajan ${bhajan.id} (${text(bhajan.title)})`;
}

/** One line in the audit log for a change to a bhajan. */
function recordSongbook(req, action, bhajan, details) {
  if (!bhajan || !bhajan.id) return Promise.resolve();
  return recordAudit(req, `SONGBOOK_${action}`, targetOf(bhajan), details || null);
}

const WORDS = { ADD: "Added", EDIT: "Corrected", RECORDING: "Recording", ARCHIVE: "Archived", RESTORE: "Restored" };

/** A bhajan's last changes, newest first: { at, by, what, details }. */
async function historyOf(id, limit = 12) {
  const rows = await AdminAuditLog.findAll({
    where: { action: { [Op.like]: "SONGBOOK_%" }, target: { [Op.like]: `bhajan ${Number(id)} (%` } },
    order: [["created_at", "DESC"], ["id", "DESC"]],
    limit,
    raw: true
  });
  return rows.map((row) => ({
    at: row.created_at,
    by: row.admin_name || "",
    what: WORDS[String(row.action).replace(/^SONGBOOK_/, "")] || row.action,
    details: row.details || ""
  }));
}

module.exports = { describeBhajanChanges, recordSongbook, historyOf };
