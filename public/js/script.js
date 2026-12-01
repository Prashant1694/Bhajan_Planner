// ============================================================================
// Global Client Utilities & Page Enhancements — Bhajan Planner (v6.0)
// Safe for both Single-DOM App Shell (idempotent initPageEnhancements) and
// Standalone / Admin Portal views.
// ============================================================================

// Track page visibility to pause GPU animations when hidden
document.addEventListener("visibilitychange", function () {
  document.documentElement.classList.toggle("bp-tab-hidden", document.hidden);
});

// Global Safe HTML Escaping Utility
function escapeHTML(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
window.escapeHTML = escapeHTML;

function getGlobalCsrfToken() {
  const meta = document.querySelector('meta[name="csrf-token"]');
  return (meta && meta.getAttribute("content")) || window.csrfToken || "";
}

// Universal CSRF header injection for non-GET fetch requests and form submissions
(function () {
  function ensureFormCsrfToken(form) {
    if (!form || form.tagName !== "FORM") return;
    const method = String(form.getAttribute("method") || form.method || "GET").toUpperCase();
    if (["POST", "PUT", "PATCH", "DELETE"].indexOf(method) === -1) return;

    const rawAction = form.getAttribute("action");
    if (rawAction) {
      try {
        if (new URL(rawAction, window.location.origin).origin !== window.location.origin) return;
      } catch (_) {
        return;
      }
    }

    const token = getGlobalCsrfToken();
    if (!token) return;

    let input = form.querySelector('input[name="_csrf"]');
    if (!input) {
      input = document.createElement("input");
      input.type = "hidden";
      input.name = "_csrf";
      form.appendChild(input);
    }
    input.value = token;
  }

  if (typeof HTMLFormElement !== "undefined" && HTMLFormElement.prototype) {
    const originalFormSubmit = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function () {
      ensureFormCsrfToken(this);
      return originalFormSubmit.apply(this, arguments);
    };
  }

  // The token is only for this site: a cross-origin request (e.g. the presigned PUT to Cloudflare R2)
  // must not carry it, both to keep it private and because the extra header fails the CORS preflight.
  function isSameOriginRequest(url) {
    try {
      const raw = typeof Request !== "undefined" && url instanceof Request ? url.url : String(url);
      return new URL(raw, window.location.href).origin === window.location.origin;
    } catch (_) {
      return false;
    }
  }

  const originalFetch = window.fetch;
  window.fetch = function (url, options) {
    const opts = Object.assign({}, options || {});
    const method = (opts.method || "GET").toUpperCase();
    if (["POST", "PUT", "PATCH", "DELETE"].indexOf(method) !== -1 && isSameOriginRequest(url)) {
      const token = getGlobalCsrfToken();
      if (token) {
        if (opts.headers instanceof Headers) {
          if (!opts.headers.has("X-CSRF-Token")) {
            opts.headers.append("X-CSRF-Token", token);
          }
        } else if (Array.isArray(opts.headers)) {
          if (!opts.headers.some((h) => h[0].toLowerCase() === "x-csrf-token")) {
            opts.headers.push(["X-CSRF-Token", token]);
          }
        } else {
          opts.headers = Object.assign({}, opts.headers || {});
          if (!opts.headers["X-CSRF-Token"] && !opts.headers["x-csrf-token"]) {
            opts.headers["X-CSRF-Token"] = token;
          }
        }
      }
    }
    const sent = originalFetch.call(this, url, opts);
    // Every answer of this site names its build: the app shell opens a newer one at the next navigation.
    if (isSameOriginRequest(url)) {
      sent.then(
        (res) => {
          const version = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("X-App-Version") : null;
          if (version && window.AppShell && typeof window.AppShell.noteServerVersion === "function") {
            window.AppShell.noteServerVersion(version);
          }
        },
        () => {}
      );
    }
    // A change sent to the server (a bookmark, a report, a form): pages kept by the app shell may now be out
    // of date, so its page cache is emptied once the answer comes (audit P4.2). Activity pings do not count.
    if (["POST", "PUT", "PATCH", "DELETE"].indexOf(method) !== -1 && isSameOriginRequest(url) && !isActivityPing(url)) {
      sent.then(
        () => {
          if (window.AppShell && typeof window.AppShell.invalidateCache === "function") window.AppShell.invalidateCache();
        },
        () => {}
      );
    }
    return sent;
  };

  function isActivityPing(url) {
    try {
      const raw = typeof Request !== "undefined" && url instanceof Request ? url.url : String(url);
      return new URL(raw, window.location.href).pathname.indexOf("/api/activity/") === 0;
    } catch {
      return false;
    }
  }

  // Bubble-phase submit guard: runs only if validation & shell router did NOT call preventDefault()
  document.addEventListener("submit", function (e) {
    if (e.defaultPrevented) return;
    const form = e.target;
    if (!form || form.tagName !== "FORM") return;
    const method = (form.method || "GET").toUpperCase();
    if (["POST", "PUT", "PATCH", "DELETE"].indexOf(method) !== -1) {
      if (form.dataset.submitting === "true") {
        e.preventDefault();
        return;
      }
      form.dataset.submitting = "true";

      ensureFormCsrfToken(form);

      const submitBtn = form.querySelector('button[type="submit"], input[type="submit"]');
      if (submitBtn) {
        setTimeout(() => {
          submitBtn.disabled = true;
          submitBtn.style.opacity = "0.7";
          submitBtn.style.cursor = "wait";
        }, 10);
      }
      setTimeout(() => {
        delete form.dataset.submitting;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.style.opacity = "";
          submitBtn.style.cursor = "";
        }
      }, 6000);
    }
  });
})();

// The theme (applyTheme, toggleTheme; Auto by the sun, redesign R0.5): public/js/ui/theme-init.js, in <head> of both
// layouts (audit P4.11).

// Legacy Admin Tab Switcher (only defined when not inside Single-DOM AppShell)
function switchAdminSubTab(tabName, element) {
  document.querySelectorAll(".tab-content").forEach((tab) => tab.classList.remove("active"));
  document.querySelectorAll(".tab").forEach((tab) => tab.classList.remove("active"));
  const target = document.getElementById(tabName);
  if (target) target.classList.add("active");
  if (element) {
    element.classList.add("active");
  }
}
if (!window.AppShell && typeof window.switchTab !== "function") {
  window.switchTab = switchAdminSubTab;
}

// ============================================================================
// IDEMPOTENT MODAL ENHANCEMENTS (Works on initial load & Shell mount)
// ============================================================================
// The open-modal scroll lock, moving modals to <body> and drag-to-dismiss are native-ui.js's (one observer, one
// drag gesture; this file had a second of each: audit P4.8).
function initModalEnhancements(root) {
  const scope = root || document;

  scope.querySelectorAll(".modal").forEach((modal) => {
    if (modal.dataset.modalEnhanced === "1") return;
    modal.dataset.modalEnhanced = "1";

    modal.addEventListener("click", function (e) {
      if (e.target === this) {
        this.classList.remove("show");
        if (this.id === "detailsModal") this.style.display = "none";
      }
    });
  });

  const hasOpenModal = document.querySelector(".modal.show") !== null;
  document.body.classList.toggle("modal-open", hasOpenModal);
}

// url: the page's own address when the app shell mounts it. The rebuilt pages' own behaviour is in their own files,
// which those pages load: the Mark page's public/js/mark.js (redesign R2.3), the Songbook's public/js/songbook.js,
// a bhajan's page's public/js/bhajan-page.js (R2.5), My Hub's public/js/hub.js and the reminders' reminders.js (R2.7),
// the Archives' public/js/archives.js (R3.2), the reports page's public/js/my-reports.js (R3.3).
function initPageEnhancements(root, url) {
  initModalEnhancements(root);
  if (window.BPMark && typeof window.BPMark.init === "function") window.BPMark.init(root, url);
  if (window.BPSongbook && typeof window.BPSongbook.init === "function") window.BPSongbook.init(root);
  if (window.BPBhajanPage && typeof window.BPBhajanPage.init === "function") window.BPBhajanPage.init(root);
  if (window.BPHub && typeof window.BPHub.init === "function") window.BPHub.init(root);
  if (window.BPReminders && typeof window.BPReminders.init === "function") window.BPReminders.init(root);
  if (window.BPArchives && typeof window.BPArchives.init === "function") window.BPArchives.init(root);
  if (window.BPMyReports && typeof window.BPMyReports.init === "function") window.BPMyReports.init(root);
}
window.initPageEnhancements = initPageEnhancements;

// Global Escape key closes any open .modal.show
window.addEventListener("keydown", function (event) {
  if (event.key === "Escape") {
    document.querySelectorAll(".modal.show").forEach((m) => {
      m.classList.remove("show");
      if (m.id === "detailsModal") m.style.display = "none";
    });
  }
});

// ============================================================================
// ADMIN PORTAL & TABLE UTILITIES
// ============================================================================
function bindAdminSidebar() {
  const sidebar = document.getElementById("adminSidebar");
  const sidebarToggle = document.getElementById("sidebarToggle");
  const mobileSidebarToggle = document.getElementById("mobileSidebarToggle");
  const sidebarOverlay = document.getElementById("sidebarOverlay");
  if (!sidebar) return;

  const desktopQuery = window.matchMedia("(min-width: 1025px)");

  function applyDesktopSidebarState(state, persist = false) {
    // "hover" = compact rail that expands only while hovered/focused.
    // "pinned" = full-width sidebar that remains open.
    const hoverMode = state === "hover";
    document.body.classList.toggle("sidebar-collapsed", hoverMode);
    document.body.classList.toggle("sidebar-pinned-open", !hoverMode);
    if (sidebarToggle) {
      sidebarToggle.setAttribute("aria-expanded", String(!hoverMode));
      sidebarToggle.setAttribute("aria-label", hoverMode ? "Pin sidebar open" : "Collapse to hover sidebar");
      sidebarToggle.title = hoverMode ? "Pin sidebar open" : "Collapse to hover sidebar";
    }
    if (persist) {
      try { localStorage.setItem("admin_sidebar_mode", state); } catch (_) {}
    }
  }

  // Restore the desktop preference. Migrate the previous boolean setting so
  // existing users keep their compact/full-width preference.
  if (desktopQuery.matches) {
    let savedMode = null;
    try {
      savedMode = localStorage.getItem("admin_sidebar_mode");
      if (!savedMode) {
        const legacy = localStorage.getItem("admin_sidebar_collapsed");
        if (legacy === "true") savedMode = "hover";
        else if (legacy === "false") savedMode = "pinned";
      }
    } catch (_) {}
    applyDesktopSidebarState(savedMode === "hover" ? "hover" : "pinned");
  } else {
    document.body.classList.remove("sidebar-collapsed", "sidebar-pinned-open");
  }

  window.toggleAdminSidebar = function (e) {
    if (e) {
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
    }
    if (!desktopQuery.matches) {
      window.closeMobileSidebar();
      return;
    }
    // Clicking the toggle while the hover-expanded rail is open pins it.
    // Clicking again returns to the compact hover-to-expand rail.
    const nextMode = document.body.classList.contains("sidebar-collapsed") ? "pinned" : "hover";
    applyDesktopSidebarState(nextMode, true);
  };

  window.toggleMobileSidebar = function (e) {
    if (e) {
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
    }
    const now = Date.now();
    if (window._lastMobileSidebarToggle && now - window._lastMobileSidebarToggle < 250) return;
    window._lastMobileSidebarToggle = now;
    document.body.classList.toggle("mobile-sidebar-open");
  };

  window.closeMobileSidebar = function (e) {
    if (e && e.preventDefault) e.preventDefault();
    document.body.classList.remove("mobile-sidebar-open");
  };

  if (!window._adminGlobalHandlersBound) {
    if (sidebarToggle && !sidebarToggle._sidebarBound) {
      sidebarToggle._sidebarBound = true;
      sidebarToggle.addEventListener("click", window.toggleAdminSidebar);
    }

    if (mobileSidebarToggle && !mobileSidebarToggle._mobileBound) {
      mobileSidebarToggle._mobileBound = true;
      mobileSidebarToggle.addEventListener("click", window.toggleMobileSidebar);
    }
  }

  if (sidebarOverlay && !sidebarOverlay._overlayBound) {
    sidebarOverlay._overlayBound = true;
    sidebarOverlay.addEventListener("click", window.closeMobileSidebar);
  }

  document.querySelectorAll(".sidebar-nav a, .sidebar-footer a").forEach((link) => {
    if (!link._sidebarCloseBound) {
      link._sidebarCloseBound = true;
      link.addEventListener("click", () => {
        if (!desktopQuery.matches) window.closeMobileSidebar();
      });
    }
  });

  if (!window._adminResizeBound) {
    window._adminResizeBound = true;
    window.addEventListener("resize", () => {
      if (desktopQuery.matches) {
        window.closeMobileSidebar();
        let savedMode = "pinned";
        try { savedMode = localStorage.getItem("admin_sidebar_mode") || "pinned"; } catch (_) {}
        applyDesktopSidebarState(savedMode === "hover" ? "hover" : "pinned");
      } else {
        document.body.classList.remove("sidebar-collapsed", "sidebar-pinned-open");
      }
    });
  }
}

function initAdminPortal() {
  try {
    initPageEnhancements(document);
  } catch (err) {
    console.warn("initPageEnhancements error:", err);
  }

  bindAdminSidebar();

  if (
    new URLSearchParams(window.location.search).get("copy") === "true" &&
    typeof openCopySessionModal === "function"
  ) {
    setTimeout(openCopySessionModal, 0);
  }

  // Drag & Drop Sequence Reordering (Admin Date View)
  const sortableBody = document.getElementById("sortable-body");
  if (sortableBody) {
    let draggedRow = null;
    let touchRow = null;

    const updateRowIndexNumbers = () => {
      sortableBody.querySelectorAll("tr[data-id]").forEach((row, index) => {
        const numEl = row.querySelector(".row-num");
        if (numEl) numEl.textContent = index + 1;
      });
    };

    sortableBody.addEventListener("dragstart", (e) => {
      draggedRow = e.target.closest("tr");
      if (!draggedRow) return;
      e.dataTransfer.effectAllowed = "move";
      setTimeout(() => (draggedRow.style.opacity = "0.5"), 0);
    });

    sortableBody.addEventListener("dragover", (e) => {
      e.preventDefault();
      const targetRow = e.target.closest("tr");
      if (targetRow && targetRow !== draggedRow && targetRow.parentNode === sortableBody) {
        const rect = targetRow.getBoundingClientRect();
        const next = (e.clientY - rect.top) / (rect.bottom - rect.top) > 0.5;
        sortableBody.insertBefore(draggedRow, next ? targetRow.nextSibling : targetRow);
        updateRowIndexNumbers();
        const saveBtn = document.getElementById("saveOrderBtn");
        if (saveBtn) saveBtn.style.display = "inline-block";
      }
    });

    sortableBody.addEventListener("dragend", () => {
      if (draggedRow) draggedRow.style.opacity = "1";
      updateRowIndexNumbers();
    });

    sortableBody.addEventListener(
      "touchstart",
      (e) => {
        const handle = e.target.closest(".drag-handle");
        if (!handle) return;
        touchRow = e.target.closest("tr");
        if (!touchRow) return;
        touchRow.style.opacity = "0.6";
        touchRow.style.background = "var(--success-bg)";
      },
      { passive: true }
    );

    sortableBody.addEventListener(
      "touchmove",
      (e) => {
        if (!touchRow) return;
        const currentY = e.touches[0].clientY;
        const elementUnderTouch = document.elementFromPoint(e.touches[0].clientX, currentY);
        if (!elementUnderTouch) return;
        const targetRow = elementUnderTouch.closest("#sortable-body tr[data-id]");
        if (targetRow && targetRow !== touchRow) {
          const rect = targetRow.getBoundingClientRect();
          const next = (currentY - rect.top) / (rect.bottom - rect.top) > 0.5;
          sortableBody.insertBefore(touchRow, next ? targetRow.nextSibling : targetRow);
          updateRowIndexNumbers();
          const saveBtn = document.getElementById("saveOrderBtn");
          if (saveBtn) saveBtn.style.display = "inline-block";
        }
      },
      { passive: true }
    );

    sortableBody.addEventListener("touchend", () => {
      if (touchRow) {
        touchRow.style.opacity = "1";
        touchRow.style.background = "";
        touchRow = null;
        updateRowIndexNumbers();
      }
    });
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initAdminPortal);
} else {
  initAdminPortal();
}

let filterTableTimeout;
function filterTable() {
  clearTimeout(filterTableTimeout);
  filterTableTimeout = setTimeout(() => {
    const inputs = document.querySelectorAll("#dbTable .filter-input");
    const table = document.getElementById("dbTable");
    if (!table) return;
    const tr = table.getElementsByTagName("tr");

    for (let i = 2; i < tr.length; i++) {
      let rowVisible = true;
      for (let j = 0; j < inputs.length; j++) {
        const filter = inputs[j].value.toUpperCase();
        const td = tr[i].getElementsByTagName("td")[j];
        if (td) {
          const txtValue = td.textContent || td.innerText;
          if (txtValue.toUpperCase().indexOf(filter) === -1) {
            rowVisible = false;
            break;
          }
        }
      }
      tr[i].style.display = rowVisible ? "" : "none";
    }
  }, 200);
}
window.filterTable = filterTable;

// Admin Calendar Modal Logic
let currentAdminDate = null;

function openAdminDateModal(date, type, description) {
  currentAdminDate = date;
  document.getElementById("adminModalDate").textContent = "Manage " + date;
  document.getElementById("permDescription").value = description || "";
  document.getElementById("adminDateModal").classList.add("show");
}
window.openAdminDateModal = openAdminDateModal;

function closeAdminModal() {
  document.getElementById("adminDateModal")?.classList.remove("show");
}
window.closeAdminModal = closeAdminModal;

function viewAdminDate() {
  if (currentAdminDate) window.location.href = "/admin/date/" + currentAdminDate;
}
window.viewAdminDate = viewAdminDate;

function updatePermission(type) {
  if (!currentAdminDate) return;
  const description = document.getElementById("permDescription").value.trim();

  if (type !== "clear" && !description) {
    alert("Description is mandatory for Special/Festival sessions.");
    return;
  }

  fetch("/admin/permission", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ date: currentAdminDate, type, description })
  })
    .then((res) => {
      if (res.status === 401) {
        alert("Your admin session has expired. Please log in again.");
        window.location.href = "/admin-login";
        return null;
      }
      return res.json();
    })
    .then((data) => {
      if (!data) return;
      if (data.success) location.reload();
      else alert(data.error || "Error updating permission");
    })
    .catch((err) => alert("Network error updating permission: " + err.message));
}
window.updatePermission = updatePermission;

// Missing Bhajan Catcher Modals
function openMissingBhajanModal(title) {
  document.getElementById("mbTitle").value = title;
  document.getElementById("mbDeity").value = "Sai";
  document.getElementById("mbTempo").value = "Medium";
  document.getElementById("mbRaga").value = "";
  document.getElementById("mbShruti").value = "";
  document.getElementById("mbShrutiFemale").value = "";
  document.getElementById("mbLevel").value = "";
  document.getElementById("missingBhajanModal").classList.add("show");
}
window.openMissingBhajanModal = openMissingBhajanModal;

function closeMissingBhajanModal() {
  document.getElementById("missingBhajanModal")?.classList.remove("show");
}
window.closeMissingBhajanModal = closeMissingBhajanModal;

async function reconcileBhajan(submittedTitle, action, masterBhajanId) {
  if (action === "link") {
    const ok = window.BPSheet
      ? await window.BPSheet.confirm(`Link all historical submissions of "${submittedTitle}" to the master bhajan? This will update all matching session records.`)
      : confirm(
          `Link all historical submissions of:\n\n"${submittedTitle}"\n\n...to the master bhajan? This will update all matching session records.`
        );
    if (!ok) return;
  }

  fetch("/api/admin/reconcile-bhajan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      submitted_title: submittedTitle,
      action,
      master_bhajan_id: masterBhajanId
    })
  })
    .then((res) => res.json())
    .then((data) => {
      if (data.success) {
        if (action === "link") {
          alert(
            `Done! Updated ${data.updatedCount} session record(s) to use master title:\n"${data.masterTitle}"`
          );
          const card = document.getElementById("card-" + encodeURIComponent(submittedTitle));
          if (card) card.remove();
        }
      } else {
        alert("Error: " + (data.error || "Unknown error"));
      }
    })
    .catch((err) => alert("Request failed: " + err.message));
}
window.reconcileBhajan = reconcileBhajan;

function saveMissingBhajan() {
  const data = {
    title: document.getElementById("mbTitle").value,
    deity: document.getElementById("mbDeity").value,
    tempo: document.getElementById("mbTempo").value,
    raga: document.getElementById("mbRaga").value,
    shruti: document.getElementById("mbShruti").value,
    shruti_female: document.getElementById("mbShrutiFemale").value,
    level: document.getElementById("mbLevel").value
  };
  fetch("/api/add-master-bhajan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  })
    .then((res) => res.json())
    .then((result) => {
      if (result.success) {
        alert("Successfully added to Master Database!");
        location.reload();
      } else {
        alert("Error adding to Master DB: " + result.error);
      }
    });
}
window.saveMissingBhajan = saveMissingBhajan;

function saveDeityRules() {
  const table = document.getElementById("rulesTable");
  const date = document.getElementById("ruleDate")?.value;
  if (!table) return;

  const rules = [];
  const trs = table.getElementsByTagName("tbody")[0].getElementsByTagName("tr");

  // An empty field goes as null: the server reads it as the default (audit P6.2).
  const readLimit = (input) => {
    const n = parseInt(input.value, 10);
    return Number.isNaN(n) ? null : n;
  };
  for (const tr of trs) {
    const deity = tr.querySelector(".rule-deity").value;
    rules.push({
      deity_name: deity,
      min_required: readLimit(tr.querySelector(".rule-min")),
      max_allowed: readLimit(tr.querySelector(".rule-max"))
    });
  }

  fetch("/admin/update-rules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rules, date })
  })
    .then((res) => res.json())
    .then((data) => {
      if (data.success) {
        alert(data.message);
        window.location.href = date === "default" ? "/admin" : "/admin/date/" + date;
      } else {
        alert("Error: " + data.error);
      }
    });
}
window.saveDeityRules = saveDeityRules;

function getWesternScale(indianScale) {
  if (!indianScale || indianScale === "-" || indianScale === "Not specified") return "-";
  const match = indianScale
    .toString()
    .trim()
    .match(/^([\d.]+)\s*([PMpm])?.*$/);
  if (!match) return "-";
  const numMap = {
    1: 0,
    1.5: 1,
    2: 2,
    2.5: 3,
    3: 4,
    4: 5,
    4.5: 6,
    5: 7,
    5.5: 8,
    6: 9,
    6.5: 10,
    7: 11
  };
  if (numMap[match[1]] === undefined) return "-";
  let index = numMap[match[1]];
  if ((match[2] || "").toUpperCase() === "M") index = (index + 5) % 12;
  return ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"][index];
}
window.getWesternScale = getWesternScale;

function editMasterRow(id) {
  if (typeof window.openAdminEditBhajanModal === "function") {
    return window.openAdminEditBhajanModal(id);
  }
  const row = document.getElementById(`row-${id}`);
  if (!row) return;
  const cells = row.querySelectorAll(".edit-cell");

  cells.forEach((cell) => {
    const rawVal = cell.textContent || "";
    const currentValue = rawVal.trim() === "-" ? "" : rawVal.trim();
    const fieldName = cell.getAttribute("data-field");
    const safeValue = currentValue.replace(/"/g, "&quot;");
    cell.innerHTML = `<input type="text" id="input-${id}-${fieldName}" value="${safeValue}" class="filter-input" style="width: 100%; padding: 6px 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: 13px;">`;
  });

  const actionCell = row.querySelector(".action-cell");
  if (actionCell) {
    actionCell.innerHTML = `<button class="button" style="padding:6px 12px; font-size:12px; background:#28a745; border:none;" onclick="saveMasterRow(${id})">Save</button>`;
  }
}
window.editMasterRow = editMasterRow;

function saveMasterRow(id) {
  const updatedData = {
    title: document.getElementById(`input-${id}-title`)?.value.trim() || "",
    deity: document.getElementById(`input-${id}-deity`)?.value.trim() || "",
    tempo: document.getElementById(`input-${id}-tempo`)?.value.trim() || "",
    raga: document.getElementById(`input-${id}-raga`)?.value.trim() || "",
    shruti: document.getElementById(`input-${id}-shruti`)?.value.trim() || "",
    shruti_female: document.getElementById(`input-${id}-shruti_female`)?.value.trim() || "",
    level: document.getElementById(`input-${id}-level`)?.value.trim() || ""
  };

  fetch(`/api/admin/update-master-bhajan/${id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updatedData)
  })
    .then((res) => res.json())
    .then((response) => {
      if (response.success) {
        const row = document.getElementById(`row-${id}`);
        if (row) {
          row.setAttribute("data-deity", (updatedData.deity || "").toLowerCase());
          row.querySelectorAll(".edit-cell").forEach((cell) => {
            const fieldName = cell.getAttribute("data-field");
            const val = updatedData[fieldName] || "-";
            if (fieldName === "deity") {
              cell.innerHTML = `<span class="deity-pill">${escapeHTML(val)}</span>`;
            } else {
              cell.textContent = val;
            }
          });
          const actionCell = row.querySelector(".action-cell");
          if (actionCell) {
            const delBtnHtml = window.IS_SUPERADMIN_MASTER_BANK
              ? `<button class="button" style="padding:6px 12px; font-size:12px; background:#e03131; border:none;" onclick="deleteMasterRow(${id})">Del</button>`
              : "";
            actionCell.innerHTML = `<button class="button" style="padding:6px 12px; font-size:12px; background:#4dabf7; border:none; margin-right:4px;" onclick="editMasterRow(${id})">Edit</button>${delBtnHtml}`;
          }
        }
        const westM = document.getElementById(`west-m-${id}`);
        const westF = document.getElementById(`west-f-${id}`);
        if (westM) westM.textContent = getWesternScale(updatedData.shruti);
        if (westF) westF.textContent = getWesternScale(updatedData.shruti_female);
      } else {
        alert("Error: " + response.error);
      }
    })
    .catch(() => alert("Failed to save changes."));
}
window.saveMasterRow = saveMasterRow;

async function deleteMasterRow(id) {
  const ok = window.BPSheet
    ? await window.BPSheet.confirm("Are you sure you want to permanently delete this bhajan from the Master Database?", { isDestructive: true })
    : confirm("Are you sure you want to permanently delete this bhajan from the Master Database?");
  if (!ok) {
    return;
  }
  fetch(`/api/admin/delete-master-bhajan/${id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" }
  })
    .then((res) => res.json())
    .then((response) => {
      if (response.success) {
        document.getElementById(`row-${id}`)?.remove();
        document.getElementById(`card-${id}`)?.remove();
      } else {
        alert("Error: " + response.error);
      }
    })
    .catch(() => alert("Failed to delete."));
}
window.deleteMasterRow = deleteMasterRow;

function sortTable(n, tableId) {
  const table = document.getElementById(tableId);
  if (!table) return;
  const tbody = table.getElementsByTagName("TBODY")[0] || table;
  let switching = true;
  let dir = "asc";
  let switchcount = 0;

  while (switching) {
    switching = false;
    const rows = tbody.getElementsByTagName("TR");
    let shouldSwitch = false;
    let i = 0;

    for (i = 0; i < rows.length - 1; i++) {
      shouldSwitch = false;
      const x = rows[i].getElementsByTagName("TD")[n];
      const y = rows[i + 1].getElementsByTagName("TD")[n];
      if (!x || !y) continue;

      const valX = (
        x.getAttribute("data-sort") || x.innerHTML.replace(/(<([^>]+)>)/gi, "").trim()
      ).toLowerCase();
      const valY = (
        y.getAttribute("data-sort") || y.innerHTML.replace(/(<([^>]+)>)/gi, "").trim()
      ).toLowerCase();

      if ((dir === "asc" && valX > valY) || (dir === "desc" && valX < valY)) {
        shouldSwitch = true;
        break;
      }
    }
    if (shouldSwitch) {
      rows[i].parentNode.insertBefore(rows[i + 1], rows[i]);
      switching = true;
      switchcount++;
    } else if (switchcount === 0 && dir === "asc") {
      dir = "desc";
      switching = true;
    }
  }
}
window.sortTable = sortTable;

function saveReorderSequence() {
  const rows = document.querySelectorAll("#sortable-body tr[data-id]");
  const orderData = Array.from(rows).map((row, index) => ({
    id: parseInt(row.getAttribute("data-id"), 10),
    order: index + 1
  }));

  fetch("/api/admin/reorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderData })
  })
    .then((res) => res.json())
    .then((data) => {
      if (data.success) location.reload();
      else alert("Error saving sequence");
    });
}
window.saveReorderSequence = saveReorderSequence;

function toggleSessionLock(date, isLocked) {
  fetch("/api/admin/toggle-lock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ date, is_locked: isLocked })
  })
    .then((res) => res.json())
    .then((data) => {
      if (data.success) location.reload();
    });
}
window.toggleSessionLock = toggleSessionLock;

function editSinger(id, currentName) {
  const newName = prompt("Edit Singer Name:", currentName);
  if (newName === null || newName.trim() === "") return;
  document.getElementById("edit-input-" + id).value = newName.trim();

  const currentGender = document.getElementById("edit-gender-" + id)?.value || "";
  const newGender = prompt("Set gender (Male, Female, or Other):", currentGender);
  if (newGender === null) return;
  if (!["Male", "Female", "Other"].includes(newGender.trim())) {
    alert("Please enter Male, Female, or Other.");
    return;
  }
  document.getElementById("edit-gender-" + id).value = newGender.trim();
  document.getElementById("edit-form-" + id).submit();
}
window.editSinger = editSinger;

function openCopySessionModal() {
  document.getElementById("copySessionModal")?.classList.add("show");
}
window.openCopySessionModal = openCopySessionModal;

function closeCopySessionModal() {
  document.getElementById("copySessionModal")?.classList.remove("show");
}
window.closeCopySessionModal = closeCopySessionModal;

function submitCopySession() {
  const source_date = document.getElementById("copySourceDate")?.value;
  const target_date = document.getElementById("copyTargetDate")?.value;
  if (!source_date || !target_date) {
    alert("Please choose both dates.");
    return;
  }
  const form = document.createElement("form");
  form.method = "POST";
  form.action = "/admin/copy-session";
  [
    ["source_date", source_date],
    ["target_date", target_date]
  ].forEach(([name, value]) => {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.appendChild(input);
  });
  document.body.appendChild(form);
  form.submit();
}
window.submitCopySession = submitCopySession;

// Real-time Activity & Presence Heartbeat (skips when tab is hidden)
(function () {
  let pageStartTime = Date.now();
  function sendHeartbeat() {
    if (document.hidden) return;
    const elapsedSeconds = Math.round((Date.now() - pageStartTime) / 1000);
    pageStartTime = Date.now();
    fetch("/api/activity/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        page: window.location.pathname + window.location.search,
        duration: elapsedSeconds
      })
    }).catch(() => {});
  }

  function sendOfflineBeacon() {
    if (navigator.sendBeacon) {
      navigator.sendBeacon("/api/activity/offline");
    } else {
      fetch("/api/activity/offline", { method: "POST", keepalive: true }).catch(() => {});
    }
  }

  setInterval(sendHeartbeat, 60000);
  window.addEventListener("pagehide", sendOfflineBeacon);
})();

// Searchable Dropdowns for Master Bhajan Bank Filters
function positionDropdown(menu, btn) {
  const rect = btn.getBoundingClientRect();
  const menuW = parseInt(menu.style.width, 10) || 220;
  const viewportW = window.innerWidth;

  let left = rect.left;
  if (left + menuW > viewportW - 8) left = rect.right - menuW;
  if (left < 8) left = 8;

  menu.style.position = "fixed";
  menu.style.top = rect.bottom + 6 + "px";
  menu.style.left = left + "px";
  menu.style.width = Math.min(menuW, viewportW - 16) + "px";
}

function toggleSearchDropdown(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const menu = container.querySelector(".dd-menu");
  const btn = container.querySelector(".dd-toggle");
  const isOpening = menu.style.display === "none" || menu.style.display === "";

  document.querySelectorAll(".dd-menu").forEach((m) => (m.style.display = "none"));

  if (isOpening) {
    menu.style.display = "block";
    positionDropdown(menu, btn);
    const searchInput = menu.querySelector(".dd-search");
    if (searchInput) {
      searchInput.value = "";
      filterDropdownOptions(containerId);
      setTimeout(() => searchInput.focus(), 50);
    }
  }
}
window.toggleSearchDropdown = toggleSearchDropdown;

["scroll", "resize"].forEach((evt) => {
  window.addEventListener(
    evt,
    () => {
      document.querySelectorAll(".dd-menu").forEach((menu) => {
        if (menu.style.display === "block") {
          const containerId = menu.closest(".searchable-dropdown")?.id;
          if (!containerId) return;
          const btn = document.getElementById(containerId)?.querySelector(".dd-toggle");
          if (btn) positionDropdown(menu, btn);
        }
      });
    },
    { capture: true, passive: true }
  );
});

function filterDropdownOptions(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const searchInput = container.querySelector(".dd-search");
  const filterText = (searchInput?.value || "").toLowerCase().trim();
  container.querySelectorAll(".dd-option").forEach((opt) => {
    opt.style.display = opt.textContent.toLowerCase().includes(filterText) ? "block" : "none";
  });
}
window.filterDropdownOptions = filterDropdownOptions;

function selectDropdownOption(containerId, val, label) {
  const container = document.getElementById(containerId);
  if (!container) return;

  let hiddenInputId = "filterBankDeity";
  if (containerId === "dd-tempo") hiddenInputId = "filterBankTempo";
  if (containerId === "dd-raga") hiddenInputId = "filterBankRaga";

  const hiddenInput = document.getElementById(hiddenInputId);
  if (hiddenInput) {
    hiddenInput.value = val;
    hiddenInput.dispatchEvent(new Event("change"));
  }

  const labelEl = container.querySelector(".dd-label");
  if (labelEl) labelEl.textContent = label;

  const menu = container.querySelector(".dd-menu");
  if (menu) menu.style.display = "none";

  if (typeof window.filterMasterBank === "function") {
    window.filterMasterBank();
  }
}
window.selectDropdownOption = selectDropdownOption;

document.addEventListener("click", function (e) {
  if (!e.target.closest(".searchable-dropdown")) {
    document.querySelectorAll(".dd-menu").forEach((m) => (m.style.display = "none"));
  }
});

// Top Navigation Progress Bar Controller (Standalone / Admin Layout Only)
(function () {
  if (window.AppShell) return;
  const topBar = document.getElementById("top-nav-bar");
  const topFill = document.getElementById("top-nav-fill");
  if (!topBar || !topFill) return;

  let progressTimer = null;
  let safetyTimer = null;
  let currentWidth = 0;

  function finishTopNav() {
    clearTimeout(progressTimer);
    clearTimeout(safetyTimer);
    topFill.style.width = "100%";
    setTimeout(() => {
      topBar.classList.remove("active");
      setTimeout(() => {
        topFill.style.width = "0%";
        currentWidth = 0;
      }, 200);
    }, 150);
  }

  function startTopNav() {
    clearTimeout(progressTimer);
    clearTimeout(safetyTimer);
    topBar.classList.add("active");
    currentWidth = 20;
    topFill.style.width = "20%";

    function step() {
      if (currentWidth < 85) {
        currentWidth += Math.random() * 12 + 6;
        if (currentWidth > 85) currentWidth = 85;
        topFill.style.width = currentWidth + "%";
        progressTimer = setTimeout(step, 140);
      }
    }
    progressTimer = setTimeout(step, 80);
    safetyTimer = setTimeout(finishTopNav, 2500);
  }

  document.addEventListener("click", function (e) {
    if (e.defaultPrevented) return;
    const link = e.target.closest("a");
    if (!link) return;
    const href = link.getAttribute("href");
    if (
      !href ||
      href.startsWith("#") ||
      href.startsWith("javascript:") ||
      href.startsWith("tel:") ||
      href.startsWith("mailto:")
    ) {
      return;
    }
    if (link.target === "_blank" || link.hasAttribute("download")) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (link.origin && link.origin !== window.location.origin) return;
    startTopNav();
  });

  window.addEventListener("pageshow", finishTopNav);
  window.addEventListener("popstate", finishTopNav);
  window.addEventListener("load", finishTopNav);
  document.addEventListener("DOMContentLoaded", finishTopNav);
})();

// ============================================================================
// Responsive Dual-Layout Navigation System (Desktop Top Bar & Mobile Capsule)
// ============================================================================
(function () {
  "use strict";

  let autoCenterRaf = null;
  function autoCenterActivePill() {
    if (autoCenterRaf) cancelAnimationFrame(autoCenterRaf);
    autoCenterRaf = requestAnimationFrame(function () {
      const activePill = document.querySelector(
        ".mobile-bottom-capsule .capsule-pill.active, .mobile-bottom-capsule .nav-tab.active, .native-bottom-nav .active"
      );
      if (activePill && typeof activePill.scrollIntoView === "function") {
        try {
          activePill.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
        } catch (_) {}
      }
    });
  }

  let scrollTicking = false;
  let lastScrolledElevation = null;

  function updateHeaderElevation() {
    const header = document.getElementById("shellTopHeader") || document.querySelector(".shell-top-header");
    if (!header) return;
    const activePane = document.querySelector(".shell-pane.active-pane");
    const paneScroll = activePane ? activePane.scrollTop : 0;
    const windowScroll = window.scrollY || document.documentElement.scrollTop || 0;
    const isScrolled = paneScroll > 8 || windowScroll > 8;
    if (isScrolled !== lastScrolledElevation) {
      lastScrolledElevation = isScrolled;
      header.classList.toggle("scrolled", isScrolled);
      header.classList.toggle("is-scrolled", isScrolled);
    }
  }

  function onThrottledScroll() {
    if (!scrollTicking) {
      scrollTicking = true;
      requestAnimationFrame(function () {
        updateHeaderElevation();
        scrollTicking = false;
      });
    }
  }

  window.addEventListener("scroll", onThrottledScroll, { passive: true });

  window.addEventListener("hashchange", function () {
    if (window.AppShell && typeof window.AppShell.syncNavIndicators === "function") {
      return;
    }
    const hash = window.location.hash;
    if (hash) {
      // Strictly select at most ONE matching desktop nav link
      const desktopLinks = Array.from(document.querySelectorAll(".desktop-nav .nav-link"));
      const matchLink = desktopLinks.find(function (el) {
        const href = el.getAttribute("href") || "";
        return href.endsWith(hash) || href.includes(hash);
      });
      if (matchLink) {
        desktopLinks.forEach(function (el) {
          el.classList.toggle("active", el === matchLink);
          el.setAttribute("aria-current", el === matchLink ? "page" : "false");
        });
      }

      // Strictly select at most ONE matching mobile pill
      const mobilePills = Array.from(document.querySelectorAll(".capsule-pill, .mobile-bottom-capsule .nav-tab"));
      const matchPill = mobilePills.find(function (el) {
        const href = el.getAttribute("href") || "";
        return href.endsWith(hash) || href.includes(hash);
      });
      if (matchPill) {
        mobilePills.forEach(function (el) {
          el.classList.toggle("active", el === matchPill);
          el.setAttribute("aria-current", el === matchPill ? "page" : "false");
        });
      }
      autoCenterActivePill();
    }
  });

  document.addEventListener("click", function (e) {
    const pill = e.target && e.target.closest ? e.target.closest(".capsule-pill, .mobile-bottom-capsule .nav-tab") : null;
    if (pill) {
      setTimeout(autoCenterActivePill, 50);
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      setTimeout(autoCenterActivePill, 100);
      updateHeaderElevation();
    });
  } else {
    setTimeout(autoCenterActivePill, 100);
    updateHeaderElevation();
  }
})();

