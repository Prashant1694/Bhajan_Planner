// Settings the coordinators choose on the Rules page, kept in the database's _app_meta table (key, value), so they
// travel with its backups.
// "Sung recently" (release plan S3.6): the session console counted a bhajan sung in the last two sessions as sung
// recently and Mark one sung in the last 30 days; both now read one number of days.
"use strict";

const sequelize = require("../config/database");

const RECENTLY_SUNG = { key: "recently_sung_days", fallback: 30, choices: [14, 21, 30, 45, 60, 90] };
const CACHE_MS = 60 * 1000;
let cached = null;

async function ensureTable() {
  await sequelize.query("CREATE TABLE IF NOT EXISTS _app_meta (key VARCHAR(100) PRIMARY KEY, value TEXT)");
}

/** How many days back a bhajan counts as sung recently (30 unless the coordinators chose otherwise). */
async function recentlySungDays() {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  let value = RECENTLY_SUNG.fallback;
  try {
    await ensureTable();
    const [rows] = await sequelize.query("SELECT value FROM _app_meta WHERE key = :key LIMIT 1", {
      replacements: { key: RECENTLY_SUNG.key }
    });
    const chosen = rows.length ? parseInt(rows[0].value, 10) : NaN;
    if (RECENTLY_SUNG.choices.includes(chosen)) value = chosen;
  } catch (err) {
    console.error("[Settings] Could not read the recently sung days:", err && err.message);
  }
  cached = { value, at: Date.now() };
  return value;
}

/** Saves one of the choices; false for anything else. */
async function setRecentlySungDays(days) {
  const chosen = parseInt(days, 10);
  if (!RECENTLY_SUNG.choices.includes(chosen)) return false;
  await ensureTable();
  await sequelize.query(
    "INSERT INTO _app_meta (key, value) VALUES (:key, :value) ON CONFLICT(key) DO UPDATE SET value = :value",
    { replacements: { key: RECENTLY_SUNG.key, value: String(chosen) } }
  );
  cached = { value: chosen, at: Date.now() };
  return true;
}

module.exports = {
  recentlySungDays,
  setRecentlySungDays,
  RECENTLY_SUNG_CHOICES: RECENTLY_SUNG.choices,
  RECENTLY_SUNG_DEFAULT: RECENTLY_SUNG.fallback
};
