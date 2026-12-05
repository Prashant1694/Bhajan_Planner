/**
 * The bhajans' words in Devanagari (multilingual module L9). Written once for the catalogue from its Roman words
 * and shipped in data/bhajan-words-deva.json: { "<id>": { "title", "words", "from" } }, where `from` is the
 * romanKey of the Roman words they were written from. At start-up the file reaches every database (like
 * master_bhajans.json): a bhajan gets them when its Roman words are still the ones they were written from and no
 * admin has checked (and so perhaps corrected) its Devanagari. Gujarati script is made from the Devanagari letter
 * by letter (public/js/ui/scriptConvert.js), so one copy is written and checked for both.
 *
 * A page shows them (scriptFor) only while they belong to the Roman words: when an admin changes the Roman words,
 * the Devanagari stays stored but is not shown until someone checks or rewrites it.
 *
 * Admins correct them in the Songbook's editor (editorUpdate). A bhajan an admin has saved them for, or ticked as
 * checked, keeps its Devanagari when the file changes.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Op } = require("sequelize");
const sequelize = require("../config/database");
const MasterBhajan = require("../models/MasterBhajan");
const { wordsFor } = require("../public/js/ui/scriptConvert");

const FILE = path.join(__dirname, "..", "data", "bhajan-words-deva.json");
const META_KEY = "bhajan_words_deva_sha256";

/** The Roman words as compared: line ends, spaces at line ends and blank lines at either end do not count. */
function normalizeWords(text) {
  const lines = String(text == null ? "" : text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join("\n");
}

/** A short fingerprint of the Roman words. */
function romanKey(lyrics) {
  return crypto.createHash("sha256").update(normalizeWords(lyrics)).digest("hex").slice(0, 16);
}

/** Whether the stored Devanagari may be shown for this bhajan. */
function devanagariIsCurrent(bhajan) {
  if (!bhajan || !bhajan.lyrics_deva) return false;
  if (bhajan.lyrics_deva_checked_at) return true;
  return Boolean(bhajan.lyrics_deva_from) && bhajan.lyrics_deva_from === romanKey(bhajan.lyrics);
}

/**
 * The title and words in the script of `lang` ("hi": Devanagari, "gu": Gujarati), or null (English, or none to
 * show): { title, words, checked, lang }.
 */
function scriptFor(bhajan, lang) {
  if ((lang !== "hi" && lang !== "gu") || !devanagariIsCurrent(bhajan)) return null;
  return {
    title: bhajan.title_deva ? wordsFor(lang, bhajan.title_deva) : "",
    words: wordsFor(lang, bhajan.lyrics_deva),
    checked: Boolean(bhajan.lyrics_deva_checked_at),
    lang
  };
}

function readFile() {
  try {
    const text = fs.readFileSync(FILE, "utf8");
    const data = JSON.parse(text);
    if (!data || typeof data !== "object") return null;
    return { data, hash: crypto.createHash("sha256").update(text).digest("hex") };
  } catch (err) {
    if (err && err.code !== "ENOENT")
      console.error("⚠️ data/bhajan-words-deva.json could not be read:", err.message);
    return null;
  }
}

/**
 * Brings the file's Devanagari to the database once per version of the file. Returns { applied, skipped } or
 * null when there was nothing to do.
 */
async function syncDevanagariWords() {
  try {
    const file = readFile();
    if (!file) return null;
    await sequelize.query(
      "CREATE TABLE IF NOT EXISTS _app_meta (key VARCHAR(100) PRIMARY KEY, value TEXT)"
    );
    const [meta] = await sequelize.query("SELECT value FROM _app_meta WHERE key = :key LIMIT 1", {
      replacements: { key: META_KEY }
    });
    if (meta && meta[0] && meta[0].value === file.hash) return null;

    const ids = Object.keys(file.data).map(Number).filter(Number.isInteger);
    const rows = await MasterBhajan.findAll({
      where: { id: { [Op.in]: ids } },
      attributes: [
        "id",
        "lyrics",
        "title_deva",
        "lyrics_deva",
        "lyrics_deva_checked_at",
        "lyrics_deva_by"
      ],
      raw: true
    });
    let applied = 0;
    let skipped = 0;
    await sequelize.transaction(async (transaction) => {
      for (const row of rows) {
        const entry = file.data[String(row.id)];
        if (!entry || !entry.words) continue;
        // Checked or saved by an admin, or written from other Roman words: left as it is.
        if (
          row.lyrics_deva_checked_at ||
          row.lyrics_deva_by ||
          entry.from !== romanKey(row.lyrics)
        ) {
          skipped += 1;
          continue;
        }
        if (row.lyrics_deva === entry.words && row.title_deva === (entry.title || null)) continue;
        await MasterBhajan.update(
          {
            title_deva: entry.title || null,
            lyrics_deva: entry.words,
            lyrics_deva_from: entry.from
          },
          { where: { id: row.id }, transaction }
        );
        applied += 1;
      }
      await sequelize.query(
        "INSERT INTO _app_meta (key, value) VALUES (:key, :value) ON CONFLICT(key) DO UPDATE SET value = :value",
        {
          replacements: { key: META_KEY, value: file.hash },
          transaction
        }
      );
    });
    if (applied || skipped)
      console.log(
        `✅ Devanagari words: ${applied} bhajans updated, ${skipped} left as they are (checked, or their words changed).`
      );
    if (applied) {
      try {
        require("./catalogCache").invalidateMasterCache();
      } catch {
        // the cache is built after start-up anyway
      }
    }
    return { applied, skipped };
  } catch (err) {
    console.error("⚠️ Devanagari words sync failed:", err.message);
    return null;
  }
}

/** Whether a form's "checked" box came ticked (a JSON true, or a form's "on" / "1" / "true"). */
function isTicked(value) {
  return value === true || value === "on" || value === "1" || value === "true";
}

/**
 * What the Songbook's editor changes in a bhajan's Devanagari: the columns to update, or {} when its fields were not
 * sent or nothing changed. `stored`: the row as it is ({} for a new bhajan); `input`: { title_deva, lyrics_deva,
 * checked } from the form; `lyrics`: the bhajan's Roman words after the save; `by`: the admin's name. Saved
 * Devanagari belongs to the Roman words it was saved with; ticked, it is shown even after they change.
 */
function editorUpdate(stored, input, { lyrics, by, now = new Date() } = {}) {
  const row = stored || {};
  if (!input || input.lyrics_deva === undefined || input.title_deva === undefined) return {};
  const title = String(input.title_deva == null ? "" : input.title_deva)
    .trim()
    .normalize("NFC");
  const words = normalizeWords(input.lyrics_deva).normalize("NFC");
  const checked = isTicked(input.checked) && Boolean(words);
  const changed = title !== (row.title_deva || "") || words !== normalizeWords(row.lyrics_deva);
  if (!changed && checked === Boolean(row.lyrics_deva_checked_at)) return {};
  return {
    title_deva: title || null,
    lyrics_deva: words || null,
    lyrics_deva_from: words ? romanKey(lyrics) : null,
    lyrics_deva_checked_at: checked ? now : null,
    lyrics_deva_by: String(by || "Admin").slice(0, 100)
  };
}

/** What the editor shows of a bhajan's Devanagari: { title_deva, lyrics_deva, checked, current }. */
function editorView(bhajan) {
  const b = bhajan || {};
  return {
    title_deva: b.title_deva || "",
    lyrics_deva: b.lyrics_deva || "",
    checked: Boolean(b.lyrics_deva_checked_at),
    current: devanagariIsCurrent(b)
  };
}

module.exports = {
  romanKey,
  normalizeWords,
  devanagariIsCurrent,
  scriptFor,
  syncDevanagariWords,
  editorUpdate,
  editorView,
  isTicked,
  FILE
};
