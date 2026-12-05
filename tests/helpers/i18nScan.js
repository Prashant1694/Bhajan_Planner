// The phrase keys the code uses (multilingual module), for tests/i18n.test.js: literal keys in t("...") calls in the
// views, the server code and the page scripts. A key built at run time is not seen here: list its prefix in
// DYNAMIC_PREFIXES (tests/i18n.test.js) so the unused-key check knows it is used.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const KEY = "[a-z][a-zA-Z0-9_]*(?:\\.[a-zA-Z0-9_]+)+";
// t("key" / req.t("key" / res.locals.t("key" / BPI18n.t("key" / i18n.t(lang, "key"
const CALL = new RegExp(`(?:^|[^A-Za-z0-9_$])t\\(\\s*["'](${KEY})["']`, "g");
const SERVER_CALL = new RegExp(`i18n\\.t\\(\\s*[^,()]+,\\s*["'](${KEY})["']`, "g");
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

module.exports = { usedKeys, sourceFiles, ROOT };
