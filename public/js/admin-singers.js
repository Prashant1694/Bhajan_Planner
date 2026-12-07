/* The singers for the admins (redesign R4.4): the behaviour of views/singers.ejs, the old page's logic with no inline
   handler.
   - The search and the chips (All, Gents, Ladies, No voice, PIN set, No PIN) show part of the list; a search for
     "pin" or "no pin" works as before.
   - Add a singer, import a list: sheets with plain forms. Edit a name or a voice: a sheet whose form goes to
     /api/admin/edit-singer/:id. Set or change a PIN (super admins): a sheet whose form goes to
     /api/admin/set-singer-pin/:id.
   - A singer with no voice gets one with a tap (/api/admin/singers/quick-gender); the row changes in place.
   - "Not singing these days" in the edit sheet, and the Inactive chip (release plan S8a).
   - Merge a singer, or a name sung that is not in the list, into a singer in the list (super admins; release plan
     S8c): a sheet whose form goes to /api/admin/singers/merge.
   Messages are the app's toasts (public/js/ui/ui.js). */
(function () {
  "use strict";

  const root = document.querySelector("[data-singers-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const $ = (id) => document.getElementById(id);
  const ui = () => window.BPUI || null;
  function say(text) {
    const u = ui();
    if (u && u.toast) u.toast(text);
    else window.alert(text);
  }
  function openSheet(id, from) {
    const dialog = $(id);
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

  // ---------------------------------------------------------------- showing part of the list
  let filter = "all";
  function apply() {
    const q = (($("singerSearchInput") || {}).value || "").trim().toLowerCase();
    const rows = Array.from(root.querySelectorAll("#singersTableBody > li[data-name]"));
    let shown = 0;
    rows.forEach((r) => {
      const name = r.getAttribute("data-name") || "";
      const gender = r.getAttribute("data-gender") || "";
      const voice = r.getAttribute("data-voice") || "unset";
      const pin = r.getAttribute("data-pin") === "yes";
      const inactive = r.getAttribute("data-active") === "no";
      const away = r.getAttribute("data-away") === "yes";
      const bySearch =
        !q ||
        name.includes(q) ||
        gender.includes(q) ||
        ((q === "pin" || q === "protected" || q === "password") && pin) ||
        ((q === "unset" || q === "not set" || q === "no pin" || q === "unprotected") && !pin);
      const byFilter =
        filter === "all" ||
        (filter === "gents" && voice === "gents") ||
        (filter === "ladies" && voice === "ladies") ||
        (filter === "unset" && voice === "unset") ||
        (filter === "pin" && pin) ||
        (filter === "nopin" && !pin) ||
        (filter === "inactive" && inactive) ||
        (filter === "away" && away);
      const hit = bySearch && byFilter;
      r.hidden = !hit;
      if (hit) shown++;
    });
    const count = $("singerCountDisplay");
    const word = rows.length === 1 ? "singer" : "singers";
    if (count) count.textContent = shown === rows.length ? `${rows.length} ${word}` : `${shown} of ${rows.length} ${word}`;
    const none = $("singersNoMatch");
    if (none) none.hidden = shown > 0 || !rows.length;
  }

  function setFilter(button) {
    filter = button.getAttribute("data-filter") || "all";
    root.querySelectorAll('[data-action="singer-filter"]').forEach((b) => {
      const on = b === button;
      b.classList.toggle("sd-chip--on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    apply();
  }

  // ---------------------------------------------------------------- one tap for a voice
  async function setVoice(button) {
    const id = Number(button.getAttribute("data-id")) || 0;
    const gender = button.getAttribute("data-gender") || "";
    const row = button.closest("li[data-name]");
    if (!id || !gender || !row) return;
    row.querySelectorAll('[data-action="singer-voice"]').forEach((b) => {
      b.disabled = true;
    });
    try {
      const res = await fetch("/api/admin/singers/quick-gender", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({ id, gender })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || "");
      const voice = /^f/i.test(gender) ? "ladies" : "gents";
      row.setAttribute("data-gender", gender.toLowerCase());
      row.setAttribute("data-voice", voice);
      const word = row.querySelector('[data-slot="voice"]');
      if (word) word.textContent = voice === "ladies" ? "Ladies" : "Gents";
      const avatar = row.querySelector(".sd-avatar");
      if (avatar) avatar.className = `sd-avatar sd-tone-${voice === "ladies" ? "devi" : "krishna"}`;
      const edit = row.querySelector('[data-action="singer-edit"]');
      if (edit) edit.setAttribute("data-gender", gender);
      const pick = row.querySelector('[data-slot="voice-pick"]');
      if (pick) pick.remove();
      say(`${voice === "ladies" ? "Ladies" : "Gents"}: saved.`);
      apply();
    } catch (err) {
      say((err && err.message) || "The voice could not be saved. Try again.");
      row.querySelectorAll('[data-action="singer-voice"]').forEach((b) => {
        b.disabled = false;
      });
    }
  }

  // ---------------------------------------------------------------- the sheets
  function openEdit(button) {
    const id = Number(button.getAttribute("data-id")) || 0;
    if (!id) return;
    $("editSingerForm").setAttribute("action", `/api/admin/edit-singer/${id}`);
    $("editSingerForm").setAttribute("data-id", String(id));
    $("editModalName").value = button.getAttribute("data-name") || "";
    $("editModalGender").value = button.getAttribute("data-gender") || "";
    const inactive = $("editModalInactive");
    if (inactive) inactive.checked = button.getAttribute("data-active") === "no";
    openSheet("editSingerSheet", button);
  }

  // The singer being edited (from the edit sheet), or a name sung that is not in the list (its row's button).
  function openMerge(button) {
    const form = $("mergeSingerForm");
    if (!form) return;
    let id = "";
    let name = button.getAttribute("data-name") || "";
    if (button.getAttribute("data-from-edit") === "1") {
      id = $("editSingerForm").getAttribute("data-id") || "";
      name = $("editModalName").value || "";
      const edit = $("editSingerSheet");
      if (edit && edit.open && typeof edit.close === "function") edit.close();
    }
    if (!id && !name) return;
    $("mergeFromId").value = id;
    $("mergeFromNameInput").value = id ? "" : name;
    $("mergeFromName").textContent = `“${name}” is the same person as the singer you choose below.`;
    const into = $("mergeInto");
    into.value = "";
    Array.from(into.options).forEach((option) => {
      option.disabled = Boolean(id) && option.value === id;
    });
    openSheet("mergeSingerSheet", button);
  }

  // Delete a singer (release plan S9): the sheet says what goes and offers "A former singer" in the lineups.
  function openDelete(button) {
    const id = Number(button.getAttribute("data-id")) || 0;
    const form = $("deleteSingerForm");
    if (!id || !form) return;
    form.setAttribute("action", `/api/admin/delete-singer/${id}`);
    $("deleteSingerName").textContent = button.getAttribute("data-name") || "";
    const anonymise = form.querySelector('input[name="anonymise"]');
    if (anonymise) anonymise.checked = false;
    openSheet("deleteSingerSheet", button);
  }

  function openPin(button) {
    const id = Number(button.getAttribute("data-id")) || 0;
    if (!id || !$("pinSingerForm")) return;
    const change = button.getAttribute("data-change") === "1";
    $("pinSingerForm").setAttribute("action", `/api/admin/set-singer-pin/${id}`);
    $("pinSheetTitle").textContent = change ? "Change the PIN" : "Set a PIN";
    $("pinModalSingerName").textContent = button.getAttribute("data-name") || "";
    $("pinSubmitBtn").textContent = change ? "Save the new PIN" : "Save the PIN";
    const input = $("pinInput");
    input.value = "";
    input.type = "password";
    const show = root.querySelector('[data-action="singer-pin-show"]');
    if (show) {
      show.textContent = "Show";
      show.setAttribute("aria-pressed", "false");
    }
    openSheet("pinSingerSheet", button);
    setTimeout(() => input.focus(), 80);
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el || !root.contains(el) || el.disabled) return;
    switch (el.getAttribute("data-action")) {
      case "singer-filter":
        setFilter(el);
        break;
      case "singer-clear": {
        const search = $("singerSearchInput");
        if (search) search.value = "";
        const all = root.querySelector('[data-action="singer-filter"][data-filter="all"]');
        if (all) setFilter(all);
        break;
      }
      case "singer-add":
        openSheet("addSingerSheet", el);
        break;
      case "singer-import":
        openSheet("importSheet", el);
        break;
      case "singer-edit":
        openEdit(el);
        break;
      case "singer-pin":
        openPin(el);
        break;
      case "singer-merge":
        openMerge(el);
        break;
      case "singer-delete":
        openDelete(el);
        break;
      case "singer-pin-show": {
        const input = $("pinInput");
        const shown = input.type === "text";
        input.type = shown ? "password" : "text";
        el.textContent = shown ? "Show" : "Hide";
        el.setAttribute("aria-pressed", shown ? "false" : "true");
        break;
      }
      case "singer-voice":
        setVoice(el);
        break;
      default:
        break;
    }
  });

  let timer = 0;
  const search = $("singerSearchInput");
  if (search) {
    search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(apply, 120);
    });
    // A name from the admin search (/admin/singers?search=…) opens the list filtered to it.
    if (search.value) apply();
  }
})();
