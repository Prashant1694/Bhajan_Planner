/* Missing bhajans (redesign R4.5): the behaviour of views/admin-missing-bhajans.ejs, the old page's logic with no
   inline handler. "Find in the Songbook" opens a sheet that searches the Songbook (/api/admin/master-bhajans/search)
   as the admin types; "Link" ties the sessions' title to the chosen bhajan (/api/admin/reconcile-bhajan). Super admins
   can add the title as a new bhajan instead (/api/add-master-bhajan), which then links it the same way. A linked title
   leaves the list and the counts (this page's and the sidebar's) go down. Messages are the app's toasts. */
(function () {
  "use strict";

  const root = document.querySelector("[data-missing-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const isSuper = root.getAttribute("data-superadmin") === "1";
  const linkSheet = document.getElementById("missingLinkSheet");
  const addSheet = document.getElementById("missingBhajanModal");
  const query = document.getElementById("missingLinkQuery");
  const status = document.getElementById("missingLinkStatus");
  const results = document.getElementById("missingLinkResults");
  const template = document.getElementById("missingResultTemplate");
  let activeTitle = "";
  let activeRow = null;

  function say(text) {
    if (window.BPUI && window.BPUI.toast) window.BPUI.toast(text);
    else window.alert(text);
  }
  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }
  function open(sheet, from) {
    if (!sheet) return;
    if (window.BPUI && window.BPUI.openSheet) window.BPUI.openSheet(sheet, from);
    else if (sheet.showModal) sheet.showModal();
  }
  function close(sheet) {
    if (!sheet) return;
    if (window.BPUI && window.BPUI.closeSheet) window.BPUI.closeSheet(sheet);
    else if (sheet.close) sheet.close();
  }
  async function postJson(url, body) {
    const res = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || "");
    return data;
  }

  // ---- The list: a search over this page, and a title leaving it once it is in the Songbook.
  const search = document.getElementById("missingSearchInput");
  const rows = () => Array.from(root.querySelectorAll("li.missing-card-item"));
  function applySearch() {
    const q = ((search && search.value) || "").trim().toLowerCase();
    const all = rows();
    let shown = 0;
    all.forEach((r) => {
      const hit = !q || (r.getAttribute("data-title") || "").includes(q);
      r.hidden = !hit;
      if (hit) shown++;
    });
    const none = document.getElementById("missingNoMatch");
    if (none) none.hidden = shown > 0 || !all.length;
  }
  let searchTimer = 0;
  if (search) {
    search.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(applySearch, 120);
    });
  }

  function countDown(el) {
    if (!el) return;
    const node = Array.from(el.childNodes).find((n) => n.nodeType === 3 && n.textContent.trim());
    const target = node || el;
    const n = parseInt(target.textContent, 10) || 0;
    if (n <= 1 && el.classList.contains("sd-admin-side__count")) el.remove();
    else target.textContent = String(Math.max(0, n - 1));
  }
  function leaveList(row) {
    if (!row) return;
    // Focus moves on to the next title still shown (the row and the button that opened the sheet are going).
    const shown = rows().filter((r) => !r.hidden);
    const at = shown.indexOf(row);
    const next = shown[at + 1] || shown[at - 1] || null;
    row.remove();
    setTimeout(() => {
      const target = next && next.isConnected ? next.querySelector('[data-action="missing-find"]') : document.querySelector("#missingPageDone a");
      if (target && target.offsetParent !== null) target.focus();
    }, 0);
    countDown(document.getElementById("missingTotal"));
    countDown(document.getElementById("missingOnPage"));
    document.querySelectorAll('a[href="/admin/missing-bhajans"] .sd-admin-side__count').forEach(countDown);
    const left = rows();
    const count = document.getElementById("missingCountDisplay");
    if (count) count.textContent = left.length ? `${left.length} left on this page` : "";
    const list = document.getElementById("missingListContainer");
    if (!left.length) {
      if (list) list.hidden = true;
      const done = document.getElementById("missingPageDone");
      if (done) done.hidden = false;
      const none = document.getElementById("missingNoMatch");
      if (none) none.hidden = true;
    } else {
      applySearch();
    }
  }

  // ---- The Songbook search in the link sheet.
  let searchAbort = null;
  let findTimer = 0;
  function setStatus(text) {
    if (status) status.textContent = text;
  }
  function showResults(found, q) {
    results.textContent = "";
    if (!found.length) {
      results.hidden = true;
      setStatus(`Nothing in the Songbook matches “${q}”.${isSuper ? " Try other words, or add it as new." : " Try other words."}`);
      return;
    }
    found.forEach((m) => {
      const li = template.content.firstElementChild.cloneNode(true);
      li.querySelector('[data-role="title"]').textContent = m.title;
      const pitch = [m.shruti, m.shruti_female].filter(Boolean).join(" / ");
      li.querySelector('[data-role="facts"]').textContent = [m.deity, m.raga ? `Raag ${m.raga}` : "", m.tempo, pitch ? `Pitch ${pitch}` : ""].filter(Boolean).join(" · ");
      li.querySelector('[data-role="to"]').textContent = ` to ${m.title}`;
      const btn = li.querySelector('[data-action="missing-link"]');
      btn.setAttribute("data-id", String(m.id));
      btn.setAttribute("data-master-title", m.title);
      results.appendChild(li);
    });
    results.hidden = false;
    // The search gives 15 at most.
    setStatus(found.length >= 15 ? "The first 15 that match. Add a word to narrow them." : found.length === 1 ? "1 bhajan matches." : `${found.length} bhajans match.`);
  }
  function find() {
    const q = ((query && query.value) || "").trim();
    if (searchAbort) searchAbort.abort();
    if (q.length < 2) {
      results.hidden = true;
      results.textContent = "";
      setStatus("Type two letters or more.");
      return;
    }
    searchAbort = new AbortController();
    setStatus("Looking…");
    fetch(`/api/admin/master-bhajans/search?q=${encodeURIComponent(q)}`, { credentials: "same-origin", signal: searchAbort.signal, headers: { Accept: "application/json" } })
      .then((res) => {
        if (!res.ok) throw new Error("search");
        return res.json();
      })
      .then((data) => showResults(Array.isArray(data && data.results) ? data.results : [], q))
      .catch((err) => {
        if (err && err.name === "AbortError") return;
        setStatus("The Songbook could not be searched. Check the connection and try again.");
      });
  }
  if (query) {
    query.addEventListener("input", () => {
      clearTimeout(findTimer);
      findTimer = setTimeout(find, 150);
    });
  }
  // The first word of three letters or more starts the search: a misspelt title rarely matches whole.
  function firstWord(title) {
    return (String(title).match(/[\p{L}\p{N}]{3,}/u) || [""])[0];
  }

  function openFinder(row, from) {
    activeRow = row;
    activeTitle = row.getAttribute("data-submitted-title") || "";
    const heading = document.getElementById("missingLinkTitle");
    if (heading) heading.textContent = activeTitle;
    query.value = firstWord(activeTitle);
    results.hidden = true;
    results.textContent = "";
    open(linkSheet, from);
    find();
    setTimeout(() => {
      query.focus();
      query.select();
    }, 60);
  }

  async function link(button) {
    const masterId = Number(button.getAttribute("data-id"));
    const masterTitle = button.getAttribute("data-master-title") || "";
    if (!activeTitle || !masterId) return;
    button.disabled = true;
    try {
      const data = await postJson("/api/admin/reconcile-bhajan", { submitted_title: activeTitle, action: "link", master_bhajan_id: masterId });
      close(linkSheet);
      say(`Linked “${activeTitle}” to “${data.masterTitle || masterTitle}”.`);
      leaveList(activeRow);
      activeRow = null;
    } catch (err) {
      say((err && err.message) || "It could not be linked. Try again.");
      button.disabled = false;
    }
  }

  // ---- Adding a new bhajan (super admins).
  const addForm = document.getElementById("missingAddForm");
  function openAdd(row, from) {
    if (!isSuper || !addSheet || !addForm) return;
    activeRow = row;
    activeTitle = row ? row.getAttribute("data-submitted-title") || "" : activeTitle;
    addForm.reset();
    document.getElementById("mbTitle").value = activeTitle;
    open(addSheet, from);
  }
  if (addForm) {
    addForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!addForm.reportValidity()) return;
      const sent = addForm.querySelector('button[type="submit"]');
      const field = (id) => (document.getElementById(id).value || "").trim();
      const body = { title: field("mbTitle"), deity: field("mbDeity"), tempo: field("mbTempo"), raga: field("mbRaga"), shruti: field("mbShruti"), shruti_female: field("mbShrutiFemale"), level: field("mbLevel") };
      if (sent) sent.disabled = true;
      let added = null;
      try {
        added = await postJson("/api/add-master-bhajan", body);
      } catch (err) {
        say((err && err.message) || "It could not be added. Try again.");
        if (sent) sent.disabled = false;
        return;
      }
      const newId = added && added.bhajan && added.bhajan.id;
      try {
        if (newId) await postJson("/api/admin/reconcile-bhajan", { submitted_title: activeTitle, action: "link", master_bhajan_id: newId });
        close(addSheet);
        say(`Added “${body.title}” to the Songbook.`);
        leaveList(activeRow);
        activeRow = null;
      } catch (_) {
        close(addSheet);
        say(`Added “${body.title}” to the Songbook, but the sessions could not be linked to it. Find it in the Songbook to link them.`);
      } finally {
        if (sent) sent.disabled = false;
      }
    });
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el || el.disabled) return;
    const action = el.getAttribute("data-action");
    const row = el.closest("li.missing-card-item");
    if (action === "missing-find" && row) openFinder(row, el);
    else if (action === "missing-add" && row) openAdd(row, el);
    else if (action === "missing-link") link(el);
    else if (action === "missing-add-instead") {
      // Focus comes back to the row's own button when the new sheet closes (this one is closing).
      close(linkSheet);
      openAdd(activeRow, activeRow ? activeRow.querySelector('[data-action="missing-find"]') : null);
    }
  });
})();
