/**
 * The Languages page's corrections (multilingual module L6): an admin changes a phrase in English, Hindi or
 * Gujarati; the change is kept in ui_translations and laid over the shipped text (services/i18n.js setOverrides),
 * so every page and the browser's phrases script (/i18n/<lang>.js, whose version follows its text) show it at once.
 *
 * A correction must keep the phrase's placeholders ({name}) and link names ([words](name)) exactly: a missing one
 * would show "{name}" or lose a link. A correction equal to the shipped text removes the row (back to shipped).
 */
"use strict";

const UiTranslation = require("../models/UiTranslation");
const i18n = require("./i18n");

const MAX_TEXT = 2000;
const PLACEHOLDER = /\{([a-zA-Z0-9_]+)\}/g;
const LINK = /\]\(([a-zA-Z0-9_]+)\)/g;

/** The corrections from the database, laid over the shipped text. Start-up and after every change. */
async function loadIntoMemory() {
  const rows = await UiTranslation.findAll({ raw: true });
  const next = {};
  for (const row of rows) {
    if (!i18n.LOCALES.includes(row.locale)) continue;
    (next[row.locale] = next[row.locale] || {})[row.key] = row.text;
  }
  i18n.setOverrides(next);
  return rows.length;
}

function namesIn(text, pattern) {
  const found = new Set();
  pattern.lastIndex = 0;
  let m;
  while ((m = pattern.exec(String(text || "")))) found.add(m[1]);
  return found;
}

const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

/** Why a correction cannot be saved, in plain words, or "" when it can. */
function problemWith(locale, key, text) {
  if (!i18n.LOCALES.includes(locale)) return "Choose English, Hindi or Gujarati.";
  const english = i18n.shippedText("en", key);
  if (!english) return `There is no phrase "${key}".`;
  const value = String(text == null ? "" : text);
  if (!value.trim()) return "The phrase is empty. To go back to the shipped text, use \"Back to the shipped text\".";
  if (value.length > MAX_TEXT) return `The phrase is longer than ${MAX_TEXT} letters.`;
  const wanted = namesIn(english, PLACEHOLDER);
  const given = namesIn(value, PLACEHOLDER);
  if (!sameSet(wanted, given)) {
    const missing = [...wanted].filter((x) => !given.has(x)).map((x) => `{${x}}`);
    const extra = [...given].filter((x) => !wanted.has(x)).map((x) => `{${x}}`);
    if (missing.length) return `Keep ${missing.join(" and ")} in the phrase: the app puts a value there.`;
    return `${extra.join(" and ")} is not a value this phrase has (it has ${wanted.size ? [...wanted].map((x) => `{${x}}`).join(", ") : "none"}).`;
  }
  const links = namesIn(english, LINK);
  const givenLinks = namesIn(value, LINK);
  if (!sameSet(links, givenLinks)) {
    return `Keep the link${links.size === 1 ? "" : "s"} as [words](${[...links].join("), [words](")}): only the words in brackets change.`;
  }
  return "";
}

/**
 * Save one correction. Returns { ok, problem?, text, corrected, previous }. `by` is the admin's name. A text equal
 * to the shipped one removes the correction. { reload: false } leaves the memory copy for the caller to reload once
 * (an uploaded file's many changes).
 */
async function save(locale, key, text, by, { reload = true } = {}) {
  const problem = problemWith(locale, key, text);
  if (problem) return { ok: false, problem };
  const value = String(text).trim();
  const previous = i18n.currentText(locale, key);
  const shipped = i18n.shippedText(locale, key);
  if (value === shipped) {
    await UiTranslation.destroy({ where: { locale, key } });
  } else {
    const [row, created] = await UiTranslation.findOrCreate({ where: { locale, key }, defaults: { text: value, updated_by: by || "" } });
    if (!created) await row.update({ text: value, updated_by: by || "" });
  }
  if (!reload) return { ok: true, text: value, corrected: value !== shipped, previous };
  await loadIntoMemory();
  return { ok: true, text: i18n.currentText(locale, key), corrected: value !== shipped, previous };
}

/** Back to the shipped text. Returns { text, previous }. */
async function reset(locale, key) {
  const previous = i18n.currentText(locale, key);
  await UiTranslation.destroy({ where: { locale, key } });
  await loadIntoMemory();
  return { text: i18n.currentText(locale, key), previous };
}

module.exports = { loadIntoMemory, problemWith, save, reset, MAX_TEXT };
