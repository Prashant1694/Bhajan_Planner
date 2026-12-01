/* Reports and feedback for the admins (redesign R4.4): the behaviour of views/admin-reports.ejs, the old page's logic
   with no inline handler (the old rows carried each ticket's data in an onclick).
   - A ticket's "Answer" opens its sheet, filled as text from the page's data (#reportsData).
   - The ready answers fill the answer and set the state; Save sends /admin/reports/:id/update.
   - Choosing a kind or a category finds at once (the form's own Find button works without this script). */
(function () {
  "use strict";

  const root = document.querySelector("[data-reports-admin-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const $ = (id) => document.getElementById(id);
  let reports = [];
  try {
    reports = JSON.parse(($("reportsData") || {}).textContent || "[]");
  } catch (_) {
    reports = [];
  }
  const byId = new Map(reports.map((r) => [String(r.id), r]));

  const STATE = {
    pending: ["sd-status--locked", "Waiting"],
    under_review: ["sd-status--open", "Being checked"],
    resolved: ["sd-status--published", "Fixed"],
    closed: ["", "Closed"]
  };
  const CATS = {
    lyrics: "The words",
    scale: "The pitch",
    raga: "The raag",
    deity: "The deity",
    tempo: "The tempo",
    sheet: "The sheet",
    spelling: "A spelling",
    other: "Something else",
    missing_bhajan: "A missing bhajan",
    app_bug: "Something broken",
    suggestion: "An idea",
    session_audio: "The lineup or a recording",
    account_notif: "Signing in or reminders",
    general_other: "Something else"
  };
  // Ready answers: the words and the state they set.
  const QUICK = {
    lyrics: ["Sai Ram! Thank you for pointing this out. The words are corrected in the Songbook.", "resolved"],
    scale: ["Sai Ram! The pitch is corrected in the Songbook.", "resolved"],
    accurate: ["Sai Ram! We checked it against the Prasanthi Mandir recordings: it was right as it is.", "closed"],
    sheet: ["Sai Ram! The sheet is corrected and uploaded again.", "resolved"],
    missing_bhajan: ["Sai Ram! Thank you for telling us. The bhajan is now in the Songbook.", "resolved"],
    app_bug: ["Sai Ram! Thank you for telling us. The fault is fixed.", "resolved"],
    suggestion: ["Sai Ram! Thank you for the idea. We have noted it for a coming update.", "under_review"]
  };

  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }
  function setText(id, text) {
    const el = $(id);
    if (el) el.textContent = text || "";
  }
  function showError(text) {
    const el = $("reportSaveError");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function open(id, opener) {
    const r = byId.get(String(id));
    if (!r) return;
    showError("");
    $("modalReportId").value = String(r.id);
    setText("modalTicketCode", r.ticket_code);
    setText("modalBhajanTitle", r.bhajan_title);
    const st = STATE[r.status] || STATE.pending;
    const badge = $("modalStatusBadge");
    badge.className = "sd-status" + (st[0] ? ` ${st[0]}` : "");
    badge.textContent = st[1];
    setText("modalTypeBadge", r.report_type === "general" ? "About the app" : "About a bhajan");
    setText("modalReporterName", r.reporter_name || "No name given");
    setText("modalReporterContact", r.reporter_contact ? ` · ${r.reporter_contact}` : " · no way to reach them");
    setText("modalCreatedAt", r.created_at ? new Date(r.created_at).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
    setText("modalCategoriesList", (r.categories || []).map((k) => CATS[k] || k).join(" · ") || "Not said");
    $("modalPageContextWrap").hidden = !r.page_context;
    setText("modalPageContext", r.page_context);
    setText("modalDescription", r.description || "–");
    $("modalCorrectionBox").hidden = !r.suggested_correction;
    setText("modalSuggestedCorrection", r.suggested_correction);
    const bhajan = $("modalMasterLink");
    bhajan.hidden = !r.master_id;
    if (r.master_id) bhajan.setAttribute("href", `/bhajan/${Number(r.master_id) || 0}`);
    $("modalStatusSelect").value = r.status || "pending";
    $("modalAdminResponse").value = r.admin_response || "";
    $("modalAdminNotes").value = r.admin_notes || "";
    const sheet = $("reviewModal");
    if (window.BPUI && window.BPUI.openSheet) window.BPUI.openSheet(sheet, opener);
    else if (sheet && sheet.showModal) sheet.showModal();
  }

  async function save(e) {
    e.preventDefault();
    showError("");
    const id = $("modalReportId").value;
    const button = $("saveReportBtn");
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const res = await fetch(`/admin/reports/${encodeURIComponent(id)}/update`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({
          status: $("modalStatusSelect").value,
          admin_response: $("modalAdminResponse").value,
          admin_notes: $("modalAdminNotes").value
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "");
      window.location.reload();
    } catch (err) {
      showError((err && err.message) || "The answer could not be saved. Try again.");
      button.disabled = false;
      button.textContent = "Save and tell the singer";
    }
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el || !root.contains(el)) return;
    const action = el.getAttribute("data-action");
    if (action === "report-open") open(el.getAttribute("data-id"), el);
    else if (action === "report-quick") {
      const quick = QUICK[el.getAttribute("data-quick")];
      if (!quick) return;
      $("modalAdminResponse").value = quick[0];
      $("modalStatusSelect").value = quick[1];
    }
  });
  root.addEventListener("change", (e) => {
    if (e.target.hasAttribute && e.target.hasAttribute("data-autosubmit") && e.target.form) e.target.form.submit();
  });
  const form = $("updateReportForm");
  if (form) form.addEventListener("submit", save);
})();
