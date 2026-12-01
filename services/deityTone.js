// A deity's colour and emblem in the Sandhya design. One mapping for the whole app: the Songbook's rows and its
// catalog JSON, the Live Plan's chips, My Hub, the session console, the deity rules and the admin search.
// - deityTone: the colour (redesign R2.5): Sai saffron, Krishna blue, Shiva teal, Devi rose, Rama green, Ganesha gold,
//   the rest violet (tokens.css --sd-deity-*, used as sd-tone-<tone>, sd-dot-<tone> and sd-deity--<tone>).
// - deityKey: the deity's tile (R7.2), where it used to show the first letter: the user's own picture of that deity
//   where they gave one (DEITY_ART: Ganesha, Sarva Dharma, Sai, Narayana, Krishna, Hanuman), else a line emblem from
//   public/images/icons.svg "deity-<key>" in the deity's colour on a soft tint: the lamp for Guru, the vel for
//   Subrahmanya, the trishul for Shiva, Vitthala on his brick, the bow for Rama, the lotus for Mata, a flame for any
//   other.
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
// The user's pictures (2026-12-01), each as given, only cut square around what says who the deity is: Sai walking
// into the sun; Sarva Dharma's emblem (its white ground made transparent); Krishna with his flute; Narayana under the
// serpent's hood (the gold frame of the print left out); Ganesha from his crown to the curl of his trunk (the dark
// wall carried on a little at the sides); Hanuman's leap. public/js/songbook.js holds the same list (a test checks).
const DEITY_ART = {
  ganesha: "/images/deities/ganesha.webp?v=1",
  sarvadharma: "/images/deities/sarvadharma.webp?v=1",
  sai: "/images/deities/sai.webp?v=1",
  narayana: "/images/deities/narayana.webp?v=1",
  krishna: "/images/deities/krishna.webp?v=1",
  hanuman: "/images/deities/hanuman.webp?v=1"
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
