"use strict";
// A raag's notes as the Songbook stores them (raga_notes: "Notes: S R2 G3 M1 P D2 N3 S In the Key of C: C D E F G A
// B C", sometimes a line before the swaras and a footnote after, "*lower octave"), for the bhajan page's keyboard
// (R8, 2026-12-02): the swaras in a form the keyboard reads (S, R1-R3, G1-G3, M1-M2, P, D1-D3, N1-N3), the line
// before them and the footnote. The western names are worked out on the page, in the key the singer picks.
// Without a number: a capital is the natural note (R2 G3 M1 D2 N3), a small r g d n the flat one (R1 G2 D1 N2), M' or
// M# the sharp Ma (M2).

const KNOWN = /^(S|P|R[123]|G[123]|M[12]|D[123]|N[123])$/;

function swaraOf(token) {
  const t = String(token).replace(/[.*'’`,;:]+$/g, (m) => (/['’`]/.test(m) ? "'" : ""));
  const m = t.match(/^([SRGMPDNsrgmpdn])([123])?('|#)?$/);
  if (!m) return null;
  const letter = m[1];
  const up = letter.toUpperCase();
  if (up === "S" || up === "P") return up;
  if (m[2]) return KNOWN.test(up + m[2]) ? up + m[2] : null;
  if (up === "M") return m[3] ? "M2" : "M1";
  const flat = letter === letter.toLowerCase();
  return { R: flat ? "R1" : "R2", G: flat ? "G2" : "G3", D: flat ? "D1" : "D2", N: flat ? "N2" : "N3" }[up];
}

/** { lead, swaras: ["S", "R2", ...] (each once, in order), footnote }, or null when there are no notes to read. */
function parseRaagNotes(raw) {
  let text = String(raw == null ? "" : raw).trim();
  if (!text || text === "-") return null;
  let footnote = "";
  const foot = text.match(/(\*[^*]+)$/);
  if (foot && /octave|lower|notes/i.test(foot[1])) {
    footnote = foot[0].trim().replace(/^\*\s*/, "");
    text = text.slice(0, text.length - foot[0].length).trim();
  }
  text = text.replace(/^Notes:\s*/i, "").replace(/([a-zA-Z0-9])In the Key of/i, "$1 In the Key of");
  const key = text.match(/(?:In\s+the\s+)?Key\s+of\s+[A-Ga-g#♭b]+:?/i);
  let swaraText = key ? text.slice(0, key.index).trim() : text;
  let lead = "";
  const start = swaraText.search(/(?:^|\s)([nNrgmdsNRGMDS][123]?\s+[nNrgmdsNRGMDS][123]?\s+[nNrgmdsNRGMDS])/);
  if (start > 0) {
    lead = swaraText.slice(0, start).trim();
    swaraText = swaraText.slice(start).trim();
  }
  const swaras = [];
  for (const token of swaraText.split(/\s+/)) {
    const s = swaraOf(token);
    if (s && !swaras.includes(s)) swaras.push(s);
  }
  if (!swaras.includes("S") || swaras.length < 3) return lead || footnote ? { lead, swaras: [], footnote } : null;
  return { lead, swaras, footnote };
}

module.exports = { parseRaagNotes, swaraOf };
