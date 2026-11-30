// When a session starts and ends, and when marking for it opens and closes (redesign R2.2: one helper gives the times
// to the pages, which show them and count down to them). The rules are the ones the form keeps
// (controllers/plannerController.js): a Thursday session starts at 7:30 PM India time and ends at 8:30 PM; marking for
// it opens at 8 PM on the Thursday before; marking for any session closes at 11:59 PM the night before; coordinators
// can lock it sooner (SessionMeta.is_locked, not handled here). A special session reads its times from its
// description when it gives them ("6 PM to 8 PM").
"use strict";

const { parseSessionEndTime } = require("./helpers");

const INDIA = "+05:30"; // one offset all year

function at(dateStr, hour, minute) {
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  return new Date(`${dateStr}T${hh}:${mm}:00${INDIA}`);
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// The first clock time with am/pm in a description ("Akhanda bhajan, 6:30 pm to 9"): when it starts.
function startFromDescription(description) {
  const m = String(description || "")
    .slice(0, 200)
    .match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/i);
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  const minute = m[2] ? parseInt(m[2], 10) : 0;
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const meridiem = m[3].toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  return { hour, minute };
}

// special: a session the coordinators added (SessionPermission), with its description.
function sessionTimes(dateStr, { special = false, description = "" } = {}) {
  const thursday = weekdayOf(dateStr) === 4;
  const start = special ? startFromDescription(description) || (thursday ? { hour: 19, minute: 30 } : null) : { hour: 19, minute: 30 };
  const end = special ? parseSessionEndTime(description) : { hour: 20, minute: 30 };
  return {
    startsAt: start ? at(dateStr, start.hour, start.minute) : null,
    endsAt: at(dateStr, end.hour, end.minute),
    opensAt: thursday ? at(addDays(dateStr, -7), 20, 0) : null,
    // Midnight that begins the session's day: "the night before at 11:59 PM".
    closesAt: at(dateStr, 0, 0),
    // The day marking closes on, for the words ("Wednesday").
    closesOn: new Date(`${addDays(dateStr, -1)}T12:00:00${INDIA}`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "Asia/Kolkata" })
  };
}

module.exports = { sessionTimes, startFromDescription, addDays };
