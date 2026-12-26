// The multilingual module: no English left in the singer side's words. The views and scripts each phase has put
// into the language files are listed here (the list grows phase by phase until it covers every singer page); in
// them, the words a person sees (text between tags, aria-label, title, placeholder, alt; in a script, what it puts on
// the page) come from the language files, not from English written in the file.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

// Phase by phase (docs: the plan's phases L1-L4).
const VIEWS = [
  // L1: the frame, the prompts, sign-in, errors
  "views/app-shell.ejs",
  "views/partials/shell-prompts.ejs",
  "views/partials/notification-bell.ejs",
  "views/partials/veil.ejs",
  "views/partials/language-switch.ejs",
  "views/singer-login.ejs",
  "views/error.ejs",
  "views/not-found.ejs",
  // L2: Home, Mark a bhajan, the Live Plan
  "views/dashboard.ejs",
  "views/submit-form.ejs",
  "views/partials/deity-cards-grid.ejs",
  "views/session-select.ejs",
  "views/plan-view.ejs",
  "views/partials/plan-table-rows.ejs",
  // L3: the Songbook, a bhajan's page, the tanpura
  "views/master-bank.ejs",
  "views/partials/bank-row.ejs",
  "views/partials/bank-card.ejs",
  "views/bhajan-details.ejs",
  "views/partials/bhajan-mala.ejs",
  "views/partials/sd-tanpura.ejs",
  // L4: My Hub, Archives, Bulletins (reading), reports, activity, notification settings, About, password help
  "views/singer-hub.ejs",
  "views/database.ejs",
  "views/partials/archive-session.ejs",
  "views/partials/archive-row.ejs",
  "views/bulletins.ejs",
  "views/bulletin-detail.ejs",
  "views/my-activity.ejs",
  "views/user-reports.ejs",
  "views/notification-settings.ejs",
  "views/about.ejs",
  "views/privacy.ejs",
  // The old address's page
  "views/moved.ejs"
];
const SCRIPTS = [
  // L1
  "public/js/app-shell-router.js",
  "public/js/ui/ui.js",
  "public/js/ui/sheet-reader.js",
  "public/js/ui/now-playing.js",
  "public/js/ui/veil.js",
  "public/js/ui/language.js",
  "public/js/singer-login.js",
  "public/js/pwa.js",
  // L2
  "public/js/home.js",
  "public/js/mark.js",
  "public/js/plan-view.js",
  // L3
  "public/js/songbook.js",
  "public/js/bhajan-page.js",
  "public/js/ui/tanpura-player.js",
  // L4
  "public/js/hub.js",
  "public/js/archives.js",
  "public/js/my-reports.js",
  "public/js/reminders.js",
  "public/js/notifications.js",
  "public/js/session-audio-player.js",
  "public/js/live-stream-player.js"
];
// Static pages: every visible word is there in all three languages (data-l), or is a name.
const STATIC = ["public/offline.html", "public/launch.html"];

// Words that stay as they are in every language: the app's and the organisation's names, signs, the setup code's
// shape (XXXX-XXXX), a file kind (PDF).
const KEPT = [/^Bhajan Planner$/, /^PDF$/, /^SSSSO Gandhinagar$/, /^SSSSO$/, /^Bhajan DEV$/, /^DEV$/, /^X{4}-X{4}$/, /^REP-(X{4}|0{4})$/, /^YouTube$/];

const kept = (text) => KEPT.some((re) => re.test(text));
const english = (text) => /[A-Za-z]{2,}/.test(text) && !kept(text);

// The words of a view a person sees, with the EJS taken out (an output tag leaves a mark, so "Hello <%= name %>"
// still shows "Hello").
function viewWords(source) {
  let s = source
    .replace(/<%#[\s\S]*?%>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<%[=-][\s\S]*?%>/g, "\u0001")
    .replace(/<%[\s\S]*?%>/g, "")
    // An element marked English on purpose (a name the reader should hear as English).
    .replace(/<([a-z0-9]+)\b[^>]*\slang="en"[^>]*>[^<]*<\/\1>/gi, "")
    // <head>'s own tags (the description and the like are for search engines and the installed app).
    .replace(/<head>[\s\S]*?<\/head>/i, "");
  const words = [];
  for (const m of s.matchAll(/>([^<>]+)</g)) words.push(m[1]);
  for (const m of s.matchAll(/\s(?:aria-label|title|placeholder|alt)="([^"]*)"/g)) words.push(m[1]);
  return words.map((w) => w.replace(/\u0001/g, " ").replace(/&[a-z]+;|&#\d+;/g, " ").replace(/\s+/g, " ").trim()).filter(english);
}

// What a script puts on the page: string literals on the lines that write text or labels.
const WRITES = /(textContent|innerText|innerHTML|insertAdjacentHTML|\.title\s*=|aria-label|placeholder|\btoast\(|\balert\(|\bconfirm\(|\bannounce\(|label:|message:|title:)/;
function scriptWords(source) {
  const words = [];
  // Block comments out, their lines kept (so the numbers stay right).
  const code = source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""));
  // An admin tool inside a singer's script (the Songbook's editor) stays English, between two marked lines.
  let admin = false;
  code.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (/^\/\/ i18n: English from here\b/.test(t)) admin = true;
    if (/^\/\/ i18n: English ends here\b/.test(t)) admin = false;
    if (admin || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || !WRITES.test(line)) return;
    for (const m of line.matchAll(/(["'`])((?:\\.|(?!\1).)*?)\1/g)) {
      const s = m[2].replace(/\$\{[^}]*\}/g, " ").replace(/<[^>]+>/g, " ").trim();
      // A key, a selector, a class, an attribute name, an address: not words.
      if (/^[a-z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+\.?$/.test(s)) continue;
      if (!/[A-Za-z]{2,}[^A-Za-z]+[A-Za-z]{2,}/.test(s) && !/^[A-Z][a-z]+$/.test(s)) continue;
      if (/^[a-z0-9_.:#\[\]=*>+~ ,()"'$/-]+$/.test(s) && !/ [a-z]{3,} [a-z]{3,}/.test(s)) continue;
      if (english(s)) words.push(`${i + 1}: ${s}`);
    }
  });
  return words;
}

test("i18n: the views done so far have no English words of their own", () => {
  const left = [];
  for (const file of VIEWS) for (const w of viewWords(fs.readFileSync(path.join(ROOT, file), "utf8"))) left.push(`${file}: ${w}`);
  assert.deepEqual(left, []);
});

test("i18n: the scripts done so far put no English of their own on the page", () => {
  const left = [];
  for (const file of SCRIPTS) for (const w of scriptWords(fs.readFileSync(path.join(ROOT, file), "utf8"))) left.push(`${file}:${w}`);
  assert.deepEqual(left, []);
});

test("i18n: the static pages say each thing in all three languages", () => {
  for (const file of STATIC) {
    const html = fs.readFileSync(path.join(ROOT, file), "utf8");
    const body = html.replace(/[\s\S]*<body[^>]*>/i, "").replace(/<!--[\s\S]*?-->/g, "").replace(/<script[\s\S]*?<\/script>/gi, "");
    const bare = body.replace(/<span data-l="(en|hi|gu)"[^>]*>[^<]*<\/span>/g, "").replace(/<([a-z0-9]+)\b[^>]*\slang="en"[^>]*>[^<]*<\/\1>/gi, "");
    const words = [...bare.matchAll(/>([^<>]+)</g)].map((m) => m[1].replace(/&[a-z]+;/g, " ").trim()).filter(english);
    assert.deepEqual(words, [], `${file}: words outside the three-language spans`);
    const counts = ["en", "hi", "gu"].map((l) => (body.match(new RegExp(`data-l="${l}"`, "g")) || []).length);
    assert.ok(counts[0] > 0 && counts.every((c) => c === counts[0]), `${file}: as many Hindi and Gujarati spans as English (${counts})`);
  }
});
