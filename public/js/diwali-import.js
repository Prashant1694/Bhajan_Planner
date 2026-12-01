/* The Diwali Excel import (redesign R4.6; views/diwali/import.ejs): the old page's inline script, now a file with no
   inline handler and no HTML built from strings (the rows come from a <template>, the sheet's words go in as text).
   A file is chosen or dropped; "Read the file" asks the server for a preview (/admin/diwali/import/preview); each pair
   can be put right (names, category; a missing partner must be written in); "Import" saves it
   (/admin/diwali/import/confirm). Requests go through window.diwaliPost (public/js/diwali.js). */
(function () {
  "use strict";

  const root = document.querySelector("[data-diwali-import-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const year = root.getAttribute("data-year") || "";
  const input = document.getElementById("excelFileInput");
  const drop = document.getElementById("diwaliDrop");
  const analyze = document.getElementById("btnAnalyze");
  const fileName = document.getElementById("selectedFileName");
  const section = document.getElementById("previewSection");
  const confirmButton = document.getElementById("btnConfirmImport");
  let preview = null;

  function say(text) {
    if (window.BPUI && window.BPUI.toast) window.BPUI.toast(text);
    else window.alert(text);
  }
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // ---------- Choosing the file: the button, or a drop on the box ----------
  function onFileSelected() {
    const file = input.files && input.files[0];
    if (!file) return;
    fileName.textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
    analyze.hidden = false;
    analyze.focus();
  }
  input.addEventListener("change", onFileSelected);
  if (drop) {
    ["dragenter", "dragover"].forEach((type) =>
      drop.addEventListener(type, (e) => {
        e.preventDefault();
        drop.classList.add("is-over");
      })
    );
    ["dragleave", "drop"].forEach((type) =>
      drop.addEventListener(type, () => {
        drop.classList.remove("is-over");
      })
    );
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      if (!/\.xlsx?$/i.test(files[0].name)) {
        say("Choose an Excel file (.xlsx or .xls).");
        return;
      }
      input.files = files;
      onFileSelected();
    });
  }

  // ---------- Reading it ----------
  async function uploadAndPreview() {
    if (!input.files || !input.files[0]) return;
    analyze.disabled = true;
    analyze.setAttribute("aria-busy", "true");
    const formData = new FormData();
    formData.append("file", input.files[0]);
    try {
      const res = await window.diwaliPost("/admin/diwali/import/preview", undefined, { headers: { Accept: "application/json" }, body: formData });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "");
      preview = data;
      renderPreview(data);
    } catch (err) {
      say(`The file could not be read${err && err.message ? `: ${err.message}` : "."}`);
    } finally {
      analyze.disabled = false;
      analyze.removeAttribute("aria-busy");
    }
  }
  analyze.addEventListener("click", uploadAndPreview);

  function renderPreview(data) {
    const s = data.summary || {};
    const tiles = document.getElementById("previewSummaryCards");
    tiles.textContent = "";
    [
      [s.totalRows, "rows read"],
      [s.participantsDetected, "singer pairs"],
      [s.bhajansDetected, "bhajans"],
      [s.missingPartnerCount, s.missingPartnerCount ? "partners to write in" : "partners missing"],
      [s.duplicateBhajansCount, "titles twice in the file"]
    ].forEach(([value, label]) => {
      const li = el("li", "sd-card sd-console__stat");
      const text = el("span", "sd-console__stat-text");
      text.append(el("span", "sd-console__stat-value sd-num", String(value || 0)), el("span", "sd-console__stat-label", label));
      li.appendChild(text);
      tiles.appendChild(li);
    });
    document.getElementById("missingPartnersAlert").hidden = !(s.missingPartnerCount > 0);

    const tbody = document.getElementById("previewTableBody");
    const template = document.getElementById("diwaliImportRowTemplate");
    tbody.textContent = "";
    (data.participants || []).forEach((p, idx) => {
      const row = template.content.firstElementChild.cloneNode(true);
      const slot = (name) => row.querySelector(`[data-slot="${name}"]`);
      slot("no").textContent = String(idx + 1);
      [["lead", p.lead_name || ""], ["partner", p.partner_name || ""]].forEach(([name, value]) => {
        const field = slot(name);
        field.value = value;
        field.id = `importRow${idx}-${name}`;
        field.dataset.idx = String(idx);
        slot(`${name}-label`).htmlFor = field.id;
      });
      const gender = slot("gender");
      gender.value = p.gender === "Ladies" ? "Ladies" : "Gents";
      gender.id = `importRow${idx}-gender`;
      gender.dataset.idx = String(idx);
      slot("gender-label").htmlFor = gender.id;
      slot("existing").hidden = !p.existing;
      const list = slot("bhajans");
      (p.bhajans || []).forEach((b) => {
        const li = el("li");
        li.appendChild(el("strong", "", b.bhajan_title || ""));
        const facts = [b.scale ? `pitch ${b.scale}` : "", b.deity || ""].filter(Boolean).join(" · ");
        if (facts) li.append(` (${facts})`);
        if (b.master_bhajan_id) li.append(" ", el("span", "sd-status sd-status--open", "In the Songbook"));
        if (b.existing) li.append(" ", el("span", "sd-status", "Already there: not added again"));
        list.appendChild(li);
      });
      tbody.appendChild(row);
      checkRowStatus(idx, row);
    });
    document.getElementById("previewRecordCount").textContent = `${(data.participants || []).length} pairs to check`;
    section.hidden = false;
    const heading = document.getElementById("importPreviewTitle");
    if (heading) heading.focus();
  }

  // ---------- Putting a pair right ----------
  function checkRowStatus(idx, row) {
    const p = preview && preview.participants[idx];
    if (!p) return;
    const tr = row || document.getElementById("previewTableBody").children[idx];
    if (!tr) return;
    const ready = Boolean(p.lead_name && p.partner_name);
    const state = tr.querySelector('[data-slot="state"]');
    state.textContent = "";
    state.appendChild(el("span", ready ? "sd-status sd-status--open" : "sd-status sd-import__status--error", ready ? "Ready" : "Partner needed"));
    const partner = tr.querySelector('[data-slot="partner"]');
    if (partner) partner.setAttribute("aria-invalid", ready ? "false" : "true");
  }

  document.getElementById("previewTableBody").addEventListener("input", (e) => {
    const field = e.target;
    const idx = Number(field.dataset.idx);
    const p = preview && preview.participants[idx];
    if (!p) return;
    if (field.matches(".preview-lead-input")) p.lead_name = field.value.trim();
    else if (field.matches(".preview-partner-input")) p.partner_name = field.value.trim();
    else return;
    checkRowStatus(idx);
  });
  // The category can be put right here (it came only from the sheet's name; audit P6.13). A pitch taken from the
  // Songbook follows it when the import is saved.
  document.getElementById("previewTableBody").addEventListener("change", (e) => {
    const field = e.target;
    if (!field.matches(".preview-gender-select")) return;
    const p = preview && preview.participants[Number(field.dataset.idx)];
    if (p && (field.value === "Gents" || field.value === "Ladies")) p.gender = field.value;
  });

  // ---------- Saving it ----------
  async function commitConfirmedImport() {
    if (!preview || !preview.participants) return;
    const missing = preview.participants.filter((p) => !p.lead_name || !p.partner_name || !p.partner_name.trim());
    if (missing.length) {
      say(`${missing.length} pair(s) still need a partner's name: write them in the rows marked "Partner needed".`);
      const first = document.querySelector('.preview-partner-input[aria-invalid="true"]');
      if (first) first.focus();
      return;
    }
    confirmButton.disabled = true;
    confirmButton.setAttribute("aria-busy", "true");
    try {
      const res = await window.diwaliPost("/admin/diwali/import/confirm", { year, participants: preview.participants });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "");
      const already = data.skippedBhajansCount ? ` ${data.skippedBhajansCount} bhajans were already there and were not added again.` : "";
      const done = `Imported ${data.createdParticipantsCount} pairs and ${data.createdBhajansCount} bhajans.${already}`;
      window.location.href = `/admin/diwali?year=${encodeURIComponent(year)}&success=${encodeURIComponent(done)}`;
    } catch (err) {
      say(`Nothing was imported${err && err.message ? `: ${err.message}` : "."}`);
      confirmButton.disabled = false;
      confirmButton.removeAttribute("aria-busy");
    }
  }
  confirmButton.addEventListener("click", commitConfirmedImport);
  document.getElementById("btnCancelImport").addEventListener("click", () => window.location.reload());
})();
