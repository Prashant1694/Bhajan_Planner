// The order of a session's lineup, the same wherever it is shown (the plan page, its PDF and calendar file, the
// singer's slot on Home): the coordinators' order where they set one (list_order, rows without one after), otherwise
// by deity, then speed, then the singer's name. Redesign R2.2 gathered the three copies in plannerController here.
"use strict";

const { deityOrderKey, SPEED_ORDER } = require("./helpers");

// "|| 1": a slow bhajan counts as medium here (SPEED_ORDER.slow is 0), as the plan page has always ordered them;
// changing it would reorder plans people have already seen.
function speedKey(speed) {
  return SPEED_ORDER[String(speed || "").toLowerCase()] || 1;
}

function compareLineup(a, b) {
  if (a.list_order > 0 || b.list_order > 0) {
    if (a.list_order === 0) return 1;
    if (b.list_order === 0) return -1;
    return a.list_order - b.list_order;
  }
  const deityCompare = deityOrderKey(a.deity) - deityOrderKey(b.deity);
  if (deityCompare !== 0) return deityCompare;
  const speedCompare = speedKey(a.speed) - speedKey(b.speed);
  if (speedCompare !== 0) return speedCompare;
  return String(a.singer_name || "")
    .toLowerCase()
    .localeCompare(String(b.singer_name || "").toLowerCase());
}

// A copy of the rows in lineup order.
function sortLineup(rows) {
  return [...rows].sort(compareLineup);
}

module.exports = { compareLineup, sortLineup };
