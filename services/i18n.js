/**
 * The app's languages on the server (multilingual module): English, Hindi, Gujarati.
 *
 * The phrases ship in locales/<lang>.json (and the deity and raag names in locales/terms/<lang>.json); English is
 * the source, the other files follow it key for key (tests/i18n.test.js). Corrections an admin makes on the
 * Languages page (L6) are kept in the database and laid over the shipped text with setOverrides(); nothing here
 * reads the database itself.
 *
 * - translator(lang): t(key, params), date(value, style), deity(), raag() (the same code as the browser:
 *   public/js/ui/i18n.js)
 * - pickLocale(): the language a request is answered in (the order is in the plan, docs/i18n-plan.md)
 * - clientScript(lang): the phrases the page scripts need (keys under CLIENT_PREFIXES) as one small script for
 *   /i18n/<lang>.js, with a hash that changes whenever its text does
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const core = require("../public/js/ui/i18n");

const LOCALES_DIR = path.join(__dirname, "..", "locales");
const { LOCALES, DEFAULT_LOCALE, NAMES, normalizeLocale } = core;
// The keys the page scripts read: their own (js.*), the ones views and scripts share (common.*) and the names (term.*).
const CLIENT_PREFIXES = ["js.", "common.", "term."];
const COOKIE_NAME = "bp_lang";
const COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
const TIMEZONE = process.env.APP_TIMEZONE || "Asia/Kolkata";

let shipped = null;
let overrides = emptyTables();
let effective = null;
let translators = {};
let clientScripts = {};

function emptyTables() {
  const tables = {};
  for (const l of LOCALES) tables[l] = {};
  return tables;
}

function readJson(file) {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** The phrases as shipped, per language: locales/<lang>.json + locales/terms/<lang>.json. */
function loadShipped() {
  const tables = {};
  for (const l of LOCALES) {
    tables[l] = {
      ...readJson(path.join(LOCALES_DIR, `${l}.json`)),
      ...readJson(path.join(LOCALES_DIR, "terms", `${l}.json`))
    };
  }
  return tables;
}

function build() {
  if (!shipped) shipped = loadShipped();
  const en = { ...shipped.en };
  for (const [key, text] of Object.entries(overrides.en)) if (key in en && text) en[key] = text;
  const tables = { en };
  for (const l of LOCALES) {
    if (l === DEFAULT_LOCALE) continue;
    const table = {};
    for (const key of Object.keys(en)) {
      const own = overrides[l][key] || shipped[l][key];
      table[key] = own ? own : en[key];
    }
    tables[l] = table;
  }
  effective = tables;
  translators = {};
  clientScripts = {};
}

function tables() {
  if (!effective) build();
  return effective;
}

/** Lay the admin's corrections over the shipped text: { hi: { key: text }, ... }. Replaces the previous set. */
function setOverrides(next) {
  overrides = emptyTables();
  for (const l of LOCALES) {
    const given = (next && next[l]) || {};
    for (const [key, text] of Object.entries(given)) {
      if (typeof text === "string" && text.trim()) overrides[l][key] = text;
    }
  }
  build();
}

/** A phrase as shipped in locales/ ("" when that language has none of its own: it then shows the English). */
function shippedText(lang, key) {
  if (!shipped) build();
  return (shipped[lang] && shipped[lang][key]) || "";
}

/** A phrase as the app shows it now, the admin's corrections included. */
function currentText(lang, key) {
  return tables()[normalizeLocale(lang) || DEFAULT_LOCALE][key] || "";
}

/** Read the language files again (tests; a deploy restarts the app anyway). */
function reload() {
  shipped = null;
  build();
}

function translator(lang) {
  const locale = normalizeLocale(lang) || DEFAULT_LOCALE;
  // tables() may rebuild (and so empty the caches) first: read it before touching them.
  const table = tables()[locale];
  if (!translators[locale]) translators[locale] = core.createTranslator(locale, table, { timeZone: TIMEZONE });
  return translators[locale];
}

function t(lang, key, params) {
  return translator(lang).t(key, params);
}

/**
 * The phrase function a request is answered in: req.t (middleware/language.js; English on the admin pages). A
 * request answered before that middleware ran (a rate limit, an expired form token) works its language out from
 * what it carries; English if even that fails.
 */
function tFor(req) {
  if (req && typeof req.t === "function") return req.t;
  try {
    const { applyLanguageLocals, quickLocale } = require("../middleware/language");
    return applyLanguageLocals(req, { locals: null }, quickLocale(req)).t;
  } catch {
    return (key, params) => t(DEFAULT_LOCALE, key, params);
  }
}

/** A phrase in the language a request is answered in: say(req, "srv.hub.pinChanged"). */
function say(req, key, params) {
  return tFor(req)(key, params);
}

/** Every key, as English has them (the source). */
function keys() {
  return Object.keys(tables().en);
}

function isClientKey(key) {
  return CLIENT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** The script /i18n/<lang>.js serves, and its version. */
function clientScript(lang) {
  const locale = normalizeLocale(lang) || DEFAULT_LOCALE;
  const table = tables()[locale];
  if (!clientScripts[locale]) {
    const messages = {};
    for (const key of Object.keys(table).sort()) if (isClientKey(key)) messages[key] = table[key];
    const body = `window.BP_I18N=${JSON.stringify({ lang: locale, timeZone: TIMEZONE, messages })};\n`;
    const hash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 12);
    clientScripts[locale] = { body, hash, url: `/i18n/${locale}.js?v=${hash}` };
  }
  return clientScripts[locale];
}

/** The first language a phone asks for, if it is one of ours ("hi-IN,hi;q=0.9,en;q=0.8" -> "hi"). */
function fromAcceptLanguage(header) {
  const first = String(header || "")
    .split(",")[0]
    .split(";")[0];
  return normalizeLocale(first);
}

/**
 * The language to answer in: a choice made just now (?lang=), the device's choice (cookie), the signed-in singer's
 * choice, the phone's language, English.
 */
function pickLocale({ query, cookie, singer, acceptLanguage } = {}) {
  return (
    normalizeLocale(query) ||
    normalizeLocale(cookie) ||
    normalizeLocale(singer) ||
    fromAcceptLanguage(acceptLanguage) ||
    DEFAULT_LOCALE
  );
}

function cookieOptions(req) {
  return {
    maxAge: COOKIE_MAX_AGE_MS,
    httpOnly: false, // the static launch and offline pages read it to show their words in the same language
    sameSite: "lax",
    secure: Boolean(req && req.secure),
    path: "/"
  };
}

/** The language switch's list: [{ code, name }]. */
function languages() {
  return LOCALES.map((code) => ({ code, name: NAMES[code] }));
}

module.exports = {
  LOCALES,
  DEFAULT_LOCALE,
  NAMES,
  CLIENT_PREFIXES,
  COOKIE_NAME,
  normalizeLocale,
  translator,
  t,
  tFor,
  say,
  keys,
  isClientKey,
  clientScript,
  fromAcceptLanguage,
  pickLocale,
  cookieOptions,
  languages,
  setOverrides,
  shippedText,
  currentText,
  reload,
  loadShipped
};
