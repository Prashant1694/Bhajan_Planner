// The Sandhya style guide (redesign R0.4): every component of the new design by day and by night, the icon set and
// Swami's photo as the hero shows it. For super admins (routes/admin.js); the page changes no data.
"use strict";

const { ICON_NAMES } = require("../services/icons");
const photos = require("../services/photoCredits");

function showDesign(req, res) {
  res.render("admin-design", {
    layout: "layouts/sandhya",
    pageTitle: "Sandhya design · Bhajan Planner",
    page: "admin-design",
    iconNames: [...ICON_NAMES],
    swami: {
      ...photos.photo("brindavan"),
      avif: photos.srcset("brindavan", "avif"),
      webp: photos.srcset("brindavan", "webp")
    }
  });
}

module.exports = { showDesign };
