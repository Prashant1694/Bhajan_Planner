// Smoke-test findings that the audit already recorded and that are not fixed yet
// (docs/app-audit-plan.md). They are reported as KNOWN and do not fail the run.
// Remove an entry in the same change that fixes it, so the problem fails the run if it returns.
const text = (info) => (typeof info === "string" ? info : JSON.stringify(info || ""));

module.exports = [
  {
    id: "Q1",
    // Every page keeps the live-stream event stream open, also from the back/forward cache, so
    // after a few pages the browser has no connection left and the next navigation waits.
    // Also remove the BackForwardCache flag in smoke.js with this entry.
    check: "stall",
    match: () => true
  },
  {
    id: "P4.1",
    // A cold load of /bhajan/:id renders the page into the parent pane and leaves the detail
    // sheet open and empty on phones. The Songbook's details button gets there too: its inline
    // onclick stops propagation, so the shell cannot cancel the link and the page reloads
    // (also on main: verified 2026-11-29).
    check: "links",
    match: () => true
  },
  {
    id: "Q2",
    // The service worker fetches Google Fonts, which its CSP (connect-src) does not allow.
    check: "crawl",
    match: ({ info }) => /fonts\.(googleapis|gstatic)\.com/.test(text(info))
  }
];
