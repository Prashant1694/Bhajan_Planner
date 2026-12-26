// Redesign R6.3: what a page loads stays within its budget. The app shell (every singer page) and the main layout
// (the admin pages and the pages opened on their own) are measured as the browser gets them: the sheets that apply
// on screen (not the print sheet) and the scripts, raw and compressed (the server gzips them). Before the redesign a
// shell page loaded about 437 KB of CSS; after R6.2, 171 KB (34 KB compressed). Lower a budget when a change makes
// the page lighter; a change that grows it past the budget fails here (raise it only on purpose, saying why).
// Speed itself (Largest Contentful Paint on a slow phone) is measured by `npm run perf` (tests/e2e/perf.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const ROOT = path.join(__dirname, "..");
const KB = 1024;

const BUDGETS = {
  // Raised on purpose in R7.7 (180 -> 190 KB, 36 -> 38 KB compressed): Mark redesigned in steps (the bhajans already
  // marked first, the picks from your songbook, the check, the marked screen) and the deity emblems' colours; the old
  // Mark rules it replaced were removed. Raised again in R7.8 for the loading veil on every page (veil.css: 4.6 KB,
  // 1.3 KB compressed, where the launch screen's own sheet went; veil.js: 10 KB, 3.4 KB compressed): the app's CSS
  // 190 -> 195 KB (38 -> 40 compressed) and JS 310 -> 325 KB (84 -> 88 compressed); the pages' CSS 195 -> 200 KB
  // (39 -> 40 compressed) and JS 45 -> 47 KB compressed. Raised in R8 (2026-12-02) for the bhajan page the user
  // approved (the shrine, one pitch control, the words as a mala, the raag's keyboard, the bar of buttons, the docked
  // player and the Sing view): pages/singer.css +13 KB (+3 KB compressed), the old page's rules it replaced removed;
  // the app's CSS 195 -> 212 KB (40 -> 44 compressed), the pages' CSS 200 -> 216 KB (40 -> 44 compressed).
  // Raised for Hindi and Gujarati (multilingual module L0, 2026-12-05): fonts.css names four more fonts, each only
  // for its script's letters (+2.2 KB, mostly their letter ranges): the pages' CSS 216 -> 218 KB. The fonts
  // themselves load only on a page that shows those letters. Raised again in L1 (2026-12-05): the language switch
  // and the language prompt (+1.8 KB of CSS): the app's CSS 212 -> 216 KB (44 -> 45 compressed), the pages' CSS
  // 44 -> 45 KB compressed; and the scripts a layout's partials load now count (partials/i18n-head.ejs: the phrases
  // code, i18n.js, 10 KB, 3.4 KB compressed, mostly its notes) with language.js (5 KB, 1.8 KB compressed) and the
  // phrases moved out of the scripts: the app's JS 325 -> 340 KB (88 -> 95 compressed), the pages' JS
  // 160 -> 178 KB (47 -> 53 compressed). Each language's phrases (/i18n/<lang>.js) are not counted: built per
  // language, they grow with the phases.
  // Raised in L4 (2026-12-05): the reminders' prompt and the two players take their words from the page's language
  // (a translator, an escape for the words put into their markup, the plural and date helpers: +1.5 KB): the app's JS
  // 340 -> 344 KB.
  // Raised in L9 (2026-12-06): a bhajan's words in Hindi and Gujarati script (the switch to the Roman letters on its
  // page, the search key that finds a title in either script, the admins' fields for the Devanagari in the Songbook's
  // editor: +1.7 KB compressed): the app's JS 95 -> 96 KB compressed.
  // Raised in release plan S2.11 (2026-12-06): the bell marks a notification read when its push is opened, and a
  // new device does not count the past 60 days as unread (notifications.js +1.5 KB): the pages' JS 178 -> 180 KB
  // (53 -> 54 compressed).
  // Raised in release plan S3 (2026-12-06): the session console's notice with Undo, the Rules page's "sung recently"
  // card and the printable setup codes (admin.css +1.2 KB): the pages' CSS 218 -> 220 KB.
  // Raised in release plan S4 (2026-12-06): the session player shows the markers of the recording it plays (fetched
  // by its date) and has its own lock-screen controls (the bhajan's title, previous / next bhajan, seeking), and the
  // live player reopens its event stream after a restart (session-audio-player.js +8 KB, live-stream-player.js
  // +0.6 KB): the app's JS 344 -> 354 KB (96 -> 99 compressed), the pages' JS 180 -> 181 KB.
  // Raised in release plan S5 (2026-12-06): offline that works (the app shell's line for a page shown from the phone,
  // Home opening the page asked for from its kept copy, the pages loaded ahead, Mark's polite refusal: +2 KB): the
  // app's JS 354 -> 358 KB (99 -> 100 compressed).
  // Raised in release plan S7c (2026-12-06): larger text on the phone (tokens.css: the type sizes for Large and
  // Larger, +0.5 KB; the bell's sheet lays out its two switches): the app's CSS 216 -> 217 KB (45 -> 46 compressed).
  // Raised in release plan S8 (2026-12-06): the session console's "Not marked yet" with its ticks, and the singers
  // page's merge link (admin.css +1.3 KB, 0.4 KB compressed; with S7c's text sizes in tokens.css): the pages' CSS
  // 45 -> 46 KB compressed.
  // Raised for two faults reported from an iPhone (2026-12-26): a file opened on a phone stays inside the app
  // (native-ui.js +2.8 KB: which links, and fetching the sheet window; the window, its styles and the PDF reader come
  // only with the first sheet), and the PIN is asked once (app-shell-router.js +2.3 KB, half of it notes): the app's JS
  // 358 -> 362 KB (100 -> 102 compressed), the pages' JS 181 -> 183 KB (54 -> 55 compressed).
  "views/app-shell.ejs": { css: 217 * KB, cssGz: 46 * KB, js: 362 * KB, jsGz: 102 * KB },
  "views/layouts/main.ejs": { css: 220 * KB, cssGz: 46 * KB, js: 183 * KB, jsGz: 55 * KB }
};

// The view's text with the partials it includes (one level: the head's phrases code is in partials/i18n-head.ejs).
function withPartials(view) {
  const file = path.join(ROOT, view);
  const text = fs.readFileSync(file, "utf8");
  const parts = [...text.matchAll(/include\(\s*['"]([^'"]+)['"]/g)].map((m) => {
    const p = path.join(path.dirname(file), m[1].endsWith(".ejs") ? m[1] : `${m[1]}.ejs`);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  });
  return [text, ...parts].join("\n");
}

function loads(view) {
  const text = withPartials(view);
  const css = [...text.matchAll(/<link rel="stylesheet" href="(\/css\/[^"?<]+)[^"]*"([^>]*)>/g)]
    .filter((m) => !/media="print"/.test(m[2]))
    .map((m) => m[1]);
  const js = [...text.matchAll(/<script src="(\/js\/[^"?]+)/g)].map((m) => m[1]);
  return { css, js };
}

function weigh(files) {
  let raw = 0;
  let gz = 0;
  for (const f of files) {
    const buf = fs.readFileSync(path.join(ROOT, "public", f));
    raw += buf.length;
    gz += zlib.gzipSync(buf, { level: 6 }).length;
  }
  return { raw, gz };
}

const show = (n) => `${(n / KB).toFixed(1)} KB`;

for (const [view, budget] of Object.entries(BUDGETS)) {
  test(`R6.3: ${view} loads at most ${show(budget.css)} of CSS and ${show(budget.js)} of JS (${show(budget.cssGz)} and ${show(budget.jsGz)} compressed)`, () => {
    const { css, js } = loads(view);
    assert.ok(css.length > 3 && js.length > 3, `${view}: its sheets and scripts were found`);
    const c = weigh(css);
    const j = weigh(js);
    assert.ok(c.raw <= budget.css, `CSS ${show(c.raw)} > ${show(budget.css)}: ${css.join(", ")}`);
    assert.ok(c.gz <= budget.cssGz, `CSS compressed ${show(c.gz)} > ${show(budget.cssGz)}`);
    assert.ok(j.raw <= budget.js, `JS ${show(j.raw)} > ${show(budget.js)}: ${js.join(", ")}`);
    assert.ok(j.gz <= budget.jsGz, `JS compressed ${show(j.gz)} > ${show(budget.jsGz)}`);
  });
}

test("R6.3: no sheet or script a layout links is missing, and a deity's picture stays within 40 KB", () => {
  for (const view of Object.keys(BUDGETS)) {
    const { css, js } = loads(view);
    for (const f of [...css, ...js].filter((x) => !x.includes("<%"))) {
      assert.ok(fs.existsSync(path.join(ROOT, "public", f)), `${view}: ${f}`);
    }
  }
  // A deity's picture is a tile (at most 64 px on screen): 256 px, at most 40 KB.
  const deities = path.join(ROOT, "public/images/deities");
  for (const f of fs.readdirSync(deities)) {
    assert.match(f, /^[a-z]+(-[a-z0-9]+)?\.webp$/, f); // a changed picture gets a new name (devi-full)
    assert.ok(fs.statSync(path.join(deities, f)).size <= 40 * KB, f);
  }
});
