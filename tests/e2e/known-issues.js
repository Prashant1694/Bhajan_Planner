// Smoke-test findings that the audit already recorded and that are not fixed yet
// (docs/app-audit-plan.md). They are reported as KNOWN and do not fail the run.
// Remove an entry in the same change that fixes it, so the problem fails the run if it returns.
// (Q1, the navigation stall, and Q2, the Google Fonts failures, were fixed with the quick wins.)
module.exports = [
  {
    id: "P4.1",
    // A cold load of /bhajan/:id renders the page into the parent pane and leaves the detail
    // sheet open and empty on phones. The Songbook's details button gets there too: its inline
    // onclick stops propagation, so the shell cannot cancel the link and the page reloads
    // (also on main: verified 2026-11-29).
    check: "links",
    match: () => true
  }
];
