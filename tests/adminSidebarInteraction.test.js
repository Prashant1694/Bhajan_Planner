// The admin frame's sidebar (redesign R4.1; it replaced the old sidebar and its pin / hover rail): a drawer up to a
// tablet's width, foldable to a rail of icons on a desktop (the old choice carries over), no inline handlers.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const sidebar = fs.readFileSync(path.join(root, "views/partials/sidebar.ejs"), "utf8");
const topbar = fs.readFileSync(path.join(root, "views/partials/topbar.ejs"), "utf8");
const layout = fs.readFileSync(path.join(root, "views/layouts/main.ejs"), "utf8");
const styles = fs.readFileSync(path.join(root, "public/css/sandhya/pages/admin.css"), "utf8");
const shell = fs.readFileSync(path.join(root, "public/js/ui/admin-shell.js"), "utf8");
const script = fs.readFileSync(path.join(root, "public/js/script.js"), "utf8");

test("R4.1: the sidebar and the top bar have no inline handlers; their buttons say what they do", () => {
  for (const [name, src] of [["sidebar", sidebar], ["topbar", topbar]]) {
    assert.doesNotMatch(src, /\son[a-z]+=/, `${name}: no inline handlers`);
    assert.doesNotMatch(src, /\sstyle="/, `${name}: no inline styles`);
  }
  assert.match(sidebar, /<button type="button" class="sd-admin-side__fold" data-action="admin-side-fold" aria-pressed="false" title="Fold the sidebar">/);
  assert.match(sidebar, /data-action="admin-side-close"><%- icon\("x", \{ label: "Close the menu" \}\) %>/);
  assert.match(topbar, /data-action="admin-side-open" aria-controls="adminSide" aria-expanded="false"><%- icon\("menu", \{ label: "Open the menu" \}\) %>/);
  assert.match(layout, /<div class="sd-chrome sd-admin__scrim" id="adminScrim" data-action="admin-side-close" hidden><\/div>/);
  assert.doesNotMatch(layout, /window\.toggleAdminSidebar|closeMobileSidebar|mobile-capsule-nav/, "the old frame's inline script and capsule are gone");
  assert.doesNotMatch(script, /bindAdminSidebar|toggleAdminSidebar/, "the old sidebar's code is gone from script.js");
});

test("R4.1: up to a tablet the sidebar is a drawer: the page behind is inert, Esc and a link close it, focus returns", () => {
  assert.match(styles, /@media \(max-width: 1024px\) \{\s*\.sd-admin-side \{\s*position: fixed;/);
  assert.match(styles, /\.sd-admin-open \.sd-admin-side \{\s*transform: none;\s*visibility: visible;/);
  assert.match(shell, /if \(page\) page\.inert = true;/);
  assert.match(shell, /if \(e\.key === "Escape" && isOpen\(\)\)/);
  assert.match(shell, /closest\("#adminSide a\[href\]"\)/);
  assert.match(shell, /opener && typeof opener\.focus === "function"\) opener\.focus\(\)/);
  assert.match(shell, /e\.key === "Tab" && isOpen\(\)/, "Tab stays in the open drawer");
});

test("R4.1: on a desktop the sidebar folds to a rail that opens while hovered or focused; the old choice carries over", () => {
  assert.match(shell, /const MODE_KEY = "admin_sidebar_mode";/);
  assert.match(shell, /if \(mode\) return mode === "hover";\s*return localStorage\.getItem\("admin_sidebar_collapsed"\) === "true";/);
  assert.match(shell, /localStorage\.setItem\(MODE_KEY, folded \? "hover" : "pinned"\)/);
  assert.match(shell, /button\.setAttribute\("aria-pressed", folded \? "true" : "false"\)/);
  assert.match(styles, /@media \(min-width: 1025px\) \{\s*\.sd-admin-folded \.sd-admin-side \{/);
  assert.match(styles, /\.sd-admin-folded \.sd-admin-side:hover,\s*\.sd-admin-folded \.sd-admin-side:focus-within \{\s*width: 272px;/);
  // Folded, the words are hidden from sight only: every link keeps its name for screen readers.
  assert.match(styles, /:not\(:hover\):not\(:focus-within\) \.sd-admin-side__label \{\s*position: absolute;\s*width: 1px;/);
});

test("R4.1: Ctrl+K goes to the search; signing out forgets the admin's name on this device", () => {
  assert.match(shell, /\(e\.ctrlKey \|\| e\.metaKey\) && !e\.altKey && \(e\.key === "k" \|\| e\.key === "K"\)/);
  assert.match(shell, /getElementById\("adminSearchInput"\)/);
  assert.match(shell, /matches\("\[data-admin-signout\]"\)[\s\S]*localStorage\.removeItem\("bp_is_admin"\)/);
  assert.match(sidebar, /<form class="sd-admin-side__signout" method="POST" action="\/logout" target="_top" data-admin-signout>/);
});

test("R4.1: the Live Studio still fills the window: the new frame steps aside there", () => {
  assert.match(styles, /\.admin-layout:has\(\.ls-studio-wrap\) > \.sd-admin-side,/);
  assert.match(styles, /\.sd-admin__main:has\(\.ls-studio-wrap\) > \.sd-admin-top \{\s*display: none;/);
});
