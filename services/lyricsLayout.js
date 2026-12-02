"use strict";
// A bhajan's words as they are sung (the bhajan page, R8, 2026-12-02): a mala of lines.
// - The opening words once. Three in four bhajans are stored with their first words on a line of their own above the
//   whole bhajan ("(Namo) Devi Durga Janani", then "(Namo) Devi Durga Janani Devi Amba Bhavani" and the rest); the
//   page shows them once. (The stored words do not change: Copy copies them as stored.)
// - Stanzas (a blank line between), each a list of lines; the first line of the first stanza is the refrain.
// - A line in parts: its words; "(3)", sing it three times, as a count; "[ Jaya Sri ... ]" at its end, where the
//   group goes back to (its words, without the dots). A line that is only words in brackets ("(only in 2nd speed)")
//   is a note, not a sung line.

const plain = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function partsOf(line) {
  let text = String(line);
  let again = "";
  const mark = text.match(/\s*\[\s*([^\]]*?)\s*\]\s*$/);
  if (mark) {
    again = mark[1].replace(/\s*(\.{2,}|…)\s*$/, "").trim();
    text = text.slice(0, mark.index);
  }
  text = text.trim();
  if (!again && /^\([^()]*\)$/.test(text) && !/^\(\s*\d{1,2}\s*\)$/.test(text)) return { note: text.slice(1, -1).trim() };
  const parts = [];
  let from = 0;
  for (const m of text.matchAll(/\(\s*(\d{1,2})\s*\)/g)) {
    if (m.index > from) parts.push({ text: text.slice(from, m.index) });
    parts.push({ times: Number(m[1]) });
    from = m.index + m[0].length;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return { parts: parts.filter((p) => p.times || p.text.trim()), again };
}

/**
 * The words laid out for the page: { stanzas: [[line]], lines: n, shown: n } where a line is
 * { i, refrain, parts: [{ text } | { times }], again } or { note }. `lines` counts the sung lines (for the printed
 * page's type size); `i` numbers them from 0 (the Sing view marks one by it).
 */
function layoutLyrics(text) {
  const blocks = String(text == null ? "" : text)
    .trim()
    .split(/\r?\n\s*\r?\n/)
    .map((b) =>
      b
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    )
    .filter((b) => b.length);
  if (blocks.length > 1 && blocks[0].length === 1 && plain(blocks[1][0]).startsWith(plain(blocks[0][0]))) blocks.shift();
  let i = 0;
  const stanzas = blocks.map((lines, s) =>
    lines.map((line, n) => {
      const p = partsOf(line);
      if (p.note) return { note: p.note };
      return { i: i++, refrain: s === 0 && n === 0, parts: p.parts, again: p.again };
    })
  );
  return { stanzas, lines: i };
}

module.exports = { layoutLyrics, partsOf };
