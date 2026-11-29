// Smoke-test findings that the audit already recorded and that are not fixed yet
// (docs/app-audit-plan.md). They are reported as KNOWN and do not fail the run.
// Remove an entry in the same change that fixes it, so the problem fails the run if it returns.
// (Fixed so far: Q1 navigation stall, Q2 Google Fonts, P4.1 empty detail sheet.)
module.exports = [];
