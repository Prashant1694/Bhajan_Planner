// The Sandhya style guide (redesign R0.4): every component of the new design by day and by night, and the icon set.
// For super admins (routes/admin.js); the page changes no data.
"use strict";

const { ICON_NAMES } = require("../services/icons");

function showDesign(req, res) {
  res.render("admin-design", {
    layout: "layouts/sandhya",
    pageTitle: "Sandhya design · Bhajan Planner",
    page: "admin-design",
    iconNames: [...ICON_NAMES]
  });
}

module.exports = { showDesign };
