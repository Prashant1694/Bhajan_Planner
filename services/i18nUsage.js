/**
 * Where each phrase is used (the Languages page, multilingual module L6): the files of the app that name a key
 * literally ("hub.pin.title"), read once when first asked. A key built while the app runs ("rem.tries." + type)
 * is not found here; the page then shows its group only.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const DIRS = [
  ["views", ".ejs"],
  ["public/js", ".js"],
  ["controllers", ".js"],
  ["services", ".js"],
  ["routes", ".js"],
  ["middleware", ".js"]
];
const QUOTED_KEY = /["'`]([a-z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+)["'`]/g;

let cache = null;

function walk(dir, ext, out) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "vendor") walk(full, ext, out);
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

/** { key: ["views/singer-hub.ejs", ...] } for the keys given (an array of every key the app has). */
function usage(keys) {
  if (cache) return cache;
  const known = new Set(keys);
  const found = {};
  const files = [];
  for (const [dir, ext] of DIRS) walk(path.join(ROOT, dir), ext, files);
  files.push(path.join(ROOT, "app.js"));
  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    QUOTED_KEY.lastIndex = 0;
    let m;
    while ((m = QUOTED_KEY.exec(text))) {
      const base = m[1];
      for (const key of [base, `${base}.one`, `${base}.other`]) {
        if (!known.has(key)) continue;
        const list = (found[key] = found[key] || []);
        if (!list.includes(rel)) list.push(rel);
      }
    }
  }
  cache = found;
  return found;
}

// The page groups of the list, by the key's first part (its second for js.* and srv.*, the page scripts' and the
// server's own words).
const GROUPS = {
  shell: "The app's frame",
  common: "Shared words",
  prompt: "Prompts",
  pwa: "Prompts",
  signin: "Sign-in",
  home: "Home",
  mark: "Mark a bhajan",
  plan: "Live Plan",
  bank: "Songbook",
  bhajan: "A bhajan's page",
  tanpura: "Tanpura and players",
  audio: "Tanpura and players",
  player: "Tanpura and players",
  live: "Tanpura and players",
  hub: "My Hub",
  archive: "Archives",
  news: "Bulletins",
  activity: "My activity",
  reports: "Reports",
  report: "Reports",
  rem: "Reminders",
  notif: "Notifications",
  bell: "Notifications",
  about: "About",
  moved: "The old address",
  error: "Errors and answers",
  notFound: "Errors and answers",
  deities: "Deity names",
  raags: "Raag names",
  names: "Other names"
};

function groupOf(key) {
  const parts = key.split(".");
  if (parts[0] === "term") return parts[1] === "deity" ? GROUPS.deities : parts[1] === "raag" ? GROUPS.raags : GROUPS.names;
  const part = parts[0] === "js" || parts[0] === "srv" ? parts[1] : parts[0];
  if (GROUPS[part]) return GROUPS[part];
  return parts[0] === "srv" ? GROUPS.error : "Other";
}

module.exports = { usage, groupOf, GROUPS };
