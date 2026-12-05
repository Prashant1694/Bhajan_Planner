"use strict";
// A bhajan's words as they are sung (the bhajan page, R8, 2026-12-02): a mala of lines.
// - The opening words once. Three in four bhajans are stored with their first words on a line of their own above the
//   whole bhajan ("(Namo) Devi Durga Janani", then "(Namo) Devi Durga Janani Devi Amba Bhavani" and the rest); the
//   page shows them once. (The stored words do not change: Copy copies them as stored.)
// - Stanzas (a blank line between), each a list of lines; the first line of the first stanza is the refrain.
// - A line in parts: its words; "(3)", sing it three times, as a count; "[ Jaya Sri ... ]" at its end, where the
//   group goes back to (its words, without the dots). A line that is only words in brackets ("(only in 2nd speed)")
//   is a note, not a sung line. A line that is only a mark or a count ("[ Jaya Sri ... ]" or "(2)" on a line of its
//   own, as some stored words have it) belongs to the line before it.

// Letters in any script, with their vowel signs (the Devanagari and Gujarati words too, multilingual module L9).
const plain = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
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
  // Each line in parts; a line with no words of its own (only a mark, a count or both) joins the sung line before it,
  // in its stanza or the one before.
  let last = null;
  const laid = blocks.map((lines) => {
    const out = [];
    for (const line of lines) {
      const p = partsOf(line);
      if (p.note) {
        out.push({ note: p.note });
        continue;
      }
      const wordless = p.parts.every((part) => part.times);
      if (wordless && last) {
        last.parts.push(...p.parts);
        if (p.again && !last.again) last.again = p.again;
        continue;
      }
      last = { parts: p.parts, again: p.again };
      out.push(last);
    }
    return out;
  });
  let i = 0;
  const stanzas = laid
    .filter((lines) => lines.length)
    .map((lines, s) => {
      let first = s === 0;
      return lines.map((line) => {
        if (line.note) return line;
        const refrain = first;
        first = false;
        return { i: i++, refrain, parts: line.parts, again: line.again };
      });
    });
  return { stanzas, lines: i };
}

module.exports = { layoutLyrics, partsOf };
