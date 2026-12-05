/* The Languages page (multilingual module L6): the behaviour of views/admin-languages.ejs. The list comes from
   /api/admin/languages (every phrase, its English, Hindi and Gujarati, the shipped text, what is corrected, where it
   is used) and is filtered here: words or a key, a page, "corrected here", "same as English". "Edit" opens a sheet
   with the three languages; Save sends each changed one (/api/admin/languages/save), "Back to the shipped text"
   removes a correction (/reset). "Upload a corrected file" reads the Excel file on the server (/upload), shows what
   would change and applies it on a tap (/apply, in batches). The page is English, like every admin page. */
(function () {
  "use strict";

  const root = document.querySelector("[data-langs-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const LANGS = ["en", "hi", "gu"];
  const PAGE = 50;
  const $ = (id) => document.getElementById(id);
  const list = $("langsList");
  const template = $("langsRowTemplate");
  const search = $("langsSearch");
  const groupSelect = $("langsGroup");
  const countLine = $("langsCount");
  const more = $("langsMore");
  const editSheet = $("langsEditSheet");
  const editForm = $("langsEditForm");
  const editError = $("langsEditError");
  const uploadSheet = $("langsUploadSheet");
  const fileInput = $("langsFile");

  let rows = [];
  let shown = [];
  let limit = PAGE;
  let filter = "";
  let editing = null;
  let pending = [];

  function toast(text) {
    if (window.BPUI && window.BPUI.toast) window.BPUI.toast(text);
  }
  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }
  function open(sheet) {
    if (window.BPUI && window.BPUI.openSheet) window.BPUI.openSheet(sheet);
    else if (sheet.showModal) sheet.showModal();
  }
  function close(sheet) {
    if (window.BPUI && window.BPUI.closeSheet) window.BPUI.closeSheet(sheet);
    else if (sheet.close) sheet.close();
  }
  async function send(url, body, isForm) {
    const headers = { Accept: "application/json", "X-CSRF-Token": csrfToken() };
    if (!isForm) headers["Content-Type"] = "application/json";
    const res = await fetch(url, { method: "POST", credentials: "same-origin", headers, body: isForm ? body : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || "That did not work. Try again.");
    return data;
  }

  const isCorrected = (row) => LANGS.some((l) => row.corrected[l]);
  const isSame = (row) => /[A-Za-z]/.test(row.text.en) && (row.text.hi === row.text.en || row.text.gu === row.text.en);

  // ---- The list
  function matches(row, q) {
    if (groupSelect.value && row.group !== groupSelect.value) return false;
    if (filter === "corrected" && !isCorrected(row)) return false;
    if (filter === "same" && !isSame(row)) return false;
    if (!q) return true;
    if (row.key.toLowerCase().includes(q)) return true;
    return LANGS.some((l) => String(row.text[l] || "").toLowerCase().includes(q));
  }

  function fillRow(li, row) {
    li.setAttribute("data-key", row.key);
    li.querySelector('[data-role="key"]').textContent = row.key;
    li.querySelector('[data-role="group"]').textContent = row.group;
    li.querySelector('[data-role="edit-what"]').textContent = `: ${row.key}`;
    for (const l of LANGS) {
      const box = li.querySelector(`.sd-langs__text[data-lang="${l}"]`);
      box.querySelector('[data-role="text"]').textContent = row.text[l];
      box.querySelector('[data-role="corrected"]').hidden = !row.corrected[l];
    }
  }

  function render() {
    const q = (search.value || "").trim().toLowerCase();
    shown = rows.filter((row) => matches(row, q));
    list.textContent = "";
    for (const row of shown.slice(0, limit)) {
      const li = template.content.firstElementChild.cloneNode(true);
      fillRow(li, row);
      list.appendChild(li);
    }
    const n = shown.length;
    countLine.textContent = n === rows.length ? `${n} phrases` : n ? `${n} of ${rows.length} phrases` : "No phrase matches.";
    more.hidden = n <= limit;
    more.textContent = `Show ${Math.min(PAGE, n - limit)} more`;
  }

  function counts() {
    $("langsTotal").textContent = String(rows.length);
    $("langsCorrected").textContent = String(rows.filter(isCorrected).length);
    $("langsSame").textContent = String(rows.filter(isSame).length);
  }

  async function load() {
    try {
      const res = await fetch("/api/admin/languages", { credentials: "same-origin", headers: { Accept: "application/json" } });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "");
      rows = data.rows;
      const groups = [...new Set(rows.map((r) => r.group))].sort((a, b) => a.localeCompare(b));
      const chosen = groupSelect.value;
      groupSelect.length = 1;
      for (const g of groups) groupSelect.add(new Option(g, g, false, g === chosen));
      counts();
      render();
    } catch (err) {
      countLine.textContent = err.message || "The phrases could not be loaded. Open the page again.";
    }
  }

  let typing = 0;
  search.addEventListener("input", () => {
    clearTimeout(typing);
    typing = setTimeout(() => {
      limit = PAGE;
      render();
    }, 150);
  });
  groupSelect.addEventListener("change", () => {
    limit = PAGE;
    render();
  });

  // ---- Editing a phrase
  function fillSheet(row) {
    $("langsEditTitle").textContent = row.text.en.length > 80 ? `${row.text.en.slice(0, 80)}…` : row.text.en;
    $("langsEditGroup").textContent = row.group;
    $("langsEditKey").textContent = row.key;
    $("langsEditUsed").textContent = row.used.length ? `Used in ${row.used.join(", ")}.` : "Its key is built while the app runs, so where it is used is not listed.";
    $("langsEditHint").hidden = !/\{[a-zA-Z0-9_]+\}|\]\(|\*\*/.test(row.shipped.en);
    for (const l of LANGS) {
      const field = editForm.querySelector(`.sd-field[data-lang="${l}"]`);
      field.querySelector("textarea").value = row.text[l];
      const shipped = field.querySelector('[data-role="shipped"]');
      shipped.textContent = row.corrected[l] ? `Shipped: ${row.shipped[l]}` : "";
      shipped.hidden = !row.corrected[l];
      field.querySelector('[data-action="langs-reset"]').hidden = !row.corrected[l];
    }
    editError.hidden = true;
  }

  function updateRow(row) {
    const li = list.querySelector(`li[data-key="${CSS.escape(row.key)}"]`);
    if (li) fillRow(li, row);
    counts();
  }

  editForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!editing) return;
    const row = editing;
    const changed = LANGS.filter((l) => editForm.querySelector(`textarea[data-lang="${l}"]`).value.trim() !== row.text[l]);
    if (!changed.length) {
      close(editSheet);
      return;
    }
    const button = $("langsEditSave");
    button.disabled = true;
    try {
      for (const l of changed) {
        const text = editForm.querySelector(`textarea[data-lang="${l}"]`).value;
        const out = await send("/api/admin/languages/save", { key: row.key, locale: l, text });
        row.text[l] = out.text;
        row.corrected[l] = out.corrected;
      }
      updateRow(row);
      close(editSheet);
      toast("Saved. Every page shows it now.");
    } catch (err) {
      editError.textContent = err.message;
      editError.hidden = false;
      fillSheetKeepingText(row);
    } finally {
      button.disabled = false;
    }
  });

  // After a refused save: what was saved shows as saved; the admin's text stays in the boxes.
  function fillSheetKeepingText(row) {
    for (const l of LANGS) {
      const field = editForm.querySelector(`.sd-field[data-lang="${l}"]`);
      field.querySelector('[data-action="langs-reset"]').hidden = !row.corrected[l];
    }
    updateRow(row);
  }

  async function resetOne(l) {
    if (!editing) return;
    const row = editing;
    try {
      const out = await send("/api/admin/languages/reset", { key: row.key, locale: l });
      row.text[l] = out.text;
      row.corrected[l] = false;
      fillSheet(row);
      updateRow(row);
      toast("Back to the shipped text.");
    } catch (err) {
      editError.textContent = err.message;
      editError.hidden = false;
    }
  }

  // ---- The Excel file
  function changeItem(c) {
    const li = document.createElement("li");
    li.className = "sd-row sd-langs__change" + (c.problem ? " is-refused" : "");
    const head = document.createElement("p");
    head.className = "sd-caption";
    head.textContent = `${c.key} · ${{ en: "English", hi: "Hindi", gu: "Gujarati" }[c.locale]}`;
    const from = document.createElement("p");
    from.className = "sd-langs__from";
    from.setAttribute("lang", c.locale);
    from.textContent = c.from;
    const to = document.createElement("p");
    to.className = "sd-langs__to";
    to.setAttribute("lang", c.locale);
    to.textContent = c.to;
    li.append(head, from, to);
    if (c.problem) {
      const why = document.createElement("p");
      why.className = "sd-auth__error";
      why.textContent = `Not applied: ${c.problem}`;
      li.appendChild(why);
    }
    return li;
  }

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    const body = new FormData();
    body.append("file", file);
    try {
      const out = await send("/api/admin/languages/upload", body, true);
      pending = out.changes.filter((c) => !c.problem);
      const refused = out.changes.length - pending.length;
      const unknown = out.unknownCount ? ` ${out.unknownCount} row${out.unknownCount === 1 ? "" : "s"} name a key the app does not have and are left out.` : "";
      $("langsUploadSummary").textContent = out.changes.length
        ? `${pending.length} change${pending.length === 1 ? "" : "s"} to apply${refused ? `, ${refused} that cannot be (shown in red)` : ""}.${unknown}`
        : `The file changes nothing.${unknown}`;
      const ul = $("langsUploadList");
      ul.textContent = "";
      for (const c of out.changes.slice(0, 300)) ul.appendChild(changeItem(c));
      $("langsApply").hidden = !pending.length;
      open(uploadSheet);
    } catch (err) {
      toast(err.message);
    } finally {
      fileInput.value = "";
    }
  });

  async function applyAll() {
    const button = $("langsApply");
    button.disabled = true;
    let saved = 0;
    let refused = 0;
    try {
      // In batches: a request body has a size limit.
      for (let i = 0; i < pending.length; i += 150) {
        const batch = pending.slice(i, i + 150).map((c) => ({ key: c.key, locale: c.locale, text: c.to }));
        const out = await send("/api/admin/languages/apply", { changes: batch });
        saved += out.saved;
        refused += out.refused.length;
      }
      close(uploadSheet);
      toast(`${saved} phrase${saved === 1 ? "" : "s"} changed${refused ? `, ${refused} refused` : ""}.`);
      pending = [];
      await load();
    } catch (err) {
      toast(err.message);
    } finally {
      button.disabled = false;
    }
  }

  // ---- Taps
  root.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el || !root.contains(el)) return;
    const action = el.getAttribute("data-action");
    if (action === "langs-filter") {
      filter = el.getAttribute("data-filter") || "";
      root.querySelectorAll('[data-action="langs-filter"]').forEach((b) => b.setAttribute("aria-pressed", b === el ? "true" : "false"));
      limit = PAGE;
      render();
    } else if (action === "langs-more") {
      limit += PAGE;
      render();
    } else if (action === "langs-edit") {
      const key = el.closest("li").getAttribute("data-key");
      editing = rows.find((r) => r.key === key) || null;
      if (!editing) return;
      fillSheet(editing);
      open(editSheet);
    } else if (action === "langs-reset") {
      resetOne(el.getAttribute("data-lang"));
    } else if (action === "langs-apply") {
      applyAll();
    }
  });

  load();
})();
