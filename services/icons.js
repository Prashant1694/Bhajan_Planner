// Icons from the one sprite, public/images/icons.svg (redesign R0.3). In a view: <%- icon("home") %>, or
// <%- icon("bell", { label: "Notifications" }) %> for an icon that is the only content of a control.
// An icon is decorative (hidden from screen readers) unless it gets a label.
"use strict";

const fs = require("fs");
const path = require("path");
const { escapeHtml } = require("./securityHelpers");

// Bump with any change to the sprite, so browsers and the service worker fetch the new one.
const SPRITE_VERSION = "8";
const SPRITE_URL = `/images/icons.svg?v=${SPRITE_VERSION}`;
const SPRITE_FILE = path.join(__dirname, "..", "public", "images", "icons.svg");
const NAMES = new Set([...fs.readFileSync(SPRITE_FILE, "utf8").matchAll(/<symbol id="([a-z0-9-]+)"/g)].map((m) => m[1]));

const warned = new Set();

function icon(name, options = {}) {
  const { size = 22, label = "", className = "" } = options;
  if (!NAMES.has(name)) {
    // A missing icon must not break a page in production; tests check every name used in the views.
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(`[icons] unknown icon "${name}"`);
    }
    return "";
  }
  const px = Number(size) || 22;
  const a11y = label ? `role="img" aria-label="${escapeHtml(String(label))}"` : 'aria-hidden="true" focusable="false"';
  const cls = className ? ` ${escapeHtml(String(className))}` : "";
  return `<svg class="sd-icon${cls}" width="${px}" height="${px}" ${a11y} fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><use href="${SPRITE_URL}#${name}"></use></svg>`;
}

module.exports = { icon, ICON_NAMES: NAMES, SPRITE_URL };
