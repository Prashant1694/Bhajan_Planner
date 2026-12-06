// Who a page is for, as the service worker's offline store sees it (release plan S5): "admin", "singer:<code>" or
// "guest". The code is the singer's id signed with the session secret, cut short: it tells two singers apart on one
// phone, and nobody can read the id back from it.
"use strict";

const crypto = require("crypto");

function singerCode(id) {
  const secret = process.env.SESSION_SECRET || "bhajan-planner-offline";
  return crypto.createHmac("sha256", secret).update(`offline:${id}`).digest("hex").slice(0, 20);
}

function offlineWho({ admin = false, singer = null } = {}) {
  if (admin) return "admin";
  if (singer && singer.id != null) return `singer:${singerCode(singer.id)}`;
  return "guest";
}

module.exports = { offlineWho, singerCode };
