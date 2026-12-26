// Stable hooks for the browser checks (redesign R0.7). The smoke test finds elements by data-testid, not by today's
// ids or classes, so the redesign can replace the markup: a rebuilt page keeps each id on the element that does the
// same job (the dock's Songbook tab keeps "nav-songbook", the new Mark sheet's confirm button keeps "mark-confirm").
// When a rebuilt page drops one on purpose (R1: the header's theme toggle and report button left), the smoke test
// changes with it. tests/testIds.test.js checks that each one is still where this list says.
// A deity card also carries data-state: "available", "taken" or "blocked".
module.exports = {
  "app-header": "views/app-shell.ejs",
  "live-pill": "views/app-shell.ejs",
  "live-pill-label": "views/app-shell.ejs",
  "header-notifications": "views/app-shell.ejs",
  "detail-sheet": "views/app-shell.ejs",
  // A bhajan's sheet music (or another PDF) inside the app, and its Back button (2026-12-26).
  "sheet-reader": "public/js/ui/sheet-reader.js",
  "sheet-back": "public/js/ui/sheet-reader.js",
  "detail-body": "views/app-shell.ejs",
  "now-playing": "views/app-shell.ejs",
  "now-playing-toggle": "views/app-shell.ejs",
  // The dock's tabs are built from one list in the template: their hooks are written as "<%= tab.testid %>" there.
  "nav-home": "services/appTabs.js",
  "nav-songbook": "services/appTabs.js",
  "nav-mark": "views/app-shell.ejs",
  "nav-plan": "services/appTabs.js",
  "nav-hub": "services/appTabs.js",
  // The app's tabs at the foot of the admin pages on phones (2026-12-01).
  "admin-dock": "views/partials/admin-dock.ejs",
  // The loading veil: over the whole screen, and over the page area in the app (R7.8).
  "veil": "views/partials/veil.ejs",
  "veil-scoped": "public/js/ui/veil.js",
  "nav-admin": "views/app-shell.ejs",
  "deity-card": "views/partials/deity-cards-grid.ejs",
  "bhajan-title": "views/submit-form.ejs",
  "bhajan-suggestion": "public/js/mark.js",
  "singer-suggestion": "public/js/mark.js",
  scale: "views/submit-form.ejs",
  // Mark in steps (R7.7): Next on the first two steps, the check (step 4, it took the review sheet's place), Mark it,
  // and the one-tap picks from the singer's songbook.
  "mark-next-1": "views/submit-form.ejs",
  "mark-next-2": "views/submit-form.ejs",
  "mark-review": "views/submit-form.ejs",
  "mark-check": "views/submit-form.ejs",
  "mark-confirm": "views/submit-form.ejs",
  "mark-pick": "views/submit-form.ejs",
  "mark-done": "views/submit-form.ejs",
  "report-open": "views/bhajan-details.ejs",
  "report-dialog": "views/bhajan-details.ejs",
  "report-description": "views/bhajan-details.ejs",
  "report-submit": "views/bhajan-details.ejs",
  "report-ticket": "views/bhajan-details.ejs",
  // A bhajan's recording (2026-12-02): the card, its play button, YouTube's player once tapped.
  "bhajan-recording": "views/bhajan-details.ejs",
  "bhajan-recording-play": "views/bhajan-details.ejs",
  "bhajan-recording-player": "public/js/bhajan-page.js",
  // The new bhajan page (R8): Sing, and the Sing view.
  "bhajan-sing": "views/bhajan-details.ejs",
  "sing-view": "views/bhajan-details.ejs",
  "bhajan-details-link": "views/partials/bank-row.ejs",
  "bank-mark": "views/partials/bank-row.ejs",
  "bank-more": "views/partials/bank-row.ejs",
  "bank-clear": "views/master-bank.ejs",
  "bank-save": "views/partials/bank-row.ejs",
  "bank-search": "views/master-bank.ejs",
  "bank-count": "views/master-bank.ejs",
  "bank-az": "views/master-bank.ejs",
  "tanpura-player": "views/partials/sd-tanpura.ejs",
  "tanpura-play": "views/partials/sd-tanpura.ejs",
  "hub-away": "views/singer-hub.ejs",
  "hub-about": "views/singer-hub.ejs",
  "about-sounds": "views/about.ejs",
  // The app shell's prompts (redesign R1.5).
  "prompt-install": "views/partials/shell-prompts.ejs",
  "prompt-reminders": "views/partials/shell-prompts.ejs",
  "prompt-whats-new": "views/partials/shell-prompts.ejs",
  "prompt-whats-new-ok": "views/partials/shell-prompts.ejs",
  // The language prompt (its buttons are reached inside it, by their value) and the language switch where it is
  // (multilingual module L1).
  "prompt-language": "views/partials/shell-prompts.ejs",
  "language-switch-rail": "views/app-shell.ejs",
  "language-switch-card": "views/singer-login.ejs",
  "language-switch-row": "views/singer-hub.ejs",
  "language-switch-sheet": "views/partials/notification-bell.ejs",
  // Larger text (release plan S7c): the switch's hook is written where it is included.
  "hub-text-size": "views/singer-hub.ejs",
  "text-size-row": "views/singer-hub.ejs",
  "text-size-sheet": "views/partials/notification-bell.ejs",
  "hub-language": "views/singer-hub.ejs",
  // A bhajan's words in Hindi or Gujarati script and the switch to the Roman letters (multilingual module L9).
  "bhajan-letters": "views/bhajan-details.ejs",
  "bhajan-script-title": "views/bhajan-details.ejs",
  "notifications-sheet": "views/partials/notification-bell.ejs",
  // The welcome screen (redesign R2.1).
  "signin-name": "views/singer-login.ejs",
  "signin-pad": "views/singer-login.ejs",
  "signin-alert": "views/singer-login.ejs",
  "signin-find": "views/singer-login.ejs",
  "signin-pin-reset": "views/singer-login.ejs",
  // Home (redesign R2.2).
  "home-session": "views/dashboard.ejs",
  "home-offering": "views/dashboard.ejs",
  "home-mark": "views/dashboard.ejs",
  "home-pill": "views/dashboard.ejs",
  "home-tanpura": "views/dashboard.ejs",
  // The ways to install the app from the browser (2026-12-26): Home's strip on a phone, the rail on a computer.
  "home-install": "views/dashboard.ejs",
  "rail-install": "views/app-shell.ejs",
  // The singer's own bhajan: withdraw or change it while marking is open (release plan S7b).
  "home-offer-actions": "views/dashboard.ejs",
  "home-countdown-closes": "views/dashboard.ejs",
  "hub-entry-actions": "views/singer-hub.ejs",
  "mark-replacing": "views/submit-form.ejs",
  // The Live Plan (redesign R2.4).
  "plan-live": "views/plan-view.ejs",
  // Offline (release plan S5): the line on a page opened from the phone.
  "offline-line": "public/js/app-shell-router.js",
  // Who is away, by name (2026-12-07): the session console's card and the Singers page's tag.
  "console-away": "views/admin-session-view.ejs",
  "singer-away": "views/singers.ejs",
  // Analytics (release plan S6).
  "admin-analytics": "views/analytics.ejs",
  "analytics-pdf": "views/analytics.ejs"
};
