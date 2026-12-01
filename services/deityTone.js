// A deity's colour and emblem in the Sandhya design. One mapping for the whole app: the Songbook's rows and its
// catalog JSON, the Live Plan's chips, My Hub, the session console, the deity rules and the admin search.
// - deityTone: the colour (redesign R2.5): Sai saffron, Krishna blue, Shiva teal, Devi rose, Rama green, Ganesha gold,
//   the rest violet (tokens.css --sd-deity-*, used as sd-tone-<tone>, sd-dot-<tone> and sd-deity--<tone>).
// - deityKey: the emblem (R7.2, public/images/icons.svg "deity-<key>"), drawn in the deity's colour on a soft tint
//   where the tile used to show the first letter: a peacock feather for Krishna, the blessing hand for Sai, the
//   trishul for Shiva, the bow for Rama, the lotus for Mata, Ganesha's face, the chakra for Narayana, five petals for
//   Sarva Dharma, the lamp for Guru, Vitthala on his brick, the mace for Hanuman, the vel for Subrahmanya, a flame for
//   any other.
// A bhajan for several deities takes the first one named.
"use strict";

const RULES = [
  [/ganesh|vinayak|ganapat|gajanan|vighnesh/, "ganesha"],
  [/sai|baba|guru/, "sai"],
  [/shiv|shankar|sankar|nataraj|rudra|mahadev|subrahman|subraman|murugan|ayyapp/, "shiva"],
  [/krishn|gopal|govind|narayan|vishnu|vitt|vith|pandurang|narasimh|hari/, "krishna"],
  [/ram|raghu|hanuman|anjaney|maruti|maruthi/, "rama"],
  [/mata|devi|durga|amba|lakshmi|saraswati|amma|gayatri|parvati|sarada|bhavani/, "devi"]
];

const KEY_RULES = [
  [/ganesh|vinayak|ganapat|gajanan|vighnesh/, "ganesha"],
  [/sarva\s*dharma|allah|jesus|christ|buddha|nanak|zoroast|mahavir/, "sarvadharma"],
  [/guru/, "guru"],
  [/sai|baba/, "sai"],
  [/subrahman|subraman|murugan|kartik|skanda|shanmukh/, "subrahmanya"],
  [/shiv|shankar|sankar|nataraj|rudra|mahadev|ayyapp/, "shiva"],
  [/vitt|vith|pandurang/, "vitthala"],
  [/narayan|vishnu|narasimh|venkatesh|balaji|srinivas|padmanabh/, "narayana"],
  [/krishn|gopal|govind|hari|murali|madhav|keshav|mukund/, "krishna"],
  [/hanuman|anjaney|maruti|maruthi|bajrang/, "hanuman"],
  [/ram|raghu|sita/, "rama"],
  [/mata|devi|durga|amba|lakshmi|saraswati|amma|gayatri|parvati|sarada|bhavani|kali|shakti/, "devi"]
];

// Every emblem: a picture the user gave, shown exactly as given (DEITY_ART), else the sprite's line emblem
// (a test checks each one is there). The user will give a picture for each deity in time (2026-12-01).
const DEITY_KEYS = ["ganesha", "sarvadharma", "guru", "sai", "subrahmanya", "shiva", "vitthala", "narayana", "krishna", "hanuman", "rama", "devi", "other"];
const DEITY_ART = {
  // The user's picture for Sai: Swami walking into the sun on a path (2026-12-01), cut to a square, otherwise as given.
  sai: "/images/deities/sai.webp?v=1"
};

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

function deityKey(deity) {
  const first = firstDeity(deity).toLowerCase();
  if (!first) return "other";
  for (const [pattern, key] of KEY_RULES) if (pattern.test(first)) return key;
  return "other";
}

// The first deity's initial: what the tiles showed before R7.2.
function deityInitial(deity) {
  const m = firstDeity(deity).match(/[A-Za-z]/);
  return m ? m[0].toUpperCase() : "ॐ";
}

module.exports = { deityTone, deityKey, deityInitial, DEITY_KEYS, DEITY_ART };
