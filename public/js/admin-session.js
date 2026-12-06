/* The session console (redesign R4.2): the behaviour of views/admin-session-view.ejs, the old page's logic in plain
   words, with no inline handler: every control has a data-action, delegated from the page.
   - The lineup: drag a row by its handle, use its arrows, or its number (a sheet asks for the place); a bar then
     offers to save the new order (/api/admin/reorder) or discard it. "Deity order" puts it in the usual order of
     deities. The search and the Gents / Ladies chips show part of it.
   - Lock or open marking (/api/admin/toggle-lock); the lineup's text to share; a past session's lineup to copy.
   - The recording: a file from the recordings store or a web address, shown to everyone or not
     (/admin/api/sessions/:date/audio), and where each bhajan starts (…/audio/timestamps), with a player to find them.
   Messages are the app's toasts and questions its confirm sheet (public/js/ui/ui.js). */
(function () {
  "use strict";

  const root = document.querySelector("[data-console-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const $ = (id) => document.getElementById(id);
  let data = {};
  try {
    data = JSON.parse(($("consoleData") || {}).textContent || "{}");
  } catch (_) {
    data = {};
  }
  const sessionDate = String(data.date || "");
  let lineup = Array.isArray(data.lineup) ? data.lineup : [];
  let audio = data.audio || null;

  const ui = () => window.BPUI || null;
  function say(text) {
    const u = ui();
    if (u && u.toast) u.toast(text);
    else window.alert(text);
  }
  // ask("Remove it?", true), or ask({ title, message, confirmText }) for a question with its own words.
  async function ask(question, destructive) {
    const opts = typeof question === "string" ? { message: question } : question;
    const u = ui();
    if (u && u.confirm) return u.confirm({ ...opts, isDestructive: Boolean(destructive) });
    return window.confirm(opts.message);
  }
  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }
  function send(url, method, body) {
    const headers = { Accept: "application/json", "X-CSRF-Token": csrfToken() };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return fetch(url, { method, credentials: "same-origin", headers, body: body === undefined ? undefined : JSON.stringify(body) }).then((res) =>
      res.json().catch(() => ({ success: false }))
    );
  }
  function openSheet(id, from) {
    const dialog = $(id);
    const u = ui();
    if (!dialog) return;
    if (u && u.openSheet) u.openSheet(dialog, from);
    else if (typeof dialog.showModal === "function") dialog.showModal();
  }
  function closeSheet(id) {
    const dialog = $(id);
    const u = ui();
    if (!dialog) return;
    if (u && u.closeSheet) u.closeSheet(dialog);
    else if (dialog.open && typeof dialog.close === "function") dialog.close();
  }

  // ---------------------------------------------------------------- the lineup's order
  const body = $("sortable-body");
  const rows = () => (body ? Array.from(body.querySelectorAll(".sd-console__row")) : []);
  const initialOrder = rows().map((r) => r.getAttribute("data-id"));

  // A changed order not saved yet: leaving the page asks first (release plan S3.1: it was lost without a word).
  let orderChanged = false;
  let leaving = false; // the page reloads itself after a save, a discard or a lock
  window.addEventListener("beforeunload", (e) => {
    if (!orderChanged || leaving) return;
    e.preventDefault();
    e.returnValue = "";
  });
  function reloadPage() {
    leaving = true;
    window.location.reload();
  }

  function syncOrder() {
    const list = rows();
    list.forEach((row, i) => {
      const num = row.querySelector(".row-index");
      if (num) num.textContent = String(i + 1);
      const up = row.querySelector('[data-action="console-up"]');
      const down = row.querySelector('[data-action="console-down"]');
      if (up) up.disabled = i === 0;
      if (down) down.disabled = i === list.length - 1;
    });
    const changed = list.some((r, i) => r.getAttribute("data-id") !== initialOrder[i]);
    orderChanged = changed;
    const bar = $("sequencerSaveBar");
    if (bar) bar.hidden = !changed;
  }

  function move(row, direction) {
    if (!row || !body) return;
    if (direction === "up" && row.previousElementSibling) body.insertBefore(row, row.previousElementSibling);
    else if (direction === "down" && row.nextElementSibling) body.insertBefore(row.nextElementSibling, row);
    syncOrder();
    const button = row.querySelector(`[data-action="console-${direction}"]`);
    if (button && !button.disabled) button.focus();
    else {
      const num = row.querySelector('[data-action="console-move-to"]');
      if (num) num.focus();
    }
  }

  function moveTo(row, place) {
    const list = rows();
    const from = list.indexOf(row);
    const to = Math.max(0, Math.min(list.length - 1, place - 1));
    if (from < 0 || from === to) return;
    const target = list[to];
    body.insertBefore(row, to < from ? target : target.nextSibling);
    syncOrder();
  }

  let movingRow = null;
  function askPlace(row, opener) {
    movingRow = row;
    const list = rows();
    const title = row.querySelector(".sd-console__title");
    $("moveWhat").textContent = title ? `“${title.textContent.trim()}”, now at place ${list.indexOf(row) + 1}.` : "";
    $("moveMax").textContent = String(list.length);
    const input = $("movePlace");
    input.max = String(list.length);
    input.value = String(list.indexOf(row) + 1);
    openSheet("moveSheet", opener);
    setTimeout(() => {
      input.focus();
      input.select();
    }, 60);
  }

  const moveForm = $("moveForm");
  if (moveForm) {
    moveForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const place = parseInt($("movePlace").value, 10);
      closeSheet("moveSheet");
      if (movingRow && place >= 1) {
        moveTo(movingRow, place);
        const num = movingRow.querySelector('[data-action="console-move-to"]');
        if (num) num.focus();
      }
      movingRow = null;
    });
  }

  // Drag and drop (a mouse or a pen; on a touch screen the arrows and the number do it).
  let dragged = null;
  if (body) {
    body.addEventListener("dragstart", (e) => {
      dragged = e.target.closest ? e.target.closest(".sd-console__row") : null;
      if (!dragged) return;
      e.dataTransfer.effectAllowed = "move";
      try {
        e.dataTransfer.setData("text/plain", dragged.getAttribute("data-id") || "");
      } catch (_) {}
      dragged.classList.add("is-dragging");
    });
    body.addEventListener("dragover", (e) => {
      if (!dragged) return;
      e.preventDefault();
      const over = e.target.closest ? e.target.closest(".sd-console__row") : null;
      if (!over || over === dragged || over.parentNode !== body) return;
      const rect = over.getBoundingClientRect();
      const after = (e.clientY - rect.top) / (rect.bottom - rect.top) > 0.5;
      body.insertBefore(dragged, after ? over.nextSibling : over);
    });
    body.addEventListener("drop", (e) => e.preventDefault());
    body.addEventListener("dragend", () => {
      if (dragged) dragged.classList.remove("is-dragging");
      dragged = null;
      syncOrder();
    });
  }

  async function saveOrder(button) {
    const order = rows().map((row, i) => ({ id: parseInt(row.getAttribute("data-id"), 10), order: i + 1 }));
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const res = await send("/api/admin/reorder", "POST", { orderData: order });
      if (!res.success) throw new Error(res.error || "");
      reloadPage();
    } catch (err) {
      say((err && err.message) || "The order could not be saved. Try again.");
      button.disabled = false;
      button.textContent = "Save the order";
    }
  }

  // The usual order of deities (the same order the server uses for a new session).
  const DEITY_ORDER = ["ganesha", "guru", "mata", "sarvadharma", "sai", "shiva", "krishna", "rama", "narayana", "vitthala", "hanuman"];
  function deityKey(d) {
    let v = String(d || "").toLowerCase().trim();
    if (!v) return 99;
    if (v === "vittala" || v === "vithala") v = "vitthala";
    if (v === "anjaneya" || v === "maruti") v = "hanuman";
    const i = DEITY_ORDER.indexOf(v);
    return i === -1 ? 50 : i;
  }
  function deityOrder() {
    const sorted = rows().sort((a, b) => {
      const d = deityKey(a.getAttribute("data-deity")) - deityKey(b.getAttribute("data-deity"));
      return d || (a.getAttribute("data-singer") || "").localeCompare(b.getAttribute("data-singer") || "");
    });
    sorted.forEach((r) => body.appendChild(r));
    syncOrder();
  }

  // ---------------------------------------------------------------- showing part of it
  let voice = "";
  function filter() {
    const q = (($("sequencerSearch") || {}).value || "").trim().toLowerCase();
    let shown = 0;
    const all = rows();
    all.forEach((r) => {
      const words = ["data-title", "data-singer", "data-partner", "data-deity", "data-scale"].map((a) => r.getAttribute(a) || "");
      const hit = (!q || words.some((w) => w.includes(q))) && (!voice || r.getAttribute("data-voice") === voice);
      r.hidden = !hit;
      if (hit) shown++;
    });
    const filtering = Boolean(q || voice);
    const count = $("sequencerCountDisplay");
    if (count) {
      count.textContent = filtering
        ? `${shown} of ${all.length} shown. Show them all to change the order.`
        : "Move a row with its arrows or its number, or drag it by its handle.";
    }
    // Moving rows while some are hidden would scramble the order unseen: only the whole lineup can be ordered.
    root.classList.toggle("is-filtered", filtering);
    all.forEach((r) => {
      r.draggable = !filtering;
      r.querySelectorAll('[data-action="console-up"], [data-action="console-down"], [data-action="console-move-to"]').forEach((b) => {
        b.disabled = filtering;
      });
    });
    if (!filtering) syncOrder(); // (the first row's Up and the last row's Down go off again)
    const none = $("sequencerNoMatch");
    if (none) none.hidden = !(filtering && shown === 0);
  }

  function setVoice(button) {
    voice = button.getAttribute("data-voice") || "";
    root.querySelectorAll('[data-action="console-voice"]').forEach((b) => {
      const on = b === button;
      b.classList.toggle("sd-chip--on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    filter();
  }

  // ---------------------------------------------------------------- lock, share, copy
  // Locking an upcoming session tells every singer the lineup is ready (a push, once per date): it asks first
  // (release plan S3.1). A changed order is saved or discarded first, so the lineup they get is the one shown.
  async function toggleLock(button) {
    const badge = $("sessionLockBadge");
    const locked = badge && badge.getAttribute("data-locked") === "1";
    if (orderChanged) {
      say("Save or discard the new order first.");
      return;
    }
    if (!locked && data.upcoming) {
      const ok = await ask({
        title: "Lock marking?",
        message:
          "Singers can no longer mark or change a bhajan for this session, and everyone with reminders on is told the lineup is ready.",
        confirmText: "Lock and tell everyone"
      });
      if (!ok) return;
    }
    button.disabled = true;
    try {
      const res = await send("/api/admin/toggle-lock", "POST", { date: sessionDate, is_locked: !locked });
      if (!res.success) throw new Error(res.error || "");
      reloadPage();
    } catch (err) {
      say((err && err.message) || "Marking could not be changed. Try again.");
      button.disabled = false;
    }
  }

  function copyShare(button) {
    const box = $("whatsappShareBox");
    if (!box) return;
    const done = () => {
      const label = button.querySelector("span");
      if (!label) return;
      label.textContent = "Copied";
      setTimeout(() => {
        label.textContent = "Copy the text";
      }, 1800);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(box.value || "").then(done, () => {
        box.focus();
        box.select();
      });
    } else {
      box.focus();
      box.select();
      try {
        document.execCommand("copy");
        done();
      } catch (_) {}
    }
  }

  // ---------------------------------------------------------------- the recording
  function mmss(seconds) {
    if (isNaN(seconds) || seconds < 0) return "00:00";
    const s = Math.floor(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }
  function seconds(text) {
    if (!text) return 0;
    if (typeof text === "number") return Math.floor(text);
    const parts = String(text).trim().split(":").map(Number);
    if (parts.some(isNaN)) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
  }

  function setStatus(text, tone) {
    const badge = $("audioStatusBadge");
    if (!badge) return;
    badge.textContent = text;
    badge.className = "sd-status" + (tone ? ` sd-status--${tone}` : "");
  }

  function audioTag() {
    const tag = $("sessionAudioTag");
    if (!tag) return;
    const linked = Boolean(audio && audio.audio_url);
    tag.hidden = !linked;
    if (linked) {
      const n = (audio.timestamps && audio.timestamps.length) || 0;
      $("sessionAudioTagText").textContent = n ? `Recording · ${n} ${n === 1 ? "bhajan" : "bhajans"} marked` : "Recording linked";
    }
  }

  function preview(url) {
    const player = $("adminAudioPreview");
    const wrap = $("adminAudioPlayerWrap");
    if (!player || !wrap) return;
    if (url) {
      if (player.getAttribute("src") !== url) {
        player.src = url;
        try {
          player.load();
        } catch (_) {}
      }
      wrap.hidden = false;
    } else {
      player.removeAttribute("src");
      try {
        player.load();
      } catch (_) {}
      wrap.hidden = true;
    }
  }

  function fillAudio(a) {
    const error = $("adminAudioErrorNotice");
    if (error) error.hidden = true;
    const linked = Boolean(a && a.audio_url);
    setStatus(linked ? (a.storage_key ? "Linked from the store" : "Linked by its address") : "Not linked", linked ? "published" : "");
    $("audioTitleInput").value = (a && a.title) || `Session Recording – ${sessionDate}`;
    $("audioUrlInput").value = (a && a.audio_url) || "";
    $("audioIsPublished").checked = !a || a.is_published !== false;
    $("btnUnlinkAudio").hidden = !linked;
    preview(linked ? a.audio_url : "");
  }

  async function loadAudio() {
    try {
      const res = await fetch(`/admin/api/sessions/${encodeURIComponent(sessionDate)}/audio`, { credentials: "same-origin", headers: { Accept: "application/json" } });
      const d = await res.json();
      if (!d.success) return;
      if (Array.isArray(d.scheduledBhajans)) lineup = d.scheduledBhajans;
      audio = d.audio;
      fillAudio(audio);
      renderStamps((audio && audio.timestamps) || []);
      audioTag();
    } catch (_) {}
  }

  async function loadFiles(again) {
    const select = $("audioR2Select");
    const help = $("r2StatusHelp");
    if (!select || !help) return;
    if (again) help.textContent = "Looking in the recordings store…";
    try {
      const res = await fetch("/admin/api/cloudflare/audio-files", { credentials: "same-origin", headers: { Accept: "application/json" } });
      const d = await res.json();
      select.replaceChildren(new Option("Choose a file", ""));
      const files = d.configured && Array.isArray(d.files) ? d.files : [];
      files.forEach((f) => {
        const name = f.name || f.filename || f.key || "Recording";
        const size = f.size_formatted || (f.sizeBytes ? `${(f.sizeBytes / (1024 * 1024)).toFixed(1)} MB` : "");
        const opt = new Option(size ? `${name} (${size})` : name, f.key || "");
        opt.dataset.url = f.url || f.publicUrl || "";
        opt.dataset.name = name;
        if (audio && audio.storage_key === f.key) opt.selected = true;
        select.appendChild(opt);
      });
      help.textContent = files.length
        ? `${files.length} ${files.length === 1 ? "recording" : "recordings"} in the store.`
        : d.message || "The recordings store is not set up: a web address works too.";
    } catch (_) {
      help.textContent = "The recordings store could not be reached.";
    }
  }

  function pickFile(select) {
    const opt = select.options[select.selectedIndex];
    if (!opt || !opt.value) return;
    const url = opt.dataset.url || "";
    if (url) $("audioUrlInput").value = url;
    const title = $("audioTitleInput");
    if (!title.value || title.value.startsWith("Session Recording –")) title.value = opt.dataset.name || `Session Recording – ${sessionDate}`;
    if (url) {
      setStatus("Chosen: press Save", "open");
      preview(url);
    }
  }

  function typedAddress(value) {
    const url = String(value || "").trim();
    if (url && /^(https?:\/\/|\/)/.test(url)) {
      setStatus("Address typed: press Save", "open");
      preview(url);
    } else if (!url && !(audio && audio.audio_url)) {
      setStatus("Not linked", "");
      preview("");
    }
  }

  async function saveAudio(button) {
    const url = $("audioUrlInput").value.trim();
    const key = ($("audioR2Select") || {}).value || "";
    const title = $("audioTitleInput").value.trim() || `Session Recording – ${sessionDate}`;
    const shown = $("audioIsPublished").checked;
    const player = $("adminAudioPreview");
    const duration = player && player.duration && !isNaN(player.duration) ? Math.floor(player.duration) : 0;
    if (!url && !key) {
      say("Choose a file from the store, or type the recording's web address.");
      return;
    }
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const res = await send(`/admin/api/sessions/${encodeURIComponent(sessionDate)}/audio`, "POST", {
        audio_url: url,
        storage_key: key || null,
        title,
        duration_seconds: duration,
        is_published: shown
      });
      if (!res.success) throw new Error(res.error || "");
      audio = res.audio;
      fillAudio(audio);
      audioTag();
      say(audio && audio.is_published ? "Saved; everyone was told the recording is here." : "Saved.");
    } catch (err) {
      say((err && err.message) || "The recording could not be saved. Try again.");
    } finally {
      button.disabled = false;
      button.textContent = "Save the recording";
    }
  }

  async function unlinkAudio(button) {
    if (!(await ask("Remove the recording and every bhajan's start? Listeners will no longer hear this session.", true))) return;
    button.disabled = true;
    try {
      const res = await send(`/admin/api/sessions/${encodeURIComponent(sessionDate)}/audio`, "DELETE");
      if (!res.success) throw new Error(res.error || "");
      audio = null;
      fillAudio(null);
      renderStamps([]);
      audioTag();
      say("The recording was removed.");
    } catch (err) {
      say((err && err.message) || "The recording could not be removed. Try again.");
    } finally {
      button.disabled = false;
    }
  }

  const player = $("adminAudioPreview");
  if (player) {
    player.addEventListener("timeupdate", () => {
      const at = $("adminPlayerTimeDisplay");
      if (at) at.textContent = mmss(player.currentTime);
    });
    player.addEventListener("error", () => {
      const notice = $("adminAudioErrorNotice");
      if (!notice || !player.getAttribute("src")) return;
      const code = player.error ? player.error.code : 0;
      notice.textContent =
        code === 2
          ? "The recording stopped coming: check the connection."
          : code === 3
            ? "The recording's file could not be read (an unknown format?)."
            : code === 4
              ? "The recording could not be opened: check its address, and that the store lets everyone read it."
              : "The recording could not be played.";
      notice.hidden = false;
    });
    player.addEventListener("canplay", () => {
      const notice = $("adminAudioErrorNotice");
      if (notice) notice.hidden = true;
    });
  }

  // ---------------------------------------------------------------- each bhajan's start
  const isAarti = (title, deity) => /aart?hi|aarti/i.test(String(title || "")) || /^aart?hi$|^aarti$/i.test(String(deity || ""));
  const AARTI = { submission_id: null, bhajan_title: "Aarthi", singer_name: "All Devotees", deity: "Aarthi", start_seconds: 0 };

  function renumber() {
    const tbody = $("timestampsTableBody");
    const list = tbody ? tbody.querySelectorAll("tr") : [];
    list.forEach((r, i) => {
      const cell = r.querySelector(".ts-row-num");
      if (cell) cell.textContent = String(i + 1);
    });
    const empty = $("noTimestampsPrompt");
    if (empty) empty.hidden = list.length > 0;
  }

  function addStamp(t) {
    const tbody = $("timestampsTableBody");
    const template = $("stampRowTemplate");
    if (!tbody || !template) return;
    const row = template.content.firstElementChild.cloneNode(true);
    const n = tbody.children.length + 1;
    const uid = `ts${Date.now().toString(36)}${n}`;
    // Each field gets its own label (screen readers), linked by id.
    [
      ["pick-label", ".ts-bhajan-select"],
      ["title-label", ".ts-bhajan-title"],
      ["singer-label", ".ts-singer-name"],
      ["start-label", ".ts-start-time"]
    ].forEach(([slot, sel], i) => {
      const field = row.querySelector(sel);
      const label = row.querySelector(`[data-slot="${slot}"]`);
      field.id = `${uid}-${i}`;
      label.setAttribute("for", field.id);
      label.textContent = `${label.textContent} (row ${n})`;
    });
    const title = t.bhajan_title || "";
    const subId = t.submission_id || "";
    const select = row.querySelector(".ts-bhajan-select");
    select.appendChild(new Option("Choose from the lineup, or type below", ""));
    lineup.forEach((b) => {
      const opt = new Option(`${b.title} (${b.singer_name || "no singer"})`, String(b.id));
      opt.dataset.title = b.title || "";
      opt.dataset.singer = b.singer_name || "";
      opt.dataset.deity = b.deity || "";
      if ((subId && String(b.id) === String(subId)) || (title && String(b.title || "").trim().toLowerCase() === title.trim().toLowerCase())) opt.selected = true;
      select.appendChild(opt);
    });
    const aarti = new Option("Aarthi", "AARTI");
    aarti.dataset.title = "Aarthi";
    aarti.dataset.singer = "All Devotees";
    aarti.dataset.deity = "Aarthi";
    if (!subId && isAarti(title, t.deity)) aarti.selected = true;
    select.appendChild(aarti);
    row.querySelector(".ts-row-num").textContent = String(n);
    row.querySelector(".ts-bhajan-title").value = title;
    row.querySelector(".ts-singer-name").value = t.singer_name || "";
    row.querySelector(".ts-submission-id").value = subId ? String(subId) : "";
    row.querySelector(".ts-deity").value = t.deity || "";
    row.querySelector(".ts-start-time").value = t.start_formatted || mmss(t.start_seconds != null ? t.start_seconds : 0);
    tbody.appendChild(row);
    renumber();
    return row;
  }

  function renderStamps(list) {
    const tbody = $("timestampsTableBody");
    if (!tbody) return;
    tbody.replaceChildren();
    const items = Array.isArray(list) ? list.slice() : [];
    // Aarthi closes every session: a list without it gets it at the end.
    if (items.length && !items.some((t) => isAarti(t.bhajan_title, t.deity))) items.push(AARTI);
    items.forEach((t) => addStamp(t));
    renumber();
  }

  function pickStamp(select) {
    const opt = select.options[select.selectedIndex];
    const row = select.closest("tr");
    if (!row || !opt || !opt.value) return;
    row.querySelector(".ts-bhajan-title").value = opt.dataset.title || "";
    row.querySelector(".ts-singer-name").value = opt.dataset.singer || "";
    row.querySelector(".ts-submission-id").value = opt.value === "AARTI" ? "" : opt.value;
    row.querySelector(".ts-deity").value = opt.dataset.deity || "";
  }

  async function fillFromLineup() {
    if (!lineup.length) {
      say("No bhajans are marked for this session.");
      return;
    }
    const tbody = $("timestampsTableBody");
    if (tbody.children.length && !(await ask("Put the session's lineup in place of these rows?"))) return;
    renderStamps(lineup.map((b) => ({ submission_id: b.id, bhajan_title: b.title, singer_name: b.singer_name || "", deity: b.deity || "", start_seconds: 0 })));
  }

  async function saveStamps(button) {
    const list = Array.from(document.querySelectorAll("#timestampsTableBody tr"));
    if (!list.length) {
      say("Add at least one bhajan's start first.");
      return;
    }
    if (!audio || !audio.id) {
      say("Save the recording first, then its starts.");
      return;
    }
    const payload = [];
    list.forEach((r, i) => {
      const title = r.querySelector(".ts-bhajan-title").value.trim();
      const singer = r.querySelector(".ts-singer-name").value.trim();
      const subId = r.querySelector(".ts-submission-id").value.trim();
      if (!title || !singer) return;
      payload.push({
        submission_id: subId ? parseInt(subId, 10) : null,
        bhajan_title: title,
        singer_name: singer,
        deity: r.querySelector(".ts-deity").value.trim() || null,
        start_seconds: seconds(r.querySelector(".ts-start-time").value.trim()),
        order_index: i
      });
    });
    if (!payload.length) {
      say("Each row needs a bhajan and a singer.");
      return;
    }
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const res = await send(`/admin/api/sessions/${encodeURIComponent(sessionDate)}/audio/timestamps`, "POST", { timestamps: payload });
      if (!res.success) throw new Error(res.error || "");
      if (audio) audio.timestamps = res.timestamps;
      audioTag();
      closeSheet("sessionAudioModal");
      say(`${res.count} ${res.count === 1 ? "start" : "starts"} saved.`);
    } catch (err) {
      say((err && err.message) || "The starts could not be saved. Try again.");
    } finally {
      button.disabled = false;
      button.textContent = "Save the starts";
    }
  }

  function openAudio(opener) {
    fillAudio(audio);
    renderStamps((audio && audio.timestamps) || []);
    openSheet("sessionAudioModal", opener);
    loadAudio();
    loadFiles(false);
  }

  const audioSheet = $("sessionAudioModal");
  if (audioSheet) {
    audioSheet.addEventListener("close", () => {
      if (player) player.pause();
    });
  }

  // ---------------------------------------------------------------- one listener for every control
  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el || !root.contains(el) || el.disabled) return;
    const row = el.closest(".sd-console__row");
    const stamp = el.closest("tr");
    switch (el.getAttribute("data-action")) {
      case "console-up":
        move(row, "up");
        break;
      case "console-down":
        move(row, "down");
        break;
      case "console-move-to":
        if (row) askPlace(row, el);
        break;
      case "console-save":
        saveOrder(el);
        break;
      case "console-discard":
        ask("Put the lineup back in its saved order?", true).then((ok) => {
          if (ok) reloadPage();
        });
        break;
      case "console-deity-order":
        deityOrder();
        break;
      case "console-voice":
        setVoice(el);
        break;
      case "console-clear": {
        const search = $("sequencerSearch");
        if (search) search.value = "";
        const all = root.querySelector('[data-action="console-voice"][data-voice=""]');
        if (all) setVoice(all);
        else filter();
        break;
      }
      case "console-lock":
        toggleLock(el);
        break;
      case "console-share":
        openSheet("shareModal", el);
        break;
      case "console-share-copy":
        copyShare(el);
        break;
      case "console-copy":
        openSheet("copyModal", el);
        break;
      case "console-cancel":
        openSheet("cancelSheet", el);
        break;
      case "console-audio":
        openAudio(el);
        break;
      case "audio-refresh":
        loadFiles(true);
        break;
      case "audio-save":
        saveAudio(el);
        break;
      case "audio-unlink":
        unlinkAudio(el);
        break;
      case "ts-add":
        addStamp({ bhajan_title: "", singer_name: "", submission_id: null, deity: "", start_seconds: 0 });
        break;
      case "ts-autofill":
        fillFromLineup();
        break;
      case "ts-save":
        saveStamps(el);
        break;
      case "ts-capture":
        if (stamp && player && !isNaN(player.currentTime) && player.getAttribute("src")) {
          stamp.querySelector(".ts-start-time").value = mmss(player.currentTime);
        } else {
          say("Play the recording first, then take its time.");
        }
        break;
      case "ts-play":
        if (stamp && player && player.getAttribute("src")) {
          player.currentTime = seconds(stamp.querySelector(".ts-start-time").value);
          player.play().catch(() => {});
        } else {
          say("Link or choose the recording first.");
        }
        break;
      case "ts-delete":
        if (stamp) {
          stamp.remove();
          renumber();
        }
        break;
      default:
        break;
    }
  });

  root.addEventListener("change", (e) => {
    if (e.target.id === "audioR2Select") pickFile(e.target);
    else if (e.target.classList && e.target.classList.contains("ts-bhajan-select")) pickStamp(e.target);
  });

  let searchTimer = 0;
  root.addEventListener("input", (e) => {
    if (e.target.id === "audioUrlInput") typedAddress(e.target.value);
    else if (e.target.id === "sequencerSearch") {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(filter, 120);
    }
  });

  // The page's own state on arrival.
  fillAudio(audio);
  audioTag();
  syncOrder();
  window.BPSessionConsole = { syncOrder, moveTo };
})();
