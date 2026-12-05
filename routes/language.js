/**
 * Languages (multilingual module L0).
 *
 * GET  /i18n/<lang>.js      the phrases the page scripts use (services/i18n.js clientScript); with the current
 *                           ?v= it is cached for good, a correction gives it a new version
 * POST /api/language        { lang } -> { ok, lang, name }: the switch. Remembered on this device (cookie) and, for
 *                           a signed-in singer, on their account (their other phones and their notifications)
 * POST /language            the same from a plain form (lang, next), then back to the page
 */
"use strict";

const express = require("express");
const i18n = require("../services/i18n");
const { safeRedirect } = require("../services/securityHelpers");

const router = express.Router();

function serveClientScript(req, res, next) {
  const match = /^(en|hi|gu)\.js$/.exec(String(req.params.file || ""));
  if (!match) return next();
  const { body, hash } = i18n.clientScript(match[1]);
  res.type("application/javascript; charset=utf-8");
  res.set("Cache-Control", req.query.v === hash ? "public, max-age=31536000, immutable" : "no-cache");
  res.send(body);
}

async function saveSingerLanguage(req, lang) {
  const singer = req.session && req.session.singer;
  if (!singer || !singer.id) return false;
  const Singer = require("../models/Singer");
  const { invalidateSingerCache } = require("../services/catalogCache");
  await Singer.update({ preferred_language: lang }, { where: { id: Number(singer.id) } });
  invalidateSingerCache();
  return true;
}

async function switchLanguage(req, res) {
  const asJson = req.path.startsWith("/api/");
  const lang = i18n.normalizeLocale(req.body && req.body.lang);
  const back = safeRedirect(req.body && req.body.next, "/");
  if (!lang) {
    if (asJson) return res.status(400).json({ error: req.t("common.language.unknown") });
    return res.redirect(303, back);
  }
  res.cookie(i18n.COOKIE_NAME, lang, i18n.cookieOptions(req));
  let saved = false;
  try {
    saved = await saveSingerLanguage(req, lang);
  } catch (err) {
    // The device keeps the choice even if the account could not be updated.
    console.error("[language] could not save the singer's language:", err.message);
  }
  if (asJson) return res.json({ ok: true, lang, name: i18n.NAMES[lang], saved });
  return res.redirect(303, back);
}

router.post("/api/language", switchLanguage);
router.post("/language", switchLanguage);

module.exports = { router, serveClientScript };
