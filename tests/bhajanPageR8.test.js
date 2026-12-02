// R8 (2026-12-02, approved by the user): a bhajan's page rebuilt. The words as a mala (services/lyricsLayout.js), the
// raag's notes for the keyboard (services/raagNotes.js), the shrine at the top, one pitch control, the Sing view, the
// bar of buttons with More. The page's look and behaviour in a browser are checked by the smoke test (tests/e2e).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb } = require("./setup");
const { layoutLyrics, partsOf } = require("../services/lyricsLayout");
const { parseRaagNotes, swaraOf } = require("../services/raagNotes");

process.env.BP_TEST_SHELL = "1";

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

async function pageOf(fields) {
  const MasterBhajan = require("../models/MasterBhajan");
  const { invalidateMasterCache } = require("../services/catalogCache");
  const b = await MasterBhajan.create({ deity: "Krishna", shruti: "5P", shruti_female: "2P", is_active: true, ...fields });
  invalidateMasterCache();
  const res = await request(app).get(`/bhajan/${b.id}`).set("X-App-Shell", "1");
  assert.equal(res.status, 200);
  return { id: b.id, html: res.text };
}

test("the words as sung: the opening line once, the refrain first, counts, the place to go back to, notes", () => {
  // Three in four bhajans store their opening words on a line of their own above the whole bhajan: shown once.
  const devi = layoutLyrics("(Namo) Devi Durga Janani\r\n\r\n\r\n(Namo) Devi Durga Janani Devi Amba Bhavani\r\nJaya Ma, Jaya Ma\r\nAbhaya Pradayini Ma [ Devi Durga ... ]");
  assert.equal(devi.stanzas.length, 1);
  assert.equal(devi.lines, 3);
  assert.deepEqual(devi.stanzas[0][0], { i: 0, refrain: true, parts: [{ text: "(Namo) Devi Durga Janani Devi Amba Bhavani" }], again: "" });
  assert.deepEqual(devi.stanzas[0][2], { i: 2, refrain: false, parts: [{ text: "Abhaya Pradayini Ma" }], again: "Devi Durga" });
  // Not a repeat of the next line's start: two stanzas.
  assert.equal(layoutLyrics("Om Sai Ram\n\nJaya Jaya Ram").stanzas.length, 2);
  // "(2)": sing it twice, also in the middle of a line; "…" or "..." after the place to go back to.
  assert.deepEqual(partsOf("Govinda Bolo Hari Gopala Bolo (2)"), { parts: [{ text: "Govinda Bolo Hari Gopala Bolo " }, { times: 2 }], again: "" });
  assert.deepEqual(partsOf("Hara (4) Gangey [ Hara Hara … ]"), { parts: [{ text: "Hara " }, { times: 4 }, { text: " Gangey" }], again: "Hara Hara" });
  assert.deepEqual(partsOf("Narayana (Sathya) Sai Narayana"), { parts: [{ text: "Narayana (Sathya) Sai Narayana" }], again: "" }, "words in brackets stay words");
  // A line that is only a note in brackets is a note, not a sung line (it has no bead and no number).
  const notes = layoutLyrics("Allah Ho Akbar\n\n(only in 2nd speed)\nLa Ilaha Il Allah");
  assert.deepEqual(notes.stanzas[1][0], { note: "only in 2nd speed" });
  assert.equal(notes.stanzas[1][1].i, 1);
  assert.equal(notes.lines, 2);
  assert.deepEqual(layoutLyrics(""), { stanzas: [], lines: 0 });
  assert.deepEqual(layoutLyrics(null), { stanzas: [], lines: 0 });
});

test("a raag's notes as stored become the keyboard's swaras", () => {
  assert.deepEqual(parseRaagNotes("Notes: S R2 G3 M1 P D2 N3 S In the Key of C: C D E F G A B C"), { lead: "", swaras: ["S", "R2", "G3", "M1", "P", "D2", "N3"], footnote: "" });
  assert.deepEqual(parseRaagNotes("Notes: Arohana S R2 G3 P N3 S *lower octave notes are marked"), { lead: "Arohana", swaras: ["S", "R2", "G3", "P", "N3"], footnote: "lower octave notes are marked" });
  // Without numbers: capitals natural, small r g d n flat, M' sharp.
  assert.deepEqual(parseRaagNotes("S r g M P d n").swaras, ["S", "R1", "G2", "M1", "P", "D1", "N2"]);
  assert.equal(swaraOf("M'"), "M2");
  assert.equal(swaraOf("P."), "P");
  assert.equal(swaraOf("X2"), null);
  assert.equal(swaraOf("R4"), null);
  for (const nothing of ["", null, "-", "In the Key of C: C D E"]) assert.equal(parseRaagNotes(nothing), null, String(nothing));
});

test("the page: the mala's markup, the Sing view with the same words, More; a raag's notes on the keyboard", async () => {
  const { html } = await pageOf({
    title: "R8 Mala Bhajan",
    raga: "Hamsadhwani",
    raga_notes: "Notes: S R2 G3 P N3 S In the Key of C: C D E G B C *lower octave notes in brackets",
    lyrics: "R8 Mala Bhajan\n\nR8 Mala Bhajan Hari\nGovinda Bolo (2) [ R8 Mala ... ]"
  });
  const mala = '<div class="sd-mala" id="lyricsContainer"><div class="sd-mala__stanza"><p class="sd-mala__line is-refrain" data-i="0">R8 Mala Bhajan Hari</p><p class="sd-mala__line has-again" data-i="1">Govinda Bolo <span class="sd-mala__times" aria-hidden="true">×2</span><span class="sd-visually-hidden"> (2 times) </span> <span class="sd-mala__again"><svg';
  assert.ok(html.includes(mala), "the opening line once, a count, the place to go back to");
  assert.match(html, /<span class="sd-visually-hidden">Back to <\/span>R8 Mala…<\/span><\/p><\/div><\/div>/);
  // The Sing view: a full-screen dialog with the same words (no second id), the Sa and the tanpura, A- and A+.
  const sing = html.slice(html.indexOf('<dialog class="sd-sing"'), html.indexOf("</dialog>", html.indexOf('<dialog class="sd-sing"')));
  assert.match(sing, /^<dialog class="sd-sing" id="bhajanSing" aria-labelledby="bhajanSingTitle" data-testid="sing-view">/);
  assert.match(sing, /<div class="sd-sing__body" data-role="sing-body">\s*<div class="sd-mala"><div class="sd-mala__stanza"><p class="sd-mala__line is-refrain" data-i="0">R8 Mala Bhajan Hari<\/p>/);
  assert.match(sing, /<span class="sd-sing__sa" data-role="sing-sa">Sa G · 5P<\/span>/);
  assert.match(sing, /data-action="bhajan-tanpura" data-pitch="G" aria-pressed="false" aria-label="Tanpura in G">/);
  assert.match(sing, /data-action="sing-size" data-step="-1">/);
  assert.match(sing, /<p class="sd-sing__awake" data-role="sing-awake"><svg[^>]*>[\s\S]*?<\/svg>The screen stays on<\/p>/);
  assert.equal((html.match(/id="lyricsContainer"/g) || []).length, 1);
  // The raag's notes for the keyboard, its line before and its footnote; a tap plays a key or a note.
  assert.match(html, /<svg class="sd-keys" data-role="keyboard" data-swaras="S R2 G3 P N3" viewBox="0 0 336 100" role="img" aria-label="A keyboard of two octaves"><\/svg>/);
  assert.match(html, /<p class="sd-caption">lower octave notes in brackets<\/p>/);
  assert.match(html, /Tap a key or a note to hear it\./);
  // More: print, copy, share, report (no sheet: none is given).
  const more = html.slice(html.indexOf('id="bhajanMoreSheet"'), html.indexOf("</dialog>", html.indexOf('id="bhajanMoreSheet"')));
  assert.deepEqual([...more.matchAll(/data-action="(bhajan-[a-z]+)"/g)].map((m) => m[1]), ["bhajan-print", "bhajan-copy", "bhajan-share", "bhajan-report"]);
  assert.doesNotMatch(html.replace(/<script[\s\S]*?<\/script>/g, ""), /\son[a-z]+=|\sstyle="/, "no inline handler or style");
});

test("the page without words has no Sing; a deity without a picture has its emblem in the arch; no pitch, no tanpura", async () => {
  const { html } = await pageOf({ title: "R8 Bare Bhajan", deity: "Vitthala", shruti: "", shruti_female: "", lyrics: "" });
  assert.match(html, /<header class="sd-bhajan__shrine">/, "no picture: no glow");
  assert.doesNotMatch(html, /sd-bhajan__glow/);
  assert.match(html, /<span class="sd-bhajan__arch" aria-hidden="true"><span class="sd-bhajan__arch-emblem"><svg class="sd-icon"[^>]*><use href="[^"]+#deity-vitthala"><\/use><\/svg><\/span><\/span>/);
  assert.match(html, /<p class="sd-subheading">The words are not in the Songbook yet<\/p>/);
  assert.doesNotMatch(html, /data-testid="bhajan-sing"|data-testid="sing-view"|id="copyLyricsBtn"/);
  assert.match(html, /data-action="bhajan-key" data-voice="gents" data-scale="" data-pitch="" data-why="[^"]*" disabled>/);
  assert.match(html, /data-action="bhajan-tanpura" data-pitch="" aria-pressed="false" aria-label="Tanpura" disabled>/);
  assert.match(html, /<h2 class="sd-heading" id="bhajanRaagTitle">Sa on the keyboard<\/h2>/, "no raag: the keyboard for Sa");
});

test("the script: the pitch drives the tanpura, the keyboard and the Sing view; Sing fits, keeps the screen on, marks a line", () => {
  const js = read("public/js/bhajan-page.js");
  // A visitor's first pitch: the voice last chosen on this device (the Songbook's own key).
  assert.match(js, /const VOICE_KEY = "bp_bank_voice";/);
  assert.match(js, /if \(root\.dataset\.guess === "1"\) \{/);
  // The tanpura follows the app's tanpura; a tap on its button plays the picked key, or stops it.
  assert.match(js, /window\.addEventListener\("bp:media", \(\) => pages\.forEach\(syncTanpura\)\);/);
  assert.match(js, /window\.BhajanTanpura\.stop\(\);/);
  assert.match(js, /window\.playTanpuraPitch\(note\);/);
  // The words' size: most lines on one line (20 to 26 px) until the singer picks one (kept on the device).
  assert.match(js, /return Math\.max\(20, Math\.min\(26, Math\.floor\(\(20 \* room\) \/ typical\)\)\);/);
  assert.match(js, /const WORDS_KEY = "bp_bhajan_words_size";/);
  // Sing: 34 px or less, to fit the screen's height; the screen kept on while it is open; a tap marks a line.
  assert.match(js, /let hi = 34;/);
  assert.match(js, /wake = await navigator\.wakeLock\.request\("screen"\);/);
  assert.match(js, /function markLine\(root, line\)/);
  assert.match(js, /keepAwake\(root, false\);/);
  // The keyboard: two octaves from C, built as nodes (no HTML from strings anywhere in the page's script).
  assert.match(js, /const SWARA = \{ S: 0, R1: 1, R2: 2, R3: 3, G1: 2, G2: 3, G3: 4, M1: 5, M2: 6, P: 7, D1: 8, D2: 9, D3: 10, N1: 9, N2: 10, N3: 11 \};/);
  assert.match(js, /for \(let k = 0; k < 24; k\+\+\)/);
  assert.ok(!js.includes("innerHTML"), "no HTML built from strings");
});

test("the look: the tokens it uses, YouTube's least player size, the Sing view full screen, the gold frame on paper", () => {
  const css = read("public/css/sandhya/pages/singer.css");
  const tokens = read("public/css/sandhya/tokens.css");
  for (const t of ["--sd-shrine", "--sd-sing-sky", "--sd-gold", "--sd-gold-soft", "--sd-key-white", "--sd-on-deity-ink"]) assert.ok(tokens.includes(t + ":"), t);
  assert.match(css, /\.sd-bhajan__player \{\n  position: relative;\n  width: 100%;\n  min-height: 200px;\n  aspect-ratio: 16 \/ 9;/, "YouTube's player: at least 200 px tall");
  assert.match(css, /\.sd-sing \{\n  position: fixed;\n  inset: 0;/);
  assert.match(css, /\.sd-bhajan__foot \{\n  position: sticky;\n  bottom: 0;/);
  assert.match(css, /\.sd-mala__line\.is-refrain::before \{/, "the meru bead");
  const print = read("public/css/print.css");
  assert.match(print, /\.sd-bhajan \.sd-mala \{\n  display: grid;\n  gap: 0\.4em;\n  padding: 22pt 20pt !important;\n  border: 2pt solid #c59929;/, "the words in a gold frame on paper");
  assert.match(print, /\.sd-bhajan-sheet,\n\.sd-sing \{\n  display: none !important;/);
});

// The user (2026-12-02): "allow multi finger tap, only in the piano section, so its possible to play multiple keys,
// but only the section of piano should have the multi touch not the whole app".
test("several fingers at once play a chord on the raag's keyboard, and only the keyboard takes them", () => {
  const js = read("public/js/bhajan-page.js");
  // Each finger plays its key as it goes down; the click that a single tap makes plays nothing more.
  assert.match(js, /board\.addEventListener\("pointerdown", pressKey\);/);
  assert.match(js, /board\.addEventListener\("pointerup", liftKey\);/);
  assert.match(js, /board\.addEventListener\("pointercancel", liftKey\);/);
  assert.match(js, /fingers\.set\(e\.pointerId, \{ key, held: playNote\(60 \+ Number\(key\.getAttribute\("data-k"\)\)\) \}\);/);
  assert.match(js, /if \(!window\.PointerEvent\) playNote\(60 \+ Number\(key\.getAttribute\("data-k"\)\)\);/);
  assert.equal((js.match(/playNote\(60 \+ Number\(key\.getAttribute\("data-k"\)\)\)/g) || []).length, 2, "a key plays once: as it is pressed, or on the click where there are no pointer events");
  // A note the browser takes back to scroll the page fades; a lifted finger lets a phone start the sound.
  assert.match(js, /if \(e\.type === "pointercancel"\) cutNote\(finger\.held\);/);
  assert.match(js, /if \(e\.type === "pointerup"\) sound\(\);/);
  // Only the keyboard: no zoom starts from a finger on the keys, a swipe there still scrolls the page.
  const css = read("public/css/sandhya/pages/singer.css");
  assert.match(css, /\.sd-keys \{\n  display: block;\n  width: 100%;\n  height: auto;\n  touch-action: pan-y;\n  -webkit-touch-callout: none;\n  -webkit-user-select: none;\n  user-select: none;\n\}/);
  assert.match(css, /\.sd-keys \.is-down \{\n  opacity: 0\.6;\n  stroke: var\(--sd-focus\);/);
  // The rest of the app keeps its zoom: no rule for the whole page takes the fingers, the viewport allows zooming.
  for (const file of ["public/css/sandhya/base.css", "public/css/sandhya/components.css", "public/css/sandhya/pages/singer.css"]) {
    assert.doesNotMatch(read(file), /(^|\n)(html|body|\*|:root)[^{\n]*\{[^}]*touch-action:\s*(none|pan-)/, file);
  }
  for (const view of ["views/app-shell.ejs", "views/layouts/main.ejs"]) {
    const html = read(view);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1\.0, maximum-scale=5\.0, viewport-fit=cover">/, view);
    assert.doesNotMatch(html, /user-scalable\s*=\s*no/, view);
  }
});

// Found on the development site (2026-12-02): Jaya Sri Ganesha's stored words there have "[ Jaya Sri ... ]" on a line
// of its own, which drew a bead with no words. A line that is only a mark or a count belongs to the line before it.
test("a line that is only a repeat mark or a count joins the sung line before it", () => {
  const ganesha = layoutLyrics("Jaya Sri Ganesha Vighna Nasha Gajanana\nVidya Buddhi Sarva Siddhi Suranjana\n [ Jaya Sri ... ]\nJaya Heramba Sri Jagadamba Nandana");
  assert.equal(ganesha.lines, 3);
  assert.deepEqual(ganesha.stanzas[0][1], { i: 1, refrain: false, parts: [{ text: "Vidya Buddhi Sarva Siddhi Suranjana" }], again: "Jaya Sri" });
  assert.equal(ganesha.stanzas[0][2].i, 2);
  // A count on its own line; a mark at the start of a stanza goes to the last line of the one before.
  const counted = layoutLyrics("Om Namah Shivaya\n(3)\n\n[ Om Namah ... ]\nHara Hara");
  assert.deepEqual(counted.stanzas[0][0], { i: 0, refrain: true, parts: [{ text: "Om Namah Shivaya" }, { times: 3 }], again: "Om Namah" });
  assert.deepEqual(counted.stanzas[1], [{ i: 1, refrain: false, parts: [{ text: "Hara Hara" }], again: "" }]);
  // The first stanza's first sung line is the refrain even after a note.
  const noted = layoutLyrics("(slowly)\nSai Ram");
  assert.deepEqual(noted.stanzas[0], [{ note: "slowly" }, { i: 0, refrain: true, parts: [{ text: "Sai Ram" }], again: "" }]);
  // Nothing before it: a mark alone stays a line of its own.
  assert.equal(layoutLyrics("[ Sai Ram ... ]\nSai Ram").lines, 2);
});
