// One set of names for the sessions (2026-12-08, the user's wish): the Thursday Session, a Special Session, a
// Festival Session, a Bhajan Session; no "satsang", "bhajan programme", "Thursday bhajans" or the like, in any of the
// three languages.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { SESSION_NAMES, sessionName, sessionLabel } = require("../services/sessionNames");

const ROOT = path.join(__dirname, "..");

test("a session's name: by the kind the coordinators gave it, else Thursday's, else any day's", () => {
  assert.deepEqual(SESSION_NAMES, { any: "Bhajan Session", thursday: "Thursday Session", special: "Special Session", festival: "Festival Session" });
  assert.equal(sessionName("2026-12-10"), "Thursday Session");
  assert.equal(sessionName("2026-12-13"), "Bhajan Session");
  assert.equal(sessionName("2026-12-12", { type: "special" }), "Special Session");
  assert.equal(sessionName("2026-12-10", { type: "festival" }), "Festival Session", "a festival on a Thursday is the festival");
  assert.equal(sessionLabel("2026-12-10"), "Thursday Session");
  assert.equal(sessionLabel("2026-12-13"), "Bhajan Session (Sunday)");
  assert.equal(sessionLabel("2026-12-12", { type: "special", description: "Akhanda bhajan" }), "Special Session: Akhanda bhajan");
  assert.equal(sessionLabel("2026-12-12", { type: "special", description: "" }), "Special Session (Saturday)");
  assert.equal(sessionLabel("not a date"), "Bhajan Session");
});

function filesUnder(dir, ext) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "vendor") out.push(...filesUnder(rel, ext));
    } else if (ext.test(entry.name)) out.push(rel);
  }
  return out;
}

test("no page, phrase, notification or script calls a session by another word", () => {
  const OTHER_WORDS =
    /satsang|सत्संग|સત્સંગ|\bmand[a]?li\b|मंडली|મંડળી|devotional (session|gathering)|\bgathering\b|thursday bhajans?\b|festival bhajans\b|regular session|bhajan program\b|sai bhajan session/i;
  // The import still reads older WhatsApp shares ("BHAJAN PROGRAM"); sessionNames.js names the words it replaced.
  const ALLOWED = new Set([path.join("services", "sessionImportService.js"), path.join("services", "sessionNames.js")]);
  const files = [
    ...filesUnder("locales", /\.json$/),
    ...filesUnder("views", /\.ejs$/),
    ...filesUnder(path.join("public", "js"), /\.js$/),
    ...filesUnder("controllers", /\.js$/),
    ...filesUnder("services", /\.js$/),
    ...filesUnder("routes", /\.js$/),
    "app.js",
    path.join("public", "manifest.json"),
    path.join("public", "launch.html"),
    path.join("public", "offline.html")
  ].filter((f) => !ALLOWED.has(f) && fs.existsSync(path.join(ROOT, f)));
  assert.ok(files.length > 100, `files checked: ${files.length}`);
  const found = [];
  for (const file of files) {
    fs.readFileSync(path.join(ROOT, file), "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        const m = line.match(OTHER_WORDS);
        if (m) found.push(`${file}:${i + 1}: ${m[0]}`);
      });
  }
  assert.deepEqual(found, []);
});

test("the three languages name the sessions alike", () => {
  const read = (lang) => JSON.parse(fs.readFileSync(path.join(ROOT, "locales", `${lang}.json`), "utf8"));
  const [en, hi, gu] = ["en", "hi", "gu"].map(read);
  const NAMES = {
    "home.session.thursday": ["Thursday Session", "गुरुवार सत्र", "ગુરુવાર સત્ર"],
    "plan.title.thursday": ["Thursday Session", "गुरुवार सत्र", "ગુરુવાર સત્ર"],
    "mark.session.thursday": ["Thursday Session", "गुरुवार सत्र", "ગુરુવાર સત્ર"],
    "mark.session.special": ["Special Session", "विशेष सत्र", "વિશેષ સત્ર"],
    "plan.title.special": ["Special Session", "विशेष सत्र", "વિશેષ સત્ર"],
    "home.label.special": ["Special Session", "विशेष सत्र", "વિશેષ સત્ર"],
    "mark.session.festival": ["Festival Session", "त्योहार सत्र", "તહેવાર સત્ર"],
    "home.label.festival": ["Festival Session", "त्योहार सत्र", "તહેવાર સત્ર"],
    "js.live.session": ["Live Bhajan Session", "लाइव भजन सत्र", "લાઇવ ભજન સત્ર"]
  };
  for (const [key, [e, h, g]] of Object.entries(NAMES)) {
    assert.equal(en[key], e, `en ${key}`);
    assert.equal(hi[key], h, `hi ${key}`);
    assert.equal(gu[key], g, `gu ${key}`);
  }
});
