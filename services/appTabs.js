// The singers' app's four tabs (redesign R1), in one list for both places that show them: the app shell's tab bar
// (views/app-shell.ejs) and, on phones and tablets, the dock at the foot of the admin pages
// (views/partials/admin-dock.ejs; the user, 2026-12-01). Each tab: its page, its name, its icon (public/images/
// icons.svg) and the hook the browser checks find it by (tests/e2e/testids.js).
"use strict";

const APP_TABS = Object.freeze(
  [
    { key: "home", href: "/", label: "Home", icon: "home", testid: "nav-home" },
    { key: "bank", href: "/master-bank", label: "Songbook", icon: "book", testid: "nav-songbook" },
    { key: "plan", href: "/plan-view", label: "Live Plan", icon: "plan", testid: "nav-plan" },
    { key: "hub", href: "/singer/hub", label: "My Hub", icon: "user", testid: "nav-hub" }
  ].map((tab) => Object.freeze(tab))
);

module.exports = { APP_TABS };
