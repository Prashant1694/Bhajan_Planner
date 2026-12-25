/**
 * An address the app had before (config/site.js OLD_HOSTS) shows one page only: "We have moved", with a button to
 * the same page at the new address and what to do once on each phone. It is answered before the session, so nothing
 * is signed in, counted or stored there.
 *
 * What still reaches an old address, besides people with an old link:
 * - The installed old app. Its service worker takes /sw.js as its update and gets public/moved-sw.js, which drops the
 *   old pages it kept and opens reminders at the new address.
 * - The old app still open on a phone. A tap in it asks for a page's inside (X-App-Shell) and would put the answer in
 *   its own frame. Every version of it leaves the frame for /logout, so that is the page it is told it got.
 */
"use strict";

const path = require("node:path");
const i18n = require("../services/i18n");
const { SITE_HOST, SITE_ORIGIN, OLD_HOSTS } = require("../config/site");
const { quickLocale } = require("./language");

const WORKER = path.join(__dirname, "..", "public", "moved-sw.js");
// The page's own files (and the installed app's icons and manifest).
const FILES = /^\/(?:(?:css|js|fonts|images)\/|manifest(?:\.dev)?\.json$|favicon\.ico$)/;
// Pages that are only part of being installed, offline or signed in: the new address opens on Home for them.
const NOT_A_PLACE = /^\/(?:launch\.html|offline\.html|logout|singer\/logout)$/i;
const LEAVES_THE_FRAME = "/logout";

function isOldHost(req) {
  const host = String((req.headers && req.headers.host) || "").split(":")[0].toLowerCase();
  return OLD_HOSTS.has(host);
}

/** The same page at the new address; Home for anything that is not a page of this app. */
function newAddress(wanted, lang) {
  const home = new URL("/", SITE_ORIGIN);
  let url = home;
  try {
    const given = new URL(String(wanted || "/"), SITE_ORIGIN);
    if (given.origin === SITE_ORIGIN && String(wanted).length <= 1000) url = given;
  } catch {
    // not an address: Home
  }
  if (NOT_A_PLACE.test(url.pathname)) {
    const to = url.searchParams.get("to");
    return to ? newAddress(to, lang) : newAddress("/", lang);
  }
  url.searchParams.delete("lang");
  // The language chosen here goes along: the new address does not know this phone yet.
  if (lang) url.searchParams.set("lang", lang);
  return url.href;
}

function movedAddress(req, res, next) {
  if (!isOldHost(req)) return next();
  const reads = req.method === "GET" || req.method === "HEAD";

  if (reads && req.path === "/sw.js") {
    res.set("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.type("application/javascript").sendFile(WORKER);
  }
  if (reads && FILES.test(req.path)) return next();

  const locale = quickLocale(req);
  const tr = i18n.translator(locale);
  const chosen =
    i18n.normalizeLocale(req.query && req.query.lang) || i18n.normalizeLocale(req.cookies && req.cookies[i18n.COOKIE_NAME]);
  const url = newAddress(reads ? req.originalUrl : "/", chosen);

  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex");
  res.set("Content-Language", locale);

  // A page or a form a person sent gets the page; a script's request gets a plain "gone".
  const inFrame = Boolean(req.get("X-App-Shell"));
  const wantsPage = inFrame || (reads ? req.accepts("html") : req.accepts(["json", "html"]) === "html");
  if (req.path.startsWith("/api/") || !wantsPage) {
    return res.status(410).json({ error: "moved", message: tr.t("moved.lead"), url });
  }
  if (inFrame) res.set("X-Shell-Url", `${LEAVES_THE_FRAME}?to=${encodeURIComponent(reads ? req.originalUrl : "/")}`);

  return res.render("moved", {
    layout: false,
    t: tr.t,
    htmlLang: locale,
    newUrl: url,
    newHost: SITE_HOST,
    languages: i18n.languages().map((l) => ({ ...l, current: l.code === locale, href: sameWith(req, l.code) }))
  });
}

/** This page in another language: the same address with ?lang=. */
function sameWith(req, code) {
  const here = new URL(req.originalUrl, SITE_ORIGIN);
  here.searchParams.set("lang", code);
  return here.pathname.replace(/^\/{2,}/, "/") + here.search;
}

module.exports = { movedAddress, newAddress, isOldHost };
