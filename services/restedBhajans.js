// "Not sung here for a while" (release plan S7b): Mark's step 2 offers, after the singer's saved bhajans, a deity's
// bhajans the group has sung before but not for six months or more, the longest-rested first. Each past entry is
// matched to its Songbook bhajan as the Archives match them (the stored link first, then the title). Worked out once
// a day and kept until the history or the Songbook changes.
"use strict";

const { Sequelize } = require("sequelize");
const BhajanSubmission = require("../models/BhajanSubmission");
const { getLocalDateStr } = require("./helpers");
const { getMasterCatalog } = require("./catalogCache");
const { cleanAndStemBhajanTitle } = require("./fuzzyMatcher");
const { addDays } = require("./sessionTimes");

const RESTED_DAYS = 182;
const SHOWN = 8;

let version = 0;
let kept = null;
for (const hook of ["afterCreate", "afterUpdate", "afterDestroy", "afterBulkCreate", "afterBulkUpdate", "afterBulkDestroy"]) {
  BhajanSubmission.addHook(hook, () => {
    version += 1;
  });
}

// Songbook id -> the last day it was sung here (before today).
async function lastSungById(today) {
  const catalog = await getMasterCatalog();
  const key = `${version}|${catalog.catalogVersion}|${today}`;
  if (kept && kept.key === key) return kept.map;
  const rows = await BhajanSubmission.findAll({
    attributes: ["title", "master_id", [Sequelize.fn("MAX", Sequelize.col("session_date")), "last"]],
    where: { session_date: { [Sequelize.Op.lt]: today } },
    group: ["title", "master_id"],
    raw: true
  });
  const map = new Map();
  for (const row of rows) {
    let master = row.master_id ? catalog.fullById.get(Number(row.master_id)) : null;
    if (!master && row.title) {
      const lower = String(row.title).trim().toLowerCase();
      master = catalog.byExactLowerTitle.get(lower) || catalog.byStemmedTitle.get(cleanAndStemBhajanTitle(row.title)) || null;
    }
    if (!master) continue;
    const before = map.get(master.id);
    if (!before || row.last > before) map.set(master.id, row.last);
  }
  kept = { key, map };
  return map;
}

/**
 * The bhajans of `rows` (a deity's Songbook rows) that rest: { id: lastSungDay } for at most SHOWN of them, sung here
 * before and not in the last RESTED_DAYS days, the longest-rested first.
 */
async function restedAmong(rows, today = getLocalDateStr()) {
  const last = await lastSungById(today);
  const cutoff = addDays(today, -RESTED_DAYS);
  return rows
    .filter((row) => last.has(row.id) && last.get(row.id) < cutoff)
    .sort((a, b) => last.get(a.id).localeCompare(last.get(b.id)))
    .slice(0, SHOWN)
    .reduce((out, row) => ({ ...out, [row.id]: last.get(row.id) }), {});
}

module.exports = { restedAmong, RESTED_DAYS };
