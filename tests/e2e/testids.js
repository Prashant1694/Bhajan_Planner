// Stable hooks for the browser checks (redesign R0.7). The smoke test finds elements by data-testid, not by today's
// ids or classes, so the redesign can replace the markup: a rebuilt page keeps each id on the element that does the
// same job (the dock's Songbook tab keeps "nav-songbook", the new Mark sheet's confirm button keeps "mark-confirm").
// When a rebuilt page drops one on purpose (the theme toggle leaves the header), the smoke test changes with it.
// tests/testIds.test.js checks that each one is still where this list says.
// A deity card also carries data-state: "available", "taken" or "blocked".
module.exports = {
  "app-header": "views/app-shell.ejs",
  "live-pill": "views/app-shell.ejs",
  "live-pill-label": "views/app-shell.ejs",
  "header-report": "views/app-shell.ejs",
  "header-theme": "views/app-shell.ejs",
  "header-notifications": "views/app-shell.ejs",
  "detail-sheet": "views/app-shell.ejs",
  "detail-body": "views/app-shell.ejs",
  "nav-home": "views/partials/mobile-capsule-nav.ejs",
  "nav-songbook": "views/partials/mobile-capsule-nav.ejs",
  "nav-mark": "views/partials/mobile-capsule-nav.ejs",
  "nav-plan": "views/partials/mobile-capsule-nav.ejs",
  "nav-hub": "views/partials/mobile-capsule-nav.ejs",
  "nav-admin": "views/partials/mobile-capsule-nav.ejs",
  "deity-card": "views/partials/deity-cards-grid.ejs",
  "bhajan-title": "views/submit-form.ejs",
  "bhajan-suggestion": "public/js/script.js",
  "singer-suggestion": "public/js/script.js",
  scale: "views/submit-form.ejs",
  "mark-review": "views/submit-form.ejs",
  "mark-confirm-dialog": "views/submit-form.ejs",
  "mark-confirm": "views/submit-form.ejs",
  "report-open": "views/bhajan-details.ejs",
  "report-dialog": "views/bhajan-details.ejs",
  "report-description": "views/bhajan-details.ejs",
  "report-submit": "views/bhajan-details.ejs",
  "report-ticket": "views/bhajan-details.ejs",
  "bhajan-details-link": "views/master-bank.ejs",
  "quick-lyrics-dialog": "views/master-bank.ejs"
};
