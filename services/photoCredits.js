// Swami's photos and their credits (public/images/swami/credits.json, redesign R0.6): what a view needs to show
// a photo (alt text, srcset per format) and what the About page lists (author, licence, source, what was edited).
"use strict";

const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "public", "images", "swami");
const CREDITS = JSON.parse(fs.readFileSync(path.join(DIR, "credits.json"), "utf8"));

function photo(id) {
  return CREDITS.photos.find((p) => p.id === id) || null;
}

// "/images/swami/brindavan-320.avif 320w, /images/swami/brindavan-640.avif 640w, ..." for one format.
function srcset(id, format) {
  const p = photo(id);
  if (!p) return "";
  return p.files
    .filter((file) => file.endsWith(`.${format}`))
    .map((file) => `/images/swami/${file} ${file.match(/-(\d+)\.[a-z]+$/)[1]}w`)
    .join(", ");
}

module.exports = { CREDITS, photo, srcset };
