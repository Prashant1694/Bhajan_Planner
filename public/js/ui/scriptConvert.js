/* A bhajan's words in Gujarati script, made from its Devanagari letter by letter (multilingual module L9), so one
   copy is written and checked for both. The two Unicode blocks are laid out alike (Gujarati = Devanagari + 0x180);
   the few Devanagari letters Gujarati has no letter for become the nearest one (short e -> e, rra -> ra), the
   letters with a nukta become their base letter with the Gujarati nukta, and stress accents are dropped. Anything
   else (Latin letters, digits, brackets, the danda, which Gujarati shares) stays as it is.
   Server: require("../public/js/ui/scriptConvert"). Browser: window.BPScript. */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.BPScript = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var OFFSET = 0x180;
  // Devanagari code points with no Gujarati letter at the same place: what each becomes ("" drops it).
  var NEAREST = {
    0x0900: "",
    0x0904: "\u0A85",
    0x090e: "\u0A8F",
    0x0912: "\u0A93",
    0x0929: "\u0AA8",
    0x0931: "\u0AB0",
    0x0934: "\u0AB3",
    0x093a: "",
    0x093b: "",
    0x0946: "\u0AC7",
    0x094a: "\u0ACB",
    0x094e: "",
    0x094f: "",
    0x0951: "",
    0x0952: "",
    0x0953: "",
    0x0954: "",
    0x0955: "",
    0x0956: "",
    0x0957: "",
    0x0958: "\u0A95\u0ABC",
    0x0959: "\u0A96\u0ABC",
    0x095a: "\u0A97\u0ABC",
    0x095b: "\u0A9C\u0ABC",
    0x095c: "\u0AA1\u0ABC",
    0x095d: "\u0AA2\u0ABC",
    0x095e: "\u0AAB\u0ABC",
    0x095f: "\u0AAF\u0ABC",
    0x0964: "\u0964",
    0x0965: "\u0965"
  };

  /** The Devanagari in `text` written in Gujarati script; the rest as it is. */
  function devanagariToGujarati(text) {
    var s = String(text == null ? "" : text);
    var out = "";
    for (var i = 0; i < s.length; i++) {
      var cp = s.charCodeAt(i);
      if (cp < 0x0900 || cp > 0x0970) {
        out += s.charAt(i);
      } else if (Object.prototype.hasOwnProperty.call(NEAREST, cp)) {
        out += NEAREST[cp];
      } else {
        out += String.fromCharCode(cp + OFFSET);
      }
    }
    return out;
  }

  /** Whether `text` has any Devanagari letter. */
  function hasDevanagari(text) {
    return /[\u0900-\u097F]/.test(String(text || ""));
  }

  /** The words in a language's script: Hindi the Devanagari as it is, Gujarati converted; null for others. */
  function wordsFor(lang, devanagari) {
    if (!devanagari) return null;
    if (lang === "hi") return String(devanagari);
    if (lang === "gu") return devanagariToGujarati(devanagari);
    return null;
  }

  return {
    devanagariToGujarati: devanagariToGujarati,
    hasDevanagari: hasDevanagari,
    wordsFor: wordsFor
  };
});
