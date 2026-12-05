// The phrase keys the code uses (multilingual module), for tests/i18n.test.js: literal keys in t("...") calls in the
// views, the server code and the page scripts (usedKeys: each must exist), and any key written as a string, such as
// t(playing ? "js.a" : "js.b") or labelKey: "common.tab.home" (mentionedKeys: for the unused-key check). A key
// built at run time is not seen here: list its prefix in DYNAMIC_PREFIXES (tests/i18n.test.js).
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const KEY = "[a-z][a-zA-Z0-9_]*(?:\\.[a-zA-Z0-9_]+)+";
// t("key" / req.t("key" / res.locals.t("key" / BPI18n.t("key" / tRich("key" / i18n.rich("key" / i18n.plain("key"
const CALL = new RegExp(`(?:^|[^A-Za-z0-9_$])(?:t|tRich|rich|plain)\\(\\s*["'](${KEY})["']`, "g");
// i18n.t(lang, "key" / tIn(lang, "key" / say(req, "key" (services/i18n.js: in the request's language)
const SERVER_CALL = new RegExp(`(?:i18n\\.t|tIn|(?:^|[^A-Za-z0-9_$])say)\\(\\s*[^,()]+,\\s*["'](${KEY})["']`, "g");
// Any quoted key (mentionedKeys)
const LITERAL = new RegExp(`["'](${KEY})["']`, "g");
// data-i18n="key" (a page script fills the element in)
const ATTR = new RegExp(`data-i18n(?:-[a-z-]+)?=["'](${KEY})["']`, "g");

// The runtime's own comments show example keys.
const SKIP = new Set([path.join("public", "js", "ui", "i18n.js")]);

function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "vendor") continue;
      walk(full, exts, out);
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

function sourceFiles() {
  const files = [
    ...walk(path.join(ROOT, "views"), [".ejs"]),
    ...walk(path.join(ROOT, "public", "js"), [".js"]),
    ...walk(path.join(ROOT, "services"), [".js"]),
    ...walk(path.join(ROOT, "controllers"), [".js"]),
    ...walk(path.join(ROOT, "routes"), [".js"]),
    ...walk(path.join(ROOT, "middleware"), [".js"]),
    path.join(ROOT, "app.js")
  ];
  for (const f of ["launch.html", "offline.html"]) {
    const p = path.join(ROOT, "public", f);
    if (fs.existsSync(p)) files.push(p);
  }
  return files.filter((f) => !SKIP.has(path.relative(ROOT, f)));
}

/** [{ key, file, client }]: every literal key, and whether it is used by a page script (public/js). */
function usedKeys() {
  const found = [];
  for (const file of sourceFiles()) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const text = fs.readFileSync(file, "utf8");
    const client = rel.startsWith("public/");
    for (const re of [CALL, SERVER_CALL, ATTR]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) found.push({ key: m[1], file: rel, client });
    }
  }
  return found;
}

/** Every quoted string shaped like a key whose first part is one of the given namespaces ("common", "js", ...). */
function mentionedKeys(namespaces) {
  const found = new Set();
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, "utf8");
    LITERAL.lastIndex = 0;
    let m;
    while ((m = LITERAL.exec(text))) if (namespaces.has(m[1].split(".")[0])) found.add(m[1]);
  }
  return found;
}

module.exports = { usedKeys, mentionedKeys, sourceFiles, ROOT };
