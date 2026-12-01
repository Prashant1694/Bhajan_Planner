/* Signing in or out (redesign R4.7; views/admin-handoff.ejs): what the old inline scripts did. In: the admin's name and
   role are kept for the app's frame. Out: they are forgotten, and the home page is asked for afresh. Either way the
   whole window goes on, even when the page sits in a frame. Only a page of this app's own is followed. */
(function () {
  "use strict";

  const body = document.body;
  const kind = body.getAttribute("data-handoff");
  try {
    if (kind === "in") {
      localStorage.setItem("bp_is_admin", "true");
      const name = body.getAttribute("data-name");
      const role = body.getAttribute("data-role");
      if (name) localStorage.setItem("bp_admin_name", name);
      if (role) localStorage.setItem("bp_admin_role", role);
    } else {
      localStorage.removeItem("bp_is_admin");
      localStorage.removeItem("bp_admin_name");
      localStorage.removeItem("bp_admin_role");
    }
  } catch (_) {
    /* storage may be off */
  }

  let target = body.getAttribute("data-target") || "/";
  if (!target.startsWith("/") || target.startsWith("//")) target = "/";
  if (kind !== "in") target = `/?logged_out=${Date.now()}`;
  if (window.top && window.top !== window.self) window.top.location.href = target;
  else window.location.href = target;
})();
