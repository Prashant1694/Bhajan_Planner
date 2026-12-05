/**
 * The language a request is answered in (multilingual module L0), for the views and the handlers:
 * res.locals.t / req.t (a phrase), res.locals.i18n (dates, deity and raag names), res.locals.locale, the page's
 * <html lang> (res.locals.htmlLang) and the phrases script the page loads (res.locals.i18nScript). The order it is
 * picked in: services/i18n.js pickLocale().
 *
 * The admin pages stay English for now (the user's choice: the singer side first), so on them every phrase is the
 * English one, whatever the person reads elsewhere; their own language is still in req.userLocale and
 * res.locals.userLocale (a form that writes what singers read can start in it).
 */
"use strict";

const i18n = require("../services/i18n");
const { isAdminPath } = require("../services/viewLocals");

/** Sets the language values for a request, synchronously (also for pages rendered before the middleware ran). */
function applyLanguageLocals(req, res, locale) {
  const own = i18n.translator(locale);
  const tr = isAdminPath(req.path) ? i18n.translator(i18n.DEFAULT_LOCALE) : own;
  req.userLocale = own.lang;
  req.locale = tr.lang;
  req.t = tr.t;
  if (!res.locals) return tr;
  res.locals.userLocale = own.lang;
  res.locals.locale = tr.lang;
  res.locals.t = tr.t;
  res.locals.tRich = tr.rich;
  // A phrase in a given language (the language prompt speaks all three at once).
  res.locals.tIn = (lang, key, params) => i18n.t(lang, key, params);
  // Where the switch's plain form comes back to.
  res.locals.languageNext = req.method === "GET" ? req.originalUrl : "/";
  res.locals.i18n = tr;
  res.locals.languages = i18n.languages();
  res.locals.i18nScript = i18n.clientScript(tr.lang).url;
  res.locals.htmlLang = tr.lang;
  if (!res.headersSent) res.setHeader("Content-Language", tr.lang);
  return tr;
}

function cookieLocale(req) {
  return i18n.normalizeLocale(req.cookies && req.cookies[i18n.COOKIE_NAME]);
}

/** The language from what the request carries, without the singer's saved choice (no database). */
function quickLocale(req) {
  return i18n.pickLocale({
    query: req.method === "GET" && req.query ? req.query.lang : null,
    cookie: cookieLocale(req),
    acceptLanguage: req.headers && req.headers["accept-language"]
  });
}

async function singerLocale(req) {
  const singer = req.session && req.session.singer;
  if (!singer || !singer.id) return null;
  try {
    const { getSingersCatalog } = require("../services/catalogCache");
    const row = (await getSingersCatalog()).byId.get(Number(singer.id));
    return row ? i18n.normalizeLocale(row.preferred_language) : null;
  } catch {
    return null;
  }
}

async function attachLanguage(req, res, next) {
  try {
    const queryLang = req.method === "GET" && req.query ? i18n.normalizeLocale(req.query.lang) : null;
    const cookieLang = cookieLocale(req);
    // The singer's saved choice counts only on a device that has not chosen (a new phone, cleared cookies).
    const singerLang = queryLang || cookieLang ? null : await singerLocale(req);
    const locale = i18n.pickLocale({
      query: queryLang,
      cookie: cookieLang,
      singer: singerLang,
      acceptLanguage: req.headers["accept-language"]
    });
    if (queryLang && queryLang !== cookieLang) res.cookie(i18n.COOKIE_NAME, queryLang, i18n.cookieOptions(req));
    applyLanguageLocals(req, res, locale);
  } catch {
    applyLanguageLocals(req, res, i18n.DEFAULT_LOCALE);
  }
  next();
}

module.exports = { attachLanguage, applyLanguageLocals, quickLocale };
