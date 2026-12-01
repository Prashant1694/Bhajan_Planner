/* The app shell's start-up (redesign R6.1, views/app-shell.ejs): what the shell's inline script did. It reads the
   page's start-up data (the JSON block #shellBoot), gives the router window.__SHELL_BOOT__, and stores on this device
   who is signed in (the singer's id, name and voice; an admin's name and role), or forgets them. Loaded right after
   the data block and before every other script, which may read them. */
(function () {
  "use strict";

  let boot = {};
  try {
    const el = document.getElementById("shellBoot");
    boot = el ? JSON.parse(el.textContent || "{}") : {};
  } catch (_) {
    boot = {};
  }
  window.__SHELL_BOOT__ = {
    initialTab: boot.initialTab,
    initialRoute: boot.initialRoute,
    hasSinger: Boolean(boot.hasSinger),
    hasAdmin: Boolean(boot.hasAdmin)
  };

  try {
    if (boot.singer) {
      localStorage.setItem("bp_singer_id", String(boot.singer.id));
      localStorage.setItem("bp_singer_name", boot.singer.name || "");
      localStorage.setItem("bp_singer_gender", boot.singer.gender || "");
      localStorage.setItem("bp_singer_login_time", String(Date.now()));
    } else {
      localStorage.removeItem("bp_singer_id");
      localStorage.removeItem("bp_singer_name");
      localStorage.removeItem("bp_singer_gender");
    }
    if (boot.admin) {
      localStorage.setItem("bp_is_admin", "true");
      localStorage.setItem("bp_admin_name", boot.admin.name || "Admin");
      localStorage.setItem("bp_admin_role", boot.admin.role || "admin");
    } else {
      localStorage.removeItem("bp_is_admin");
      localStorage.removeItem("bp_admin_name");
      localStorage.removeItem("bp_admin_role");
    }
  } catch (_) {
    /* storage may be off */
  }
})();
