/**
 * A bulletin in three languages (multilingual module L7). The English title and words stay in `title` / `content`
 * (required, as before: the admin pages, old notifications and the backups read them); the Hindi and Gujarati ones
 * are in `translations`, a JSON text: { "hi": { "title": "...", "content": "..." }, "gu": { ... } }. A reader gets
 * their language field by field, and the English where nothing was written: a bulletin with only a Hindi title
 * shows that title over the English words.
 */
"use strict";

const LANGS = ["hi", "gu"];
const MAX_TITLE = 200;
const MAX_CONTENT = 5000;

const clean = (value, max) => String(value == null ? "" : value).trim().slice(0, max);

/** The written translations: { hi: { title, content }, gu: { ... } }, empty fields left out. */
function translationsOf(bulletin) {
  let raw = bulletin && (typeof bulletin.get === "function" ? bulletin.get("translations") : bulletin.translations);
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = null;
    }
  }
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const lang of LANGS) {
    const one = raw[lang];
    if (!one || typeof one !== "object") continue;
    const title = clean(one.title, MAX_TITLE);
    const content = clean(one.content, MAX_CONTENT);
    if (title || content) out[lang] = { ...(title ? { title } : {}), ...(content ? { content } : {}) };
  }
  return out;
}

/** The languages a bulletin is written in: always "en", then "hi" / "gu" when either field is. */
function languagesOf(bulletin) {
  return ["en", ...Object.keys(translationsOf(bulletin))];
}

/**
 * The bulletin as a reader of `lang` sees it: { title, content, titleLang, contentLang } (the language each field
 * is in, for the page's lang attribute and the "in English only" note).
 */
function inLanguage(bulletin, lang) {
  const own = translationsOf(bulletin)[lang] || {};
  return {
    title: own.title || (bulletin && bulletin.title) || "",
    content: own.content || (bulletin && bulletin.content) || "",
    titleLang: own.title ? lang : "en",
    contentLang: own.content ? lang : "en"
  };
}

/**
 * The translations from the bulletin form (title_hi, content_hi, title_gu, content_gu), as the column's text, or
 * null when none is written. `undefined` when the form sent none of the fields (an older page): keep what is stored.
 */
function fromForm(body) {
  const b = body || {};
  const fields = LANGS.flatMap((l) => [`title_${l}`, `content_${l}`]);
  if (!fields.some((f) => Object.prototype.hasOwnProperty.call(b, f))) return undefined;
  const out = {};
  for (const lang of LANGS) {
    const title = clean(b[`title_${lang}`], MAX_TITLE);
    const content = clean(b[`content_${lang}`], MAX_CONTENT).replace(/\r\n/g, "\n");
    if (title || content) out[lang] = { title, content };
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

module.exports = { LANGS, translationsOf, languagesOf, inLanguage, fromForm, MAX_TITLE, MAX_CONTENT };
