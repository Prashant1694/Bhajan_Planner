#!/usr/bin/env node
// Bumps the ?v= of the named public files everywhere they are linked (the views and the service worker's precache
// list), and the service worker's CACHE_VERSION, so a changed file reaches every browser. There is no build step
// (audit P4.10: the safest choice, decided 2026-11-30); this does the bumping that was done by hand.
//   npm run bump-asset -- public/js/notifications.js public/css/sandhya/base.css
//   npm run bump-asset -- --check public/js/notifications.js     (says what would change, changes nothing)
// A stylesheet linked only as a page stylesheet (`pageCSS`) shares one version with every page stylesheet (the
// layouts and the router's ASSET_VERSION): the script says so instead of guessing.
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

function listFiles(dir, ext, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(p, ext, out);
    else if (p.endsWith(ext)) out.push(p);
  }
  return out;
}

function nextVersion(version) {
  const parts = version.split(".");
  parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
  return parts.join(".");
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function bump(argv, log = console.log, root = ROOT) {
  const check = argv.includes("--check");
  const assets = argv.filter((a) => !a.startsWith("--"));
  if (assets.length === 0) {
    log("Name the changed files, for example: npm run bump-asset -- public/js/notifications.js");
    return 2;
  }
  const swPath = path.join(root, "public", "sw.js");
  // The views, the static launch screen (redesign R7.4: it links the same sheets and scripts) and the precache list.
  const launch = path.join(root, "public", "launch.html");
  const files = [...listFiles(path.join(root, "views"), ".ejs"), ...(fs.existsSync(launch) ? [launch] : []), swPath];
  const contents = new Map(files.map((f) => [f, fs.readFileSync(f, "utf8")]));
  let bumped = 0;
  let failed = false;

  for (const asset of assets) {
    const url = `/${asset.replace(/\\/g, "/").replace(/^\.?\/?(public\/)?/, "")}`;
    const re = new RegExp(`${escapeRe(url)}\\?v=([0-9][0-9.]*)`, "g");
    const versions = new Set();
    for (const text of contents.values()) for (const m of text.matchAll(re)) versions.add(m[1]);
    if (versions.size === 0) {
      log(`${url}: not linked with ?v= in a view or the service worker (a page stylesheet shares the layouts' version: bump that by hand)`);
      failed = true;
      continue;
    }
    if (versions.size > 1) {
      log(`${url}: linked with different versions (${[...versions].join(", ")}): make them one first`);
      failed = true;
      continue;
    }
    const from = [...versions][0];
    const to = nextVersion(from);
    for (const [file, text] of contents) {
      const next = text.replace(re, `${url}?v=${to}`);
      if (next !== text) {
        contents.set(file, next);
        log(`${path.relative(root, file).replace(/\\/g, "/")}: ${url} ${from} -> ${to}`);
      }
    }
    bumped += 1;
  }

  if (bumped > 0) {
    const sw = contents.get(swPath);
    const m = sw.match(/const CACHE_VERSION = "v(\d+)\.(\d+)";/);
    if (!m) {
      log("public/sw.js: CACHE_VERSION not found");
      return 1;
    }
    const cache = `v${m[1]}.${Number(m[2]) + 1}`;
    contents.set(swPath, sw.replace(m[0], `const CACHE_VERSION = "${cache}";`));
    log(`public/sw.js: CACHE_VERSION v${m[1]}.${m[2]} -> ${cache}`);
  }
  if (!check) {
    for (const [file, text] of contents) {
      if (text !== fs.readFileSync(file, "utf8")) fs.writeFileSync(file, text);
    }
  } else {
    log("(--check: nothing was written)");
  }
  return failed ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = bump(process.argv.slice(2));
}

module.exports = { bump, nextVersion };
