/* Reports and feedback (redesign R3.3): the behaviour of views/user-reports.ejs, the old page's logic in plain words.
   - A new report: what it is about (any), a few words, what happened, more, a name and a contact; the labels follow
     the first choice (a missing bhajan asks for its title). Sent to /api/reports/submit; the ticket code is kept on
     this phone (bp_my_report_tickets) and shown with a Copy button.
   - This phone's tickets (/api/reports/my-reports, by the kept codes and the device id), each with its state and the
     coordinators' reply; a reply read here is marked seen. A ticket can also be found by its code.
   window.BPMyReports.init(root) runs when the page is set up (script.js's initPageEnhancements). */
(function () {
  "use strict";

  if (window.BPMyReports) return;

  const TICKETS_KEY = "bp_my_report_tickets";
  const CAT_LABELS = {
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
  const STATUS = {
    pending: ["sd-status--open", "Waiting"],
    under_review: ["sd-status--open", "Being checked"],
    resolved: ["sd-status--published", "Fixed"],
    closed: ["sd-status--locked", "Closed"]
  };
  // The labels follow the first thing chosen.
  const LABELS = {
    missing_bhajan: ["The bhajan's title", "What you know of it: its words, deity, raag or pitch", "Anything more: a link, a recording (optional)"],
    app_bug: ["What went wrong, in a few words", "Which page, what you tapped, and what happened", "Your phone and browser (optional)"],
    suggestion: ["Your idea, in a few words", "How it would help singers or coordinators", "Anything more (optional)"],
    "": ["In a few words", "What happened, or what is missing", "Anything more (optional)"]
  };

  const slot = (node, name) => node.querySelector('[data-slot="' + name + '"]');

  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function keptTickets() {
    try {
      const list = JSON.parse(localStorage.getItem(TICKETS_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function keepTicket(code, first) {
    if (!code) return;
    try {
      const list = keptTickets();
      if (list.indexOf(code) !== -1) return;
      if (first) list.unshift(code);
      else list.push(code);
      localStorage.setItem(TICKETS_KEY, JSON.stringify(list));
    } catch (_) {}
  }

  function deviceId() {
    try {
      return localStorage.getItem("bp_device_id") || "";
    } catch (_) {
      return "";
    }
  }

  function show(el, text) {
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function init(scope) {
    const root =
      scope && scope.nodeType === 1 && scope.matches("[data-reports-root]")
        ? scope
        : scope && scope.querySelector
          ? scope.querySelector("[data-reports-root]")
          : null;
    if (!root || root.getAttribute("data-ready") === "1") return;
    root.setAttribute("data-ready", "1");
    const $ = (id) => root.querySelector("#" + id);
    const composer = $("generalReportComposer");
    const form = $("generalReportForm");
    const newBtn = $("toggleGeneralReportBtn");

    function syncLabels() {
      const first = (root.querySelector('input[name="genCat"]:checked') || {}).value || "";
      const words = LABELS[first] || LABELS[""];
      $("genReportSubjectLabel").textContent = words[0];
      root.querySelector('label[for="genReportDescription"]').textContent = words[1];
      $("genReportSuggestionLabel").textContent = words[2];
    }

    function openComposer(open) {
      composer.hidden = !open;
      if (newBtn) {
        newBtn.hidden = open;
        newBtn.setAttribute("aria-expanded", open ? "true" : "false");
      }
      if (open) {
        const title = $("genReportTitle");
        if (title) title.focus({ preventScroll: true });
        composer.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } else if (newBtn) {
        newBtn.focus();
      }
    }

    function againComposer() {
      form.reset();
      form.hidden = false;
      $("genReportSuccess").hidden = true;
      show($("genReportError"), "");
      syncLabels();
    }

    // ---------------------------------------------------------------- tickets
    function card(t) {
      const node = $("ticketTemplate").content.firstElementChild.cloneNode(true);
      const st = STATUS[t.status] || STATUS.pending;
      slot(node, "code").textContent = t.ticket_code || "";
      const status = slot(node, "status");
      status.classList.add(st[0]);
      status.textContent = st[1];
      slot(node, "type").textContent = t.report_type === "general" ? "General / App" : "Songbook";
      slot(node, "date").textContent = t.created_at ? new Date(t.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
      const title = slot(node, "title");
      title.textContent = t.bhajan_title || "";
      if (t.master_id) title.setAttribute("href", "/bhajan/" + (Number(t.master_id) || 0));
      const cats = Array.isArray(t.categories) ? t.categories : [];
      const catsEl = slot(node, "cats");
      catsEl.textContent = cats.map((c) => CAT_LABELS[c] || c).join(" · ");
      catsEl.hidden = !cats.length;
      slot(node, "description").textContent = t.description || "";
      if (t.suggested_correction) {
        const more = slot(node, "suggestion");
        more.textContent = (t.report_type === "general" ? "More: " : "The right version: ") + t.suggested_correction;
        more.hidden = false;
      }
      if (t.admin_response) {
        slot(node, "reply-by").textContent = "Reply from " + (t.reviewed_by || "the coordinators");
        slot(node, "reply-text").textContent = t.admin_response;
        slot(node, "reply").hidden = false;
      }
      return node;
    }

    function showTickets(list) {
      const ul = $("ticketsList");
      $("ticketsLoading").hidden = true;
      ul.replaceChildren();
      list.forEach((t) => ul.appendChild(card(t)));
      ul.hidden = !list.length;
      $("emptyTicketsState").hidden = list.length > 0;
      const count = $("ticketCountBadge");
      count.textContent = list.length ? "(" + list.length + ")" : "";
      count.hidden = !list.length;
    }

    async function loadTickets() {
      const q = new URLSearchParams();
      const kept = keptTickets();
      if (kept.length) q.set("tickets", kept.join(","));
      const device = deviceId();
      if (device) q.set("visitor_id", device);
      try {
        const res = await fetch("/api/reports/my-reports?" + q.toString(), { credentials: "same-origin", headers: { Accept: "application/json" } });
        const data = await res.json();
        const list = Array.isArray(data.reports) ? data.reports : [];
        list.forEach((t) => keepTicket(t.ticket_code, false));
        showTickets(list);
        list.forEach((t) => {
          if (t.admin_response && !t.user_viewed_reply) {
            fetch("/api/reports/ticket/" + encodeURIComponent(t.ticket_code) + "/seen", {
              method: "POST",
              credentials: "same-origin",
              headers: { "X-CSRF-Token": csrfToken() }
            }).catch(() => {});
          }
        });
      } catch (_) {
        $("ticketsLoading").hidden = true;
        show($("ticketsError"), "Your tickets could not load. Check the connection and open this page again.");
      }
    }

    async function findTicket(e) {
      e.preventDefault();
      const input = $("ticketCodeInput");
      const code = input.value.trim().toUpperCase();
      if (!code) return;
      show($("ticketsError"), "");
      try {
        const res = await fetch("/api/reports/ticket/" + encodeURIComponent(code), { credentials: "same-origin", headers: { Accept: "application/json" } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data || !data.ticket_code) {
          show($("ticketsError"), "No ticket " + code + ". Check the code and try again.");
          return;
        }
        keepTicket(data.ticket_code, true);
        showTickets([data]);
      } catch (_) {
        show($("ticketsError"), "No connection. Try again.");
      }
    }

    // ---------------------------------------------------------------- a new report
    async function send(e) {
      e.preventDefault();
      const btn = $("submitGeneralReportBtn");
      const error = $("genReportError");
      show(error, "");
      const cats = Array.from(root.querySelectorAll('input[name="genCat"]:checked')).map((cb) => cb.value);
      const value = (id) => ($(id).value || "").trim();
      const desc = value("genReportDescription");
      if (!desc) {
        show(error, "Say what happened, or what is missing, so the coordinators can help.");
        return;
      }
      let page = value("genPageContext");
      if (!page && document.referrer) {
        try {
          const ref = new URL(document.referrer);
          if (ref.origin === window.location.origin) page = ref.pathname;
        } catch (_) {}
      }
      btn.disabled = true;
      btn.textContent = "Sending…";
      try {
        const res = await fetch("/api/reports/submit", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
          body: JSON.stringify({
            report_type: "general",
            subject: value("genReportSubject"),
            bhajan_title: value("genReportSubject"),
            categories: cats.length ? cats : ["general_other"],
            description: desc,
            suggested_correction: value("genReportSuggestion"),
            reporter_name: value("genReporterName"),
            reporter_contact: value("genReporterContact"),
            visitor_id: deviceId(),
            page_context: page
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "");
        const code = data.ticket_code || (data.ticket && data.ticket.ticket_code) || "";
        keepTicket(code, true);
        $("genCreatedTicketCode").textContent = code || "Saved";
        form.hidden = true;
        $("genReportSuccess").hidden = false;
        loadTickets();
      } catch (err) {
        show(error, (err && err.message) || "The report did not go. Try again.");
      } finally {
        btn.disabled = false;
        btn.textContent = "Send the report";
      }
    }

    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el || !root.contains(el)) return;
      switch (el.getAttribute("data-action")) {
        case "report-new":
          againComposer();
          openComposer(true);
          break;
        case "report-cancel":
          openComposer(false);
          break;
        case "report-again":
          againComposer();
          break;
        case "report-copy": {
          const code = $("genCreatedTicketCode").textContent.trim();
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(code).then(() => {
              el.textContent = "Copied";
              setTimeout(() => {
                el.textContent = "Copy the code";
              }, 1800);
            }, () => {});
          }
          break;
        }
        default:
          break;
      }
    });
    root.addEventListener("change", (e) => {
      if (e.target.name === "genCat") syncLabels();
    });
    form.addEventListener("submit", send);
    $("searchTicketForm").addEventListener("submit", findTicket);

    syncLabels();
    loadTickets();
  }

  window.BPMyReports = { init };
})();
