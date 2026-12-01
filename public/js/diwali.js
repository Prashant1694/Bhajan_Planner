/**
 * The Diwali module's behaviour (redesign R4.6): the dashboard's tabs, filters and sheets, the entry form's bhajan
 * cards with their Songbook suggestions, a pair and its bhajans, making and downloading sequences. One click handler
 * serves every [data-diwali-action]: nothing on the rebuilt pages calls into this file from an attribute. Bhajan cards
 * and the fairness summary come from the page's <template>s and are filled with values and textContent (no HTML from
 * strings). The sequence editor and the Excel import (rebuilt later in R4.6) still use the functions exported at the
 * end. escapeHtml stays for the import page's script.
 */
/* exported escapeHtml */
let diwaliAvailablePairs = [];

// ============================================================
// SCALE & GENDER CALCULATION HELPERS
// ============================================================
function femaleFallbackShruti(maleShruti) {
  const match = String(maleShruti || "")
    .trim()
    .match(/^(1|1\.5|2|2\.5|3|4|4\.5|5|5\.5|6|6\.5|7)\s*([pPmM])?$/i);
  if (!match) return maleShruti || "";
  const values = ["1", "1.5", "2", "2.5", "3", "4", "4.5", "5", "5.5", "6", "6.5", "7"];
  let pitch = values.indexOf(match[1]);
  if (pitch === -1) return maleShruti || "";
  const suffix = (match[2] || "").toUpperCase();
  if (suffix === "M") pitch = (pitch + 5) % 12;
  const femalePitch = (pitch - 5 + 12) % 12;
  return `${values[femalePitch]}P`;
}

function getScaleForGender(bhajan, gender) {
  if (!bhajan) return "";
  const isFemale = gender === "Ladies" || gender === "Female";
  const rawFemale = String(bhajan.shruti_female || "").trim();
  const rawMale = String(bhajan.shruti || "").trim();
  const cleanFemale = rawFemale === "#N/A" || !rawFemale ? "" : rawFemale;
  const cleanMale = rawMale === "#N/A" || !rawMale ? "" : rawMale;

  if (isFemale) {
    if (cleanFemale) return cleanFemale;
    if (cleanMale) return femaleFallbackShruti(cleanMale);
    return "";
  }
  return cleanMale;
}

function getCurrentGender(scopeElement) {
  // Check modal first if inside modal
  const modalGender = document.getElementById("editGender");
  if (modalGender && scopeElement && scopeElement.closest("#modalEditParticipant")) {
    return modalGender.value || "Gents";
  }
  // Check entry form radio
  const radio = document.querySelector('input[name="gender"]:checked');
  if (radio) return radio.value;
  return "Gents";
}

// The Diwali year this page shows (an element with data-diwali-event-id, set by the page).
// Every change sends it, so the server never takes the year from whichever tab was opened last.
function diwaliPageContext() {
  const el = document.querySelector("[data-diwali-event-id]");
  return {
    eventId: el ? el.getAttribute("data-diwali-event-id") || "" : "",
    year: el ? el.getAttribute("data-diwali-year") || "" : "",
    autoSequences: el ? Number(el.getAttribute("data-auto-sequences") || 0) : 0,
    finalizedAuto: el ? el.getAttribute("data-finalized-auto") || "" : ""
  };
}

function withDiwaliEvent(url) {
  const { eventId } = diwaliPageContext();
  if (!eventId) return url;
  const target = new URL(url, window.location.origin);
  if (!target.searchParams.has("eventId")) target.searchParams.set("eventId", eventId);
  return target.pathname + target.search;
}

function diwaliYearQuery() {
  const { year } = diwaliPageContext();
  return year ? `&year=${encodeURIComponent(year)}` : "";
}

// Diwali-only POST helper: refresh an expired CSRF token and retry once.
let diwaliCsrfToken = document.querySelector('meta[name="csrf-token"]')?.content || window.csrfToken || "";

async function diwaliPost(url, payload, options = {}) {
  const makeRequest = (token) => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 45000);
    return fetch(withDiwaliEvent(url), {
      method: "POST",
      credentials: "same-origin",
      signal: controller.signal,
      headers: {
        ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { "X-CSRF-Token": token } : {}),
        ...(options.headers || {})
      },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : options.body !== undefined ? { body: options.body } : {})
    }).finally(() => window.clearTimeout(timeout));
  };

  let response = await makeRequest(diwaliCsrfToken);
  if (response.status === 403) {
    // A 403 can be returned as HTML by the global error handler, so do
    // not depend on parsing its body to identify an expired CSRF token.
    const tokenResponse = await fetch("/admin/diwali/csrf-token", {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" }
    });
    if (!tokenResponse.ok) throw new Error("Could not refresh the security token. Reload the page and try again.");
    const tokenData = await tokenResponse.json();
    if (!tokenData.csrfToken) throw new Error("The server did not provide a fresh security token. Reload the page and try again.");
    diwaliCsrfToken = tokenData.csrfToken;
    window.csrfToken = diwaliCsrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    if (meta) meta.content = diwaliCsrfToken;
    response = await makeRequest(diwaliCsrfToken);
  }
  return response;
}

// Expose the request helper before any optional module initialization runs.
// A failure in a UI initializer must never leave save actions without this API.
window.diwaliPost = diwaliPost;

// ============================================================
// MESSAGES AND QUESTIONS: the app's toasts and confirm sheet (public/js/ui/ui.js), the browser's as a fallback
// ============================================================
function diwaliSay(text) {
  if (window.BPUI && window.BPUI.toast) window.BPUI.toast(text);
  else window.alert(text);
}

function diwaliConfirm(message, isDestructive) {
  if (window.BPUI && window.BPUI.confirm) return window.BPUI.confirm({ message, isDestructive: Boolean(isDestructive) });
  if (window.BPSheet && window.BPSheet.confirm) return window.BPSheet.confirm(message);
  return Promise.resolve(window.confirm(message));
}

function initDiwaliModule() {
  const initializers = [
    initTabs,
    initTableFilters,
    initAutocomplete,
    initBhajanRepeater,
    initModals,
    initGenderChangeListeners,
    initActions,
    initSuggestionCloser
  ];

  for (const initialize of initializers) {
    try {
      initialize();
    } catch (error) {
      console.error(`[Diwali] ${initialize.name || "UI"} initialization failed:`, error);
    }
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initDiwaliModule);
} else {
  initDiwaliModule();
}

// ============================================================
// 1. TABS (the dashboard: a tablist of chips; arrows, Home and End move between them)
// ============================================================
function initTabs() {
  const tabs = Array.from(document.querySelectorAll("[data-diwali-tab]"));
  if (!tabs.length) return;

  function select(tab, focus) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.classList.toggle("sd-chip--on", on);
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute("aria-controls") || "");
      if (panel) panel.hidden = !on;
    });
    if (focus) tab.focus();
    // The filters work on the tables; the sequences have none.
    const filters = document.querySelector(".sd-diwali__filters");
    if (filters) filters.hidden = tab.getAttribute("data-diwali-tab") === "sequences";
    applyTableFilters();
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(tab, false));
    tab.addEventListener("keydown", (e) => {
      let next = null;
      if (e.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
      else if (e.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
      else if (e.key === "Home") next = tabs[0];
      else if (e.key === "End") next = tabs[tabs.length - 1];
      if (next) {
        e.preventDefault();
        select(next, true);
      }
    });
  });
}

// ============================================================
// 2. THE FILTERS OVER THE TABLE SHOWN (words, deity, pitch)
// ============================================================
function applyTableFilters() {
  const searchInput = document.getElementById("diwaliTableSearch");
  const deityFilter = document.getElementById("diwaliDeityFilter");
  const scaleFilter = document.getElementById("diwaliScaleFilter");
  if (!searchInput && !deityFilter && !scaleFilter) return;

  const q = (searchInput?.value || "").toLowerCase().trim();
  const selectedDeity = (deityFilter?.value || "").toLowerCase().trim();
  const selectedScale = (scaleFilter?.value || "").toLowerCase().trim();
  const panel = document.querySelector(".sd-diwali__panel:not([hidden])");
  const body = panel ? panel.querySelector("tbody") : null;
  if (!body) return;

  body.querySelectorAll("tr").forEach((row) => {
    const text = row.textContent.toLowerCase();
    const deityAttr = (row.dataset.deity || "").toLowerCase();
    const scaleAttr = (row.dataset.scale || "").toLowerCase();
    const matchSearch = !q || text.includes(q);
    const matchDeity = !selectedDeity || deityAttr === selectedDeity;
    const matchScale = !selectedScale || scaleAttr === selectedScale;
    row.hidden = !(matchSearch && matchDeity && matchScale);
  });
}

function initTableFilters() {
  const searchInput = document.getElementById("diwaliTableSearch");
  const deityFilter = document.getElementById("diwaliDeityFilter");
  const scaleFilter = document.getElementById("diwaliScaleFilter");
  if (searchInput) searchInput.addEventListener("input", applyTableFilters);
  if (deityFilter) deityFilter.addEventListener("change", applyTableFilters);
  if (scaleFilter) scaleFilter.addEventListener("change", applyTableFilters);
}

function resetTableFilters() {
  ["diwaliTableSearch", "diwaliDeityFilter", "diwaliScaleFilter"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "";
  });
  applyTableFilters();
}

// ============================================================
// 3. SONGBOOK SUGGESTIONS UNDER A BHAJAN'S TITLE (the pitch for the pair's voice fills in)
// ============================================================
function flashFilled(input) {
  if (!input) return;
  input.classList.add("sd-diwali__filled");
  window.setTimeout(() => input.classList.remove("sd-diwali__filled"), 1500);
}

function fillFromSongbook(card, bhajan, gender, { onlyEmpty = false } = {}) {
  card._selectedMasterBhajan = bhajan; // kept for a later change of category
  const masterIdInput = card.querySelector(".bhajan-master-id, .edit-master-id");
  const deityInput = card.querySelector(".bhajan-deity-input, .edit-bhajan-deity");
  const scaleInput = card.querySelector(".bhajan-scale-input, .edit-bhajan-scale");
  if (masterIdInput) masterIdInput.value = bhajan.id;
  if (deityInput && (!onlyEmpty || !deityInput.value)) deityInput.value = bhajan.deity || "";
  const finalScale = bhajan.genderScale || getScaleForGender(bhajan, gender) || bhajan.shruti || "";
  if (scaleInput && (!onlyEmpty || !scaleInput.value)) {
    scaleInput.value = finalScale;
    flashFilled(scaleInput);
  }
}

async function searchSongbook(q, gender) {
  const res = await fetch(`/admin/diwali/api/search-master?q=${encodeURIComponent(q)}&gender=${encodeURIComponent(gender)}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" }
  });
  return res.json();
}

function initAutocomplete(scopeElement = document) {
  const inputs = scopeElement.querySelectorAll(".bhajan-autocomplete-input");
  inputs.forEach((input) => {
    if (input.dataset.autocompleteInitialized) return;
    input.dataset.autocompleteInitialized = "true";

    const container = input.closest(".autocomplete-container");
    const dropdown = container ? container.querySelector(".autocomplete-dropdown") : null;
    if (!dropdown) return;
    let debounceTimer = null;

    input.addEventListener("input", () => {
      clearTimeout(debounceTimer);
      const card = input.closest(".bhajan-item-card");
      if (card) {
        const masterIdInput = card.querySelector(".bhajan-master-id, .edit-master-id");
        if (masterIdInput) masterIdInput.value = "";
        card._selectedMasterBhajan = null;
      }
      const q = input.value.trim();
      if (q.length < 2) {
        dropdown.hidden = true;
        dropdown.textContent = "";
        return;
      }
      debounceTimer = setTimeout(async () => {
        try {
          const currentGender = getCurrentGender(input);
          renderSuggestions(await searchSongbook(q, currentGender), input, dropdown, currentGender);
        } catch (err) {
          console.error("Autocomplete search error:", err);
        }
      }, 200);
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" && !dropdown.hidden) {
        const first = dropdown.querySelector("button");
        if (first) {
          e.preventDefault();
          first.focus();
        }
      } else if (e.key === "Escape" && !dropdown.hidden) {
        e.preventDefault();
        e.stopPropagation();
        dropdown.hidden = true;
      }
    });

    // A title typed out in full is matched too, when the field is left.
    input.addEventListener("change", async () => {
      const title = input.value.trim();
      const card = input.closest(".bhajan-item-card");
      if (!card || !title) return;
      if (card._selectedMasterBhajan && card._selectedMasterBhajan.title.toLowerCase() === title.toLowerCase()) return;
      try {
        const currentGender = getCurrentGender(input);
        const data = await searchSongbook(title, currentGender);
        const exact = Array.isArray(data) ? data.find((x) => x.title.toLowerCase() === title.toLowerCase()) || data[0] : null;
        if (exact) fillFromSongbook(card, exact, currentGender, { onlyEmpty: true });
      } catch (err) {
        console.error("Auto-fetch on change error:", err);
      }
    });
  });
}

// One handler for the whole page closes a list of suggestions when a click lands outside it.
function initSuggestionCloser() {
  document.addEventListener("click", (e) => {
    document.querySelectorAll(".autocomplete-dropdown:not([hidden])").forEach((dropdown) => {
      const wrap = dropdown.closest(".autocomplete-container");
      if (wrap && !wrap.contains(e.target)) dropdown.hidden = true;
    });
  });
}

function renderSuggestions(bhajans, input, dropdown, currentGender) {
  dropdown.textContent = "";
  if (!Array.isArray(bhajans) || bhajans.length === 0) {
    const note = document.createElement("p");
    note.className = "sd-diwali__suggest-note";
    note.textContent = "Not in the Songbook: the title is saved as you wrote it.";
    dropdown.appendChild(note);
    dropdown.hidden = false;
    return;
  }

  bhajans.forEach((b) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "sd-diwali__suggest-item";
    const title = document.createElement("strong");
    title.textContent = b.title;
    const meta = document.createElement("span");
    meta.className = "sd-caption";
    const resolvedScale = b.genderScale || getScaleForGender(b, currentGender) || b.shruti || "";
    meta.textContent = [b.deity || "Bhajan", resolvedScale ? `Pitch ${resolvedScale}` : ""].filter(Boolean).join(" · ");
    item.append(title, meta);

    item.addEventListener("click", () => {
      input.value = b.title;
      dropdown.hidden = true;
      const card = input.closest(".bhajan-item-card");
      if (card) fillFromSongbook(card, b, currentGender);
      input.focus();
    });
    item.addEventListener("keydown", (e) => {
      const items = Array.from(dropdown.querySelectorAll("button"));
      const at = items.indexOf(item);
      if (e.key === "ArrowDown" && items[at + 1]) {
        e.preventDefault();
        items[at + 1].focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        (items[at - 1] || input).focus();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dropdown.hidden = true;
        input.focus();
      }
    });
    dropdown.appendChild(item);
  });
  dropdown.hidden = false;
}

// A new category re-reads the pitch of every bhajan picked from the Songbook.
function initGenderChangeListeners() {
  document.querySelectorAll('input[name="gender"]').forEach((r) => {
    r.addEventListener("change", () => updateAllCardScales(r.value));
  });
  const editGenderSelect = document.getElementById("editGender");
  if (editGenderSelect) {
    editGenderSelect.addEventListener("change", () => {
      updateAllCardScales(editGenderSelect.value, document.getElementById("modalEditParticipant"));
    });
  }
}

function updateAllCardScales(newGender, scope = document) {
  if (!scope) return;
  scope.querySelectorAll(".bhajan-item-card").forEach((card) => {
    if (!card._selectedMasterBhajan) return;
    const newScale = getScaleForGender(card._selectedMasterBhajan, newGender);
    const scaleInput = card.querySelector(".bhajan-scale-input, .edit-bhajan-scale");
    if (newScale && scaleInput) {
      scaleInput.value = newScale;
      flashFilled(scaleInput);
    }
  });
}

// ============================================================
// 4. BHAJAN CARDS FROM THE PAGE'S <template>s (each copy gets its own ids for its labels)
// ============================================================
let diwaliCardSerial = 0;

function cardFromTemplate(templateId, prefix) {
  const tpl = document.getElementById(templateId);
  if (!tpl || !tpl.content || !tpl.content.firstElementChild) return null;
  const card = tpl.content.firstElementChild.cloneNode(true);
  diwaliCardSerial += 1;
  card.querySelectorAll("[data-field]").forEach((field) => {
    field.id = `${prefix}-${diwaliCardSerial}-${field.getAttribute("data-field")}`;
  });
  card.querySelectorAll("[data-label-for]").forEach((label) => {
    label.htmlFor = `${prefix}-${diwaliCardSerial}-${label.getAttribute("data-label-for")}`;
    label.removeAttribute("data-label-for");
  });
  return card;
}

function numberCards(container) {
  if (!container) return;
  container.querySelectorAll(".bhajan-item-card").forEach((card, idx) => {
    const badge = card.querySelector(".bhajan-num-badge");
    if (badge) badge.textContent = `Bhajan ${idx + 1}`;
  });
}

function focusTitle(card) {
  const title = card ? card.querySelector(".bhajan-autocomplete-input") : null;
  if (title) title.focus();
}

// The entry form: "Add another bhajan" and each card's Remove.
function initBhajanRepeater() {
  const btnAdd = document.getElementById("btnAddAnotherBhajan");
  const container = document.getElementById("bhajanRepeaterContainer");
  if (!btnAdd || !container) return;
  btnAdd.addEventListener("click", () => {
    const card = cardFromTemplate("diwaliBhajanTemplate", "dwn");
    if (!card) return;
    container.appendChild(card);
    initAutocomplete(card);
    numberCards(container);
    focusTitle(card);
  });
}

function removeBhajanCard(btn) {
  const container = document.getElementById("bhajanRepeaterContainer");
  if (!container) return;
  if (container.querySelectorAll(".bhajan-item-card").length <= 1) {
    diwaliSay("A pair needs at least one bhajan.");
    return;
  }
  const card = btn.closest(".bhajan-item-card");
  const next = card.nextElementSibling || card.previousElementSibling;
  card.remove();
  numberCards(container);
  focusTitle(next);
}

// ============================================================
// 5. SHEETS (the dashboard's are <dialog>s; the sequence editor's old overlays still work until it is rebuilt)
// ============================================================
function diwaliOpenModal(modalId, from) {
  const m = document.getElementById(modalId);
  if (!m) return;
  if (m.tagName === "DIALOG") {
    if (window.BPUI && window.BPUI.openSheet) window.BPUI.openSheet(m, from);
    else if (!m.open && typeof m.showModal === "function") m.showModal();
    return;
  }
  m.style.display = "flex";
}

function diwaliCloseModal(modalId) {
  const close = (m) => {
    if (!m) return;
    if (m.tagName === "DIALOG") {
      if (window.BPUI && window.BPUI.closeSheet) window.BPUI.closeSheet(m);
      else if (m.open) m.close();
    } else {
      m.style.display = "none";
    }
  };
  if (modalId) {
    close(document.getElementById(modalId));
    return;
  }
  document.querySelectorAll("dialog[open], .diwali-modal-overlay").forEach(close);
}

function initModals() {
  // The old overlays close on a click on their backdrop (the dialogs do it themselves).
  document.querySelectorAll(".diwali-modal-overlay").forEach((overlay) => {
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.style.display = "none";
    });
  });
}

// ============================================================
// 6. ONE CLICK HANDLER FOR [data-diwali-action], AND THE YEAR
// ============================================================
function initActions() {
  document.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-diwali-action]") : null;
    if (!el || el.disabled) return;
    switch (el.getAttribute("data-diwali-action")) {
      case "open":
        diwaliOpenModal(el.getAttribute("data-target") || "", el);
        break;
      case "export-yearly":
        triggerYearlyExport();
        break;
      case "generate":
        triggerGenerateSequences();
        break;
      case "export-sequence":
        triggerSequenceExport();
        break;
      case "summary-done":
        window.location.reload();
        break;
      case "edit-pair":
        openEditParticipantModal(el.getAttribute("data-id"), el);
        break;
      case "add-edit-bhajan":
        addBhajanToEditModal();
        break;
      case "remove-edit-bhajan":
        removeEditModalBhajan(el);
        break;
      case "remove-bhajan":
        removeBhajanCard(el);
        break;
      case "save-pair":
        saveParticipantEdits();
        break;
      case "delete-sequence":
        deleteDiwaliSequence(el.getAttribute("data-id"), el.getAttribute("data-type"), el.getAttribute("data-number"));
        break;
      case "reset-filters":
        resetTableFilters();
        break;
      default:
        break;
    }
  });

  const yearSelect = document.getElementById("diwaliYearSelect");
  if (yearSelect) yearSelect.addEventListener("change", () => onDiwaliYearChange(yearSelect));
}

function onDiwaliYearChange(select) {
  const yr = select.value;
  if (yr) window.location.href = `/admin/diwali?year=${encodeURIComponent(yr)}`;
}

// ============================================================
// 7. DOWNLOADS AND MAKING SEQUENCES
// ============================================================
function triggerYearlyExport() {
  const format = document.querySelector("input[name='exportFormat']:checked")?.value || "excel";
  const category = document.querySelector("input[name='exportCategory']:checked")?.value || "Both";
  diwaliCloseModal("modalExportYearly");
  if (format === "both") {
    window.location.href = `/admin/diwali/export/yearly?format=excel&category=${category}${diwaliYearQuery()}`;
    setTimeout(() => {
      window.location.href = `/admin/diwali/export/yearly?format=pdf&category=${category}${diwaliYearQuery()}`;
    }, 1500);
  } else {
    window.location.href = `/admin/diwali/export/yearly?format=${format}&category=${category}${diwaliYearQuery()}`;
  }
}

async function triggerGenerateSequences() {
  const numInput = document.getElementById("numSequencesInput");
  const numSequences = parseInt(numInput?.value || "4", 10);
  if (isNaN(numSequences) || numSequences < 2 || numSequences > 20) {
    diwaliSay("Choose from 2 to 20 sessions.");
    if (numInput) numInput.focus();
    return;
  }
  const categories = [];
  if (document.getElementById("chkCategoryGents")?.checked) categories.push("Gents");
  if (document.getElementById("chkCategoryLadies")?.checked) categories.push("Ladies");
  if (categories.length === 0) {
    diwaliSay("Choose gents, ladies or both.");
    return;
  }

  // Making them again rebuilds every automatic sequence, so say what happens before doing it.
  const context = diwaliPageContext();
  if (context.finalizedAuto) {
    diwaliSay(
      `Finalized automatic sequences: ${context.finalizedAuto}. Sequences cannot be made again while any of them ` +
        "is finalized; unfinalize them in the sequence editor first. Nothing was changed."
    );
    return;
  }
  if (context.autoSequences > 0) {
    const ok = await diwaliConfirm(
      `This replaces the ${context.autoSequences} automatic sequence(s) with ${numSequences} new one(s) and ` +
        "rebuilds their bhajan lists. Dates, session times and musicians stay with each sequence number; manual " +
        "sequences are not touched. Go on?",
      true
    );
    if (!ok) return;
  }

  const btn = document.getElementById("btnConfirmGenerate");
  if (btn) {
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
  }
  try {
    const res = await diwaliPost("/admin/diwali/sequence/generate", { numSequences, categories });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || "");
    diwaliCloseModal("modalMakeSequence");
    showFairnessSummary(data.fairnessSummary || {});
  } catch (err) {
    diwaliSay(`The sequences were not made${err && err.message ? `: ${err.message}` : "."}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
    }
  }
}

function showFairnessSummary(summary) {
  const content = document.getElementById("fairnessSummaryContent");
  if (!content) {
    window.location.href = `/admin/diwali/sequence/editor?${diwaliYearQuery().slice(1)}`;
    return;
  }
  content.textContent = "";
  const tpl = document.getElementById("diwaliFairnessTemplate");
  if (tpl && tpl.content.firstElementChild) {
    const view = tpl.content.firstElementChild.cloneNode(true);
    const slot = (name) => view.querySelector(`[data-slot="${name}"]`);
    ["totalBhajans", "totalPairs", "multiBhajanPairs", "successfullySpread"].forEach((key) => {
      const el = slot(key);
      if (el) el.textContent = String(summary[key] ?? 0);
    });
    if (summary.unavoidableConcentration > 0) {
      const note = slot("concentration");
      note.hidden = false;
      note.textContent = `${summary.unavoidableConcentration} pair(s) have more bhajans than there are sessions, so some of their bhajans share a session.`;
    }
    const rows = slot("rows");
    (summary.sequences || []).forEach((s) => {
      const tr = document.createElement("tr");
      [["Sequence", `Sequence ${s.sequenceNumber}`], ["Gents", s.gentsCount], ["Ladies", s.ladiesCount], ["In all", s.totalCount]].forEach(([label, value]) => {
        const td = document.createElement("td");
        td.dataset.label = label;
        td.textContent = String(value ?? 0);
        tr.appendChild(td);
      });
      rows.appendChild(tr);
    });
    content.appendChild(view);
  } else {
    const p = document.createElement("p");
    p.textContent = `${summary.totalBhajans || 0} bhajans were shared over ${(summary.sequences || []).length} sequences.`;
    content.appendChild(p);
  }
  // Whichever way the sheet closes, the page reloads with the new sequences.
  const sheet = document.getElementById("modalFairnessSummary");
  if (sheet && sheet.tagName === "DIALOG" && !sheet.dataset.reloadBound) {
    sheet.dataset.reloadBound = "1";
    sheet.addEventListener("close", () => window.location.reload());
  }
  diwaliOpenModal("modalFairnessSummary");
}

function triggerSequenceExport() {
  const format = document.querySelector("input[name='seqExportFormat']:checked")?.value || "excel";
  const category = document.querySelector("input[name='seqExportCategory']:checked")?.value || "Both";
  diwaliCloseModal("modalExportSequence");
  window.location.href = `/admin/diwali/export/sequence?format=${format}&category=${category}${diwaliYearQuery()}`;
}

async function deleteDiwaliSequence(sequenceId, sequenceType, sequenceNumber) {
  const label = sequenceType === "Manual" ? "manual" : "automatic";
  const ok = await diwaliConfirm(
    `Delete ${label} sequence ${sequenceNumber}? Its bhajan list, date, session and musicians go; the Diwali entries themselves stay.`,
    true
  );
  if (!ok) return;
  try {
    const response = await diwaliPost(`/admin/diwali/sequence/delete/${encodeURIComponent(sequenceId)}`);
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "");
    window.location.reload();
  } catch (error) {
    diwaliSay(`The sequence was not deleted${error && error.message ? `: ${error.message}` : "."}`);
  }
}

// ============================================================
// 8. A PAIR AND ITS BHAJANS (the dashboard's sheet)
// ============================================================
function editCard(b = {}, defaultPairId = null) {
  const card = cardFromTemplate("diwaliEditBhajanTemplate", "dwe");
  if (!card) return null;
  const set = (selector, value) => {
    const el = card.querySelector(selector);
    if (el) el.value = value == null ? "" : String(value);
  };
  set(".edit-bhajan-title", b.bhajan_title || "");
  set(".edit-master-id", b.master_bhajan_id || "");
  set(".edit-bhajan-id", b.id || "");
  set(".edit-bhajan-shruti", b.shruti || "");
  set(".edit-bhajan-deity", b.deity || "");
  set(".edit-bhajan-scale", b.scale || "");
  set(".edit-bhajan-tabla", b.tabla || "");
  set(".edit-bhajan-remarks", b.remarks || "");
  const select = card.querySelector(".edit-bhajan-pair");
  const selectedPairId = Number(b.participant_id || defaultPairId || 0);
  if (select) {
    diwaliAvailablePairs.forEach((pair) => {
      const option = new Option(`${pair.lead_name} and ${pair.partner_name} (${pair.gender})`, String(pair.id));
      option.selected = Number(pair.id) === selectedPairId;
      select.appendChild(option);
    });
  }
  initAutocomplete(card);
  return card;
}

async function openEditParticipantModal(participantId, from) {
  try {
    const res = await fetch(withDiwaliEvent(`/admin/diwali/participant/${encodeURIComponent(participantId)}`), {
      credentials: "same-origin",
      headers: { Accept: "application/json" }
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || "");
    const p = data.participant;
    diwaliAvailablePairs = Array.isArray(data.availablePairs) ? data.availablePairs : [];
    document.getElementById("editParticipantId").value = p.id;
    document.getElementById("editLeadName").value = p.lead_name;
    document.getElementById("editPartnerName").value = p.partner_name;
    document.getElementById("editGender").value = p.gender;
    document.getElementById("editRemarks").value = p.remarks || "";

    const container = document.getElementById("editBhajansContainer");
    container.textContent = "";
    (p.bhajans || []).forEach((b) => {
      const card = editCard(b, p.id);
      if (card) container.appendChild(card);
    });
    numberCards(container);
    diwaliOpenModal("modalEditParticipant", from);
  } catch (err) {
    diwaliSay(`The pair could not be opened${err && err.message ? `: ${err.message}` : "."}`);
  }
}

function removeEditModalBhajan(btn) {
  const card = btn.closest(".modal-bhajan-item");
  if (!card) return;
  const next = card.nextElementSibling || card.previousElementSibling;
  card.remove();
  numberCards(document.getElementById("editBhajansContainer"));
  if (next) focusTitle(next);
  else {
    const add = document.querySelector('[data-diwali-action="add-edit-bhajan"]');
    if (add) add.focus();
  }
}

function addBhajanToEditModal() {
  const container = document.getElementById("editBhajansContainer");
  if (!container) return;
  const card = editCard({}, Number(document.getElementById("editParticipantId").value));
  if (!card) return;
  container.appendChild(card);
  numberCards(container);
  focusTitle(card);
}

async function saveParticipantEdits() {
  const id = document.getElementById("editParticipantId").value;
  const lead_name = document.getElementById("editLeadName").value.trim();
  const partner_name = document.getElementById("editPartnerName").value.trim();
  const gender = document.getElementById("editGender").value;
  const remarks = document.getElementById("editRemarks").value.trim();
  if (!lead_name || !partner_name) {
    diwaliSay("Both names are needed: the lead singer and the partner.");
    return;
  }

  const bhajans = [];
  let missingPairAssignment = false;
  document.querySelectorAll("#editBhajansContainer .modal-bhajan-item").forEach((c) => {
    const title = c.querySelector(".edit-bhajan-title")?.value.trim();
    if (!title) return;
    const assignedPairId = c.querySelector(".edit-bhajan-pair")?.value;
    if (!assignedPairId) {
      missingPairAssignment = true;
      return;
    }
    const bhajanId = c.querySelector(".edit-bhajan-id")?.value;
    const masterIdVal = c.querySelector(".edit-master-id")?.value;
    bhajans.push({
      id: bhajanId ? parseInt(bhajanId, 10) : null,
      bhajan_title: title,
      participant_id: parseInt(assignedPairId, 10),
      master_bhajan_id: masterIdVal && masterIdVal !== "null" && masterIdVal !== "undefined" ? parseInt(masterIdVal, 10) : null,
      scale: c.querySelector(".edit-bhajan-scale")?.value.trim() || "",
      tabla: c.querySelector(".edit-bhajan-tabla")?.value.trim() || "",
      // Not shown in the form, but sent back so saving does not erase it.
      shruti: c.querySelector(".edit-bhajan-shruti")?.value.trim() || "",
      deity: c.querySelector(".edit-bhajan-deity")?.value.trim() || "",
      remarks: c.querySelector(".edit-bhajan-remarks")?.value.trim() || ""
    });
  });
  if (missingPairAssignment) {
    diwaliSay("Choose the pair that sings each bhajan.");
    return;
  }

  const saveButton = document.getElementById("diwaliSavePair");
  if (saveButton?.disabled) return;
  if (saveButton) {
    saveButton.disabled = true;
    saveButton.setAttribute("aria-busy", "true");
  }
  try {
    const res = await diwaliPost(`/admin/diwali/participant/update/${encodeURIComponent(id)}`, { lead_name, partner_name, gender, remarks, bhajans });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || "");
    window.location.reload();
  } catch (err) {
    diwaliSay(`The pair was not saved${err && err.message ? `: ${err.message}` : "."}`);
  } finally {
    if (saveButton) {
      saveButton.disabled = false;
      saveButton.removeAttribute("aria-busy");
    }
  }
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// The sequence editor and the Excel import (rebuilt later in R4.6) still call these from their own scripts.
window.diwaliOpenModal = diwaliOpenModal;
window.diwaliCloseModal = diwaliCloseModal;
window.openModal = diwaliOpenModal;
window.closeModal = diwaliCloseModal;
window.onDiwaliYearChange = onDiwaliYearChange;
window.triggerYearlyExport = triggerYearlyExport;
window.triggerGenerateSequences = triggerGenerateSequences;
window.triggerSequenceExport = triggerSequenceExport;
window.openEditParticipantModal = openEditParticipantModal;
window.saveParticipantEdits = saveParticipantEdits;
window.removeBhajanCard = removeBhajanCard;
window.deleteDiwaliSequence = deleteDiwaliSequence;
window.diwaliPost = diwaliPost;
