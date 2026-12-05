// The pages' words in each language (multilingual module L10), for the smoke test and the visual kit.
// textScan runs in the page (page.evaluate(textScan, phraseKeys())): the page's language (<html lang>), any phrase
// key shown as text where its words should be (in the words or in a label, placeholder or title), and the text its
// box cuts off (an ellipsis, or a box that hides what does not fit), to compare one language's run with another's.
const fs = require("fs");
const path = require("path");

/** Every phrase key (locales/en.json). */
function phraseKeys() {
  return Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "locales", "en.json"), "utf8")));
}

function textScan(keys) {
  const known = new Set(keys);
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  const found = new Set();
  const look = (text) => {
    for (const m of String(text || "").matchAll(/[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_]+)+/g)) if (known.has(m[0])) found.add(m[0]);
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement;
    if (!el || /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(el.tagName) || !shown(el)) continue;
    look(n.nodeValue);
  }
  for (const el of document.querySelectorAll("[aria-label], [placeholder], [title]")) {
    ["aria-label", "placeholder", "title"].forEach((a) => look(el.getAttribute(a)));
  }
  const clipped = [];
  for (const el of document.querySelectorAll("body *")) {
    if (clipped.length >= 40 || !shown(el)) continue;
    const own = Array.from(el.childNodes).some((c) => c.nodeType === 3 && c.nodeValue.trim());
    if (!own) continue;
    const s = getComputedStyle(el);
    const cutsX = /hidden|clip/.test(s.overflowX) || s.textOverflow === "ellipsis";
    const cutsY = /hidden|clip/.test(s.overflowY) || s.webkitLineClamp !== "none";
    const wide = cutsX && el.scrollWidth > el.clientWidth + 1;
    const tall = cutsY && el.scrollHeight > el.clientHeight + 2;
    if (!wide && !tall) continue;
    const name =
      el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (el.classList.length ? "." + Array.from(el.classList).slice(0, 2).join(".") : "");
    clipped.push({ el: name, text: el.textContent.trim().replace(/\s+/g, " ").slice(0, 60), cut: wide ? "width" : "height" });
  }
  return { lang: document.documentElement.lang, keys: Array.from(found), clipped };
}

module.exports = { phraseKeys, textScan };
