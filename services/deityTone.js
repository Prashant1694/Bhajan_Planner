// A deity's colour in the Sandhya design (redesign R2.5): Sai saffron, Krishna blue, Shiva teal, Devi rose, Rama
// green, Ganesha gold, the rest violet (tokens.css --sd-deity-*, used as sd-tone-<tone> and sd-dot-<tone>). One
// mapping for the whole app: the Songbook's rows and its catalog JSON, the Live Plan's chips. A bhajan for several
// deities takes the colour of the first one named.
"use strict";

const RULES = [
  [/ganesh|vinayak|ganapat|gajanan|vighnesh/, "ganesha"],
  [/sai|baba|guru/, "sai"],
  [/shiv|shankar|sankar|nataraj|rudra|mahadev|subrahman|subraman|murugan|ayyapp/, "shiva"],
  [/krishn|gopal|govind|narayan|vishnu|vitt|vith|pandurang|narasimh|hari/, "krishna"],
  [/ram|raghu|hanuman|anjaney|maruti|maruthi/, "rama"],
  [/mata|devi|durga|amba|lakshmi|saraswati|amma|gayatri|parvati|sarada|bhavani/, "devi"]
];

function firstDeity(deity) {
  return String(deity || "")
    .split(/[,;&/]/)[0]
    .trim();
}

function deityTone(deity) {
  const first = firstDeity(deity).toLowerCase();
  if (!first) return "other";
  for (const [pattern, tone] of RULES) if (pattern.test(first)) return tone;
  return "other";
}

// The letter on a bhajan's coloured tile: the first deity's initial.
function deityInitial(deity) {
  const m = firstDeity(deity).match(/[A-Za-z]/);
  return m ? m[0].toUpperCase() : "ॐ";
}

module.exports = { deityTone, deityInitial };
