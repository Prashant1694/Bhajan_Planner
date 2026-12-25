// Where the app lives, and the addresses it had before. 2026-12-25: it moved to SSSSO Gandhinagar's own domain.
// An address in OLD_HOSTS answers every page with "We have moved" (middleware/movedAddress.js), as long as Railway
// still brings it to this service. public/moved-sw.js names the new address too (a test keeps the two the same).
"use strict";

const SITE_HOST = "bhajanplanner.ssssogandhinagar.org";
const SITE_ORIGIN = `https://${SITE_HOST}`;
const OLD_HOSTS = new Set(["bhajanplanner.typhoone.xyz"]);

module.exports = { SITE_HOST, SITE_ORIGIN, OLD_HOSTS };
