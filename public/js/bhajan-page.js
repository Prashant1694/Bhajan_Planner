/* A bhajan's page (redesign R2.5): the behaviour of views/bhajan-details.ejs.
   - The words: larger or smaller, centred or not (both remembered on the device), copy, print.
   - The tanpura in a pitch's key (tanpura.js), from the pitch rows.
   - Save: a sheet with the pitch and notes the singer keeps for the bhajan (their repertoire), or sign-in.
   - Report a mistake: a sheet that ends with a ticket code, kept on the device to follow it (/my-reports); a dot on
     "Your reports" when the admins have replied to one.
   - Listen (2026-12-02): a tap on the recording's picture puts YouTube's own player in its place (youtube-nocookie.com,
     playing); it goes, and the picture comes back, when the app's detail sheet closes (bp:detailclose), and a sound
     file's player pauses.
   window.BPBhajanPage.init(root) runs when the page is set up (script.js's initPageEnhancements): on a first load and
   each time the app shows a bhajan in its detail sheet. */
(function () {
  "use strict";

  if (window.BPBhajanPage) return;

  const SIZE_KEY = "bp_bhajan_lyrics_font_size";
  const ALIGN_KEY = "bp_bhajan_lyrics_alignment";
  const TICKETS_KEY = "bp_my_report_tickets";
  const DEFAULT_SIZE = 20;
  const MIN_SIZE = 14;
  const MAX_SIZE = 36;
  const ready = typeof WeakSet === "function" ? new WeakSet() : null;

  const toast = (message) => {
    if (window.BPUI && typeof window.BPUI.toast === "function") window.BPUI.toast(message);
  };

  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function postJson(url, body) {
    return fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
      body: JSON.stringify(body || {})
    }).then((res) =>
      res
        .json()
        .catch(() => ({}))
        .then((data) => ({ ok: res.ok, status: res.status, data }))
    );
  }

  function openSheet(dialog, opener) {
    if (!dialog) return;
    if (window.BPUI && typeof window.BPUI.openSheet === "function") window.BPUI.openSheet(dialog, opener);
    else if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
  }

  function closeSheet(dialog) {
    if (!dialog) return;
    if (window.BPUI && typeof window.BPUI.closeSheet === "function") window.BPUI.closeSheet(dialog);
    else if (dialog.open) dialog.close();
  }

  // YouTube's player in the box, in place of its picture (YouTube's rules: the player stays visible, nothing over it).
  const PLAYER = /^https:\/\/www\.youtube-nocookie\.com\/embed\/[A-Za-z0-9_-]{11}\?/;
  function listen(el) {
    const box = el.closest(".sd-bhajan__player");
    const src = box ? box.getAttribute("data-embed") || "" : "";
    if (!PLAYER.test(src) || box.querySelector("iframe")) return;
    const frame = document.createElement("iframe");
    frame.className = "sd-bhajan__player-frame";
    frame.src = src;
    frame.title = box.getAttribute("data-title") || "The recording";
    frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    frame.allowFullscreen = true;
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    frame.dataset.testid = "bhajan-recording-player";
    el.hidden = true;
    box.classList.add("is-playing");
    box.appendChild(frame);
    try {
      frame.focus({ preventScroll: true });
    } catch (_) {}
  }

  function stopListening() {
    document.querySelectorAll(".sd-bhajan__player.is-playing").forEach((box) => {
      box.querySelectorAll("iframe").forEach((frame) => frame.remove());
      box.classList.remove("is-playing");
      const start = box.querySelector("[data-action='bhajan-listen']");
      if (start) start.hidden = false;
    });
    document.querySelectorAll("audio.sd-bhajan__audio").forEach((audio) => {
      try {
        audio.pause();
      } catch (_) {}
    });
  }
  window.addEventListener("bp:detailclose", stopListening);

  function readNumber(key, fallback) {
    try {
      const n = parseInt(localStorage.getItem(key) || "", 10);
      return isNaN(n) ? fallback : n;
    } catch (_) {
      return fallback;
    }
  }

  function store(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (_) {}
  }

  // ---------------------------------------------------------------- the words
  function setSize(root, size) {
    const n = Math.max(MIN_SIZE, Math.min(MAX_SIZE, size));
    const words = root.querySelector("#lyricsContainer");
    if (words) words.style.setProperty("--sd-lyrics-size", n + "px");
    const smaller = root.querySelector("#fontDec");
    const larger = root.querySelector("#fontInc");
    if (smaller) smaller.disabled = n <= MIN_SIZE;
    if (larger) larger.disabled = n >= MAX_SIZE;
    root.dataset.size = String(n);
    store(SIZE_KEY, String(n));
  }

  function setCentred(root, centred) {
    const words = root.querySelector("#lyricsContainer");
    if (words) words.classList.toggle("is-centred", centred);
    const btn = root.querySelector("#toggleAlignBtn");
    if (btn) btn.setAttribute("aria-pressed", centred ? "true" : "false");
    store(ALIGN_KEY, centred ? "center" : "left");
  }

  function copyWords(root, btn) {
    const raw = root.querySelector("#rawBhajanData");
    if (!raw) return;
    const words = (raw.content ? raw.content.textContent : raw.textContent || "").trim();
    if (!words) return;
    const title = raw.getAttribute("data-title") || "Bhajan";
    const deity = raw.getAttribute("data-deity") || "";
    const text = title + (deity ? " (" + deity + ")" : "") + "\n\n" + words + "\n\n— Sri Sathya Sai Seva Organisation, Gandhinagar";
    const done = () => {
      toast("The words are copied");
      if (btn) {
        btn.textContent = "Copied";
        setTimeout(() => {
          btn.textContent = "Copy";
        }, 1800);
      }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => toast("The words could not be copied"));
    } else {
      toast("This browser cannot copy here");
    }
  }

  // ---------------------------------------------------------------- Save (the singer's repertoire)
  function showSaved(root, saved) {
    root.dataset.saved = saved ? "1" : "0";
    const btn = root.querySelector("#songbookBtn");
    if (btn) btn.setAttribute("aria-pressed", saved ? "true" : "false");
    const label = root.querySelector("#songbookBtnText");
    if (label) label.textContent = saved ? "Saved" : "Save";
    const remove = root.querySelector("#sbRemoveBtn");
    if (remove) remove.hidden = !saved;
    const save = root.querySelector("#sbSaveBtn");
    if (save) save.textContent = saved ? "Save changes" : "Save";
  }

  // The page may come from the app's cache: the repertoire is asked again.
  function refreshSaved(root) {
    if (root.dataset.singer !== "1") return;
    fetch("/api/singer/songbook/check/" + encodeURIComponent(root.dataset.id), { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then((r) => r.json())
      .then((data) => {
        if (!root.isConnected || !data || !data.loggedIn) return;
        showSaved(root, Boolean(data.bookmarked));
        const b = data.bookmark;
        const scale = root.querySelector("#sbCustomScale");
        const notes = root.querySelector("#sbNotes");
        if (b && scale && b.custom_scale) scale.value = b.custom_scale;
        if (b && notes && typeof b.notes === "string") notes.value = b.notes;
      })
      .catch(() => {});
  }

  async function saveToRepertoire(root, e) {
    e.preventDefault();
    const btn = root.querySelector("#sbSaveBtn");
    const saved = root.dataset.saved === "1";
    const body = {
      master_id: Number(root.dataset.id),
      custom_scale: root.querySelector("#sbCustomScale").value.trim(),
      notes: root.querySelector("#sbNotes").value.trim()
    };
    btn.disabled = true;
    try {
      const res = await postJson(saved ? "/api/singer/songbook/update" : "/api/singer/songbook/toggle", body);
      if (!res.ok) throw new Error(res.data.error || "");
      showSaved(root, true);
      closeSheet(root.querySelector("#songbookModal"));
      toast(saved ? "Your pitch and notes are saved" : "Saved to your repertoire");
      if (window.AppShell && typeof window.AppShell.markStale === "function") window.AppShell.markStale(["hub", "bank"]);
    } catch (err) {
      toast((err && err.message) || "Not saved. Try again.");
    } finally {
      btn.disabled = false;
    }
  }

  async function takeOut(root) {
    const ok =
      window.BPUI && typeof window.BPUI.confirm === "function"
        ? await window.BPUI.confirm({ title: "Take it out of your repertoire?", message: "Your pitch and notes for it go too.", confirmText: "Take it out", isDestructive: true })
        : window.confirm("Take it out of your repertoire?");
    if (!ok) return;
    try {
      const res = await postJson("/api/singer/songbook/toggle", { master_id: Number(root.dataset.id) });
      if (!res.ok) throw new Error(res.data.error || "");
      showSaved(root, false);
      closeSheet(root.querySelector("#songbookModal"));
      toast("Taken out of your repertoire");
      if (window.AppShell && typeof window.AppShell.markStale === "function") window.AppShell.markStale(["hub", "bank"]);
    } catch (err) {
      toast((err && err.message) || "It is still in your repertoire. Try again.");
    }
  }

  // ---------------------------------------------------------------- Report a mistake
  function openReport(root, opener) {
    const dialog = root.querySelector("#reportModal");
    if (!dialog) return;
    root.querySelector("#reportFormBody").hidden = false;
    root.querySelector("#reportSuccessBody").hidden = true;
    openSheet(dialog, opener);
  }

  async function sendReport(root, e) {
    e.preventDefault();
    const form = e.target;
    const btn = root.querySelector("#submitReportBtn");
    const value = (id) => (root.querySelector("#" + id) ? root.querySelector("#" + id).value : "");
    const categories = Array.from(form.querySelectorAll('input[name="reportCat"]:checked')).map((cb) => cb.value);
    if (!categories.length && !value("reportDescription").trim()) {
      toast("Choose what is wrong, or write it down");
      return;
    }
    let visitor = "";
    try {
      visitor = localStorage.getItem("bp_device_id") || "";
    } catch (_) {}
    btn.disabled = true;
    btn.textContent = "Sending…";
    try {
      const res = await postJson("/api/reports/submit", {
        master_id: value("reportMasterId"),
        bhajan_title: value("reportBhajanTitle"),
        categories,
        description: value("reportDescription"),
        suggested_correction: value("reportSuggestion"),
        reporter_name: value("reporterName"),
        reporter_contact: value("reporterContact"),
        visitor_id: visitor
      });
      if (!res.ok || !res.data.ticket) throw new Error(res.data.error || "");
      const code = res.data.ticket.ticket_code;
      try {
        const kept = JSON.parse(localStorage.getItem(TICKETS_KEY) || "[]");
        if (code && kept.indexOf(code) === -1) {
          kept.unshift(code);
          localStorage.setItem(TICKETS_KEY, JSON.stringify(kept));
        }
      } catch (_) {}
      root.querySelector("#createdTicketCode").textContent = code;
      root.querySelector("#reportFormBody").hidden = true;
      root.querySelector("#reportSuccessBody").hidden = false;
      form.reset();
    } catch (err) {
      toast((err && err.message) || "The report did not go. Try again.");
    } finally {
      btn.disabled = false;
      btn.textContent = "Send the report";
    }
  }

  // A dot on "Your reports" when the admins have replied to one sent from this device.
  function checkReplies(root) {
    let tickets = [];
    let visitor = "";
    try {
      tickets = JSON.parse(localStorage.getItem(TICKETS_KEY) || "[]");
      visitor = localStorage.getItem("bp_device_id") || "";
    } catch (_) {}
    if (!Array.isArray(tickets) || (!tickets.length && !visitor)) return;
    const q = [];
    if (tickets.length) q.push("tickets=" + encodeURIComponent(tickets.join(",")));
    if (visitor) q.push("visitor_id=" + encodeURIComponent(visitor));
    fetch("/api/reports/my-reports?" + q.join("&"), { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then((r) => r.json())
      .then((data) => {
        const dot = root.querySelector("#unreadReplyDot");
        if (dot && data && data.has_unread_reply) dot.hidden = false;
      })
      .catch(() => {});
  }

  // ---------------------------------------------------------------- set up
  function init(scope) {
    const root =
      scope && scope.nodeType === 1 && scope.matches("[data-bhajan-root]")
        ? scope
        : scope && scope.querySelector
          ? scope.querySelector("[data-bhajan-root]")
          : null;
    if (!root || (ready && ready.has(root)) || root.dataset.ready === "1") return;
    if (ready) ready.add(root);
    root.dataset.ready = "1";

    let centred = false;
    try {
      centred = localStorage.getItem(ALIGN_KEY) === "center";
    } catch (_) {}
    setSize(root, readNumber(SIZE_KEY, DEFAULT_SIZE));
    setCentred(root, centred);

    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el || !root.contains(el)) return;
      switch (el.getAttribute("data-action")) {
        case "bhajan-font":
          setSize(root, (Number(root.dataset.size) || DEFAULT_SIZE) + (Number(el.getAttribute("data-step")) || 0));
          break;
        case "bhajan-align":
          setCentred(root, el.getAttribute("aria-pressed") !== "true");
          break;
        case "bhajan-copy":
          copyWords(root, el);
          break;
        case "bhajan-print":
          window.print();
          break;
        case "bhajan-tanpura": {
          const note = el.getAttribute("data-pitch") || "";
          if (typeof window.playTanpuraPitch === "function" && note) {
            window.playTanpuraPitch(note);
            toast("Tanpura in " + note);
          }
          break;
        }
        case "bhajan-save":
          openSheet(root.querySelector("#songbookModal"), el);
          break;
        case "bhajan-unsave":
          takeOut(root);
          break;
        case "bhajan-report":
          openReport(root, el);
          break;
        case "bhajan-listen":
          listen(el);
          break;
        default:
          break;
      }
    });
    const songbook = root.querySelector("#songbookForm");
    if (songbook) songbook.addEventListener("submit", (e) => saveToRepertoire(root, e));
    const report = root.querySelector("#bhajanReportForm");
    if (report) report.addEventListener("submit", (e) => sendReport(root, e));

    refreshSaved(root);
    checkReplies(root);
  }

  window.BPBhajanPage = { init };
})();
