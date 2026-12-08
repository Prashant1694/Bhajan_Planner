/* The admins' Sessions page (redesign R4.3): the behaviour of views/admin-dashboard.ejs, with no inline handler.
   - A day of the calendar opens its sheet: what the day is for (a special session or a festival, with a few words),
     clearing it, and the session's console (/admin/date/:date). The change goes to /admin/permission.
   - "Copy a session" (also /admin?copy=true from the sidebar) opens the sheet whose form copies one date's lineup
     to another.
   Messages are the app's toasts (public/js/ui/ui.js). */
(function () {
  "use strict";

  const root = document.querySelector("[data-dashboard-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const $ = (id) => document.getElementById(id);
  const ui = () => window.BPUI || null;
  function say(text) {
    const u = ui();
    if (u && u.toast) u.toast(text);
    else window.alert(text);
  }
  function openSheet(dialog, from) {
    const u = ui();
    if (!dialog) return;
    if (u && u.openSheet) u.openSheet(dialog, from);
    else if (typeof dialog.showModal === "function") dialog.showModal();
  }
  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  // ---------------------------------------------------------------- a day
  let day = "";
  function openDay(cell) {
    day = cell.getAttribute("data-date") || "";
    if (!day) return;
    $("daySheetTitle").textContent = cell.getAttribute("data-label") || day;
    const kind = cell.getAttribute("data-perm") || "";
    $("daySheetNow").textContent =
      kind === "special" ? "Now: a Special Session." : kind === "festival" ? "Now: a Festival Session." : cell.getAttribute("data-count") > 0 ? "Now: a session with bhajans marked." : "Now: no session set.";
    $("permDescription").value = cell.getAttribute("data-desc") || "";
    $("daySheetOpen").setAttribute("href", "/admin/date/" + encodeURIComponent(day));
    $("daySheetClear").hidden = !kind;
    openSheet($("daySheet"), cell);
  }

  async function setKind(button) {
    const type = button.getAttribute("data-kind");
    const description = $("permDescription").value.trim();
    if (type !== "clear" && !description) {
      say("Say in a few words what the session is for.");
      $("permDescription").focus();
      return;
    }
    button.disabled = true;
    try {
      const res = await fetch("/admin/permission", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({ date: day, type, description })
      });
      if (res.status === 401) {
        window.location.href = "/admin-login";
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!data.success) throw new Error(data.error || "");
      window.location.reload();
    } catch (err) {
      say((err && err.message) || "The day could not be changed. Try again.");
      button.disabled = false;
    }
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el || !root.contains(el) || el.disabled) return;
    switch (el.getAttribute("data-action")) {
      case "dash-day":
        openDay(el);
        break;
      case "dash-kind":
        setKind(el);
        break;
      case "dash-copy":
        openSheet($("copySheet"), el);
        break;
      default:
        break;
    }
  });

  // The sidebar's "Copy a session" link comes here with ?copy=true.
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("copy") === "true") {
      openSheet($("copySheet"), null);
      params.delete("copy");
      const rest = params.toString();
      window.history.replaceState(window.history.state, "", window.location.pathname + (rest ? `?${rest}` : ""));
    }
  } catch (_) {}
})();
