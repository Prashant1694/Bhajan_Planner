"use strict";
// A bulletin's words with their web links, e-mail addresses and phone numbers tappable (release plan S7c). The words
// are escaped piece by piece; only what the patterns find becomes a link, its address built from the match itself.
const LINKABLE = new RegExp(
  [
    String.raw`(https?:\/\/[^\s<>"']+|www\.[^\s<>"']+)`,
    String.raw`([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)`,
    String.raw`((?<![\d+])(?:(?:\+91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}|0\d{2,4}[\s-]\d{6,8})(?!\d))`
  ].join("|"),
  "g"
);
const TRAILING = /[.,;:!?)\]]+$/;

function linkify(text, escape) {
  const raw = String(text || "");
  let out = "";
  let last = 0;
  for (const m of raw.matchAll(LINKABLE)) {
    let found = m[0];
    let tail = "";
    if (m[1]) {
      const cut = TRAILING.exec(found);
      if (cut) {
        tail = cut[0];
        found = found.slice(0, -tail.length);
      }
    }
    out += escape(raw.slice(last, m.index));
    if (m[1]) {
      const href = /^www\./i.test(found) ? `https://${found}` : found;
      out += `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${escape(found)}</a>`;
    } else if (m[2]) {
      out += `<a href="mailto:${escape(found)}">${escape(found)}</a>`;
    } else {
      out += `<a href="tel:${found.replace(/[^\d+]/g, "")}">${escape(found)}</a>`;
    }
    out += escape(tail);
    last = m.index + m[0].length;
  }
  return out + escape(raw.slice(last));
}
module.exports = { linkify };
