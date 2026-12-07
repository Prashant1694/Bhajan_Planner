// Who a page is for, as the service worker's offline store sees it (release plan S5): "admin:<code>", "singer:<code>"
// or "guest". A code is the person's id signed with the session secret, cut short: it tells two people apart on one
// phone, and nobody can read the id back from it. An admin's code covers the singer they are also signed in as, so
// either changing empties the store. (Until 2026-12-07 an admin was plain "admin" and their pages were never kept;
// the service worker still keeps nothing for that word, which only an older server sends.)
"use strict";

const crypto = require("crypto");

function codeOf(what) {
  const secret = process.env.SESSION_SECRET || "bhajan-planner-offline";
  return crypto.createHmac("sha256", secret).update(what).digest("hex").slice(0, 20);
}

function singerCode(id) {
  return codeOf(`offline:${id}`);
}

function adminCode(adminId, singerId) {
  return codeOf(`offline-admin:${adminId == null ? "" : adminId}|${singerId == null ? "" : singerId}`);
}

/** admin: the signed-in admin ({ id }), or true when only the fact is known; singer: the signed-in singer ({ id }). */
function offlineWho({ admin = null, singer = null } = {}) {
  const singerId = singer && singer.id != null ? singer.id : null;
  if (admin) return `admin:${adminCode(admin === true ? null : admin.id, singerId)}`;
  if (singerId != null) return `singer:${singerCode(singerId)}`;
  return "guest";
}

module.exports = { offlineWho, singerCode, adminCode };
