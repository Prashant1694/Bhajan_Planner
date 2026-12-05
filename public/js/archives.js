/* The Archives (redesign R3.2): the behaviour of views/database.ejs.
   - Search by bhajan or singer, or choose a date: the sessions and rows that match stay; the rest of the history is
     added first, so all of it is searched.
   - "Show older sessions" adds the next ones from the page's own data (cards cloned from the page's templates and
     filled as text).
   - A recording plays from the start of the session or of a bhajan (the session player: playSessionAudioBtn).
   Words, dates, deity and tempo names: the page's language (window.BPI18n, js.archive.*).
   window.BPArchives.init(root) runs when the page is set up (script.js's initPageEnhancements). */
(function () {
  "use strict";

  if (window.BPArchives) return;

  const BATCH = 12;
  const slot = (node, name) => node.querySelector('[data-slot="' + name + '"]');
  const i18n = () => window.BPI18n || null;
  const t = (key, params) => (i18n() ? i18n().t(key, params) : key);
  const fmt = (n) => (i18n() ? i18n().number(n) : String(n));
  const counted = (key, n, params) => t(key, Object.assign({ count: n, n: fmt(n) }, params || {}));
  const deityName = (v) => (i18n() ? i18n().deity(v) : v);
  const speedName = (v) => {
    const word = i18n() ? i18n().term("speed", v) : v;
    return word === v ? v.charAt(0).toUpperCase() + v.slice(1) : word;
  };
  const dayName = (s) => (i18n() && s.date ? i18n().date(s.date, "long") : s.heading || s.date || "");

  function keyOf(pitch) {
    const p = String(pitch || "").trim();
    if (!p || p === "-") return "";
    const m = p.match(/^([\d.]+)\s*([PMpm])?/);
    const steps = { 1: 0, 1.5: 1, 2: 2, 2.5: 3, 3: 4, 4: 5, 4.5: 6, 5: 7, 5.5: 8, 6: 9, 6.5: 10, 7: 11 };
    if (!m || steps[m[1]] === undefined) return p;
    let i = steps[m[1]];
    if ((m[2] || "").toUpperCase() === "M") i = (i + 5) % 12;
    return p + " · " + ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"][i];
  }

  function rowFor(rowTemplate, b, i, audioUrl) {
    const row = rowTemplate.content.firstElementChild.cloneNode(true);
    row.setAttribute("data-title", String(b.title || "").toLowerCase());
    row.setAttribute("data-singer", String(b.singer_name || "").toLowerCase());
    row.setAttribute("data-deity", String(b.deity || "").toLowerCase());
    slot(row, "num").textContent = String(i + 1);
    const title = slot(row, "title");
    title.textContent = b.title || "";
    if (b.master_id) title.setAttribute("href", "/bhajan/" + (Number(b.master_id) || 0));
    else title.removeAttribute("href");
    slot(row, "meta").textContent = [b.singer_name, b.deity ? deityName(b.deity) : "", b.speed ? speedName(String(b.speed)) : ""].filter(Boolean).join(" · ");
    const key = keyOf(b.scale);
    const keyEl = slot(row, "key");
    keyEl.textContent = key;
    keyEl.hidden = !key;
    const sheet = slot(row, "sheet");
    if (b.sheet_filename) {
      sheet.setAttribute("href", "/sheets/" + encodeURIComponent(b.sheet_filename));
      sheet.hidden = false;
    }
    const ts = b.audioTimestamp;
    if (ts && audioUrl) {
      const play = slot(row, "play");
      const start = Number(ts.start_seconds) || 0;
      play.setAttribute("data-start", String(start));
      play.setAttribute("data-title", b.title || "");
      play.setAttribute("data-singer", b.singer_name || "");
      play.setAttribute("data-url", audioUrl);
      slot(row, "at").textContent = Math.floor(start / 60) + ":" + String(start % 60).padStart(2, "0");
      play.hidden = false;
    }
    return row;
  }

  function sessionFor(root, s) {
    const card = root.querySelector("#archiveSessionTemplate").content.firstElementChild.cloneNode(true);
    const rowTemplate = root.querySelector("#archiveRowTemplate");
    card.setAttribute("data-date", s.date || "");
    const day = dayName(s);
    slot(card, "heading").textContent = day;
    const n = (s.bhajans || []).length;
    slot(card, "count").textContent = counted("js.bank.count", n);
    const audio = s.sessionAudio && s.sessionAudio.audio_url ? s.sessionAudio : null;
    if (audio) {
      const rec = slot(card, "recording");
      rec.setAttribute("data-title", audio.title || t("js.archive.recording"));
      rec.setAttribute("data-singer", day);
      rec.setAttribute("data-url", audio.audio_url);
      rec.hidden = false;
    }
    slot(card, "plan").setAttribute("href", "/plan-view?session_date=" + encodeURIComponent(s.date || ""));
    const rows = slot(card, "rows");
    (s.bhajans || []).forEach((b, i) => rows.appendChild(rowFor(rowTemplate, b, i, audio ? audio.audio_url : "")));
    return card;
  }

  function init(scope) {
    const root =
      scope && scope.nodeType === 1 && scope.matches("[data-archive-root]")
        ? scope
        : scope && scope.querySelector
          ? scope.querySelector("[data-archive-root]")
          : null;
    if (!root || root.getAttribute("data-ready") === "1" || !root.querySelector("#archiveSessionTemplate")) return;
    root.setAttribute("data-ready", "1");
    const $ = (id) => root.querySelector("#" + id);
    const search = $("archiveSearchInput");
    const date = $("historyDateFilter");
    const list = $("archiveSessionsList");
    let rest = [];
    try {
      rest = JSON.parse($("remainingSessionsData").textContent || "[]");
    } catch (_) {
      rest = [];
    }
    let added = 0;

    function addSessions(upTo) {
      const frag = document.createDocumentFragment();
      rest.slice(added, upTo).forEach((s) => frag.appendChild(sessionFor(root, s)));
      list.appendChild(frag);
      added = Math.min(rest.length, upTo);
      const left = rest.length - added;
      const more = $("historyLoadMoreContainer");
      if (more) more.hidden = left <= 0;
      const text = $("historyMoreText");
      if (text) text.textContent = t("js.archive.more", { n: fmt(left) });
    }

    function filter() {
      const query = (search ? search.value : "").trim().toLowerCase();
      const day = (date ? date.value : "").trim();
      const filtering = Boolean(query || day);
      if (filtering && added < rest.length) addSessions(rest.length); // the whole history is searched
      let sessions = 0;
      let bhajans = 0;
      list.querySelectorAll(".history-session").forEach((card) => {
        if (day && card.getAttribute("data-date") !== day) {
          card.hidden = true;
          return;
        }
        let hits = 0;
        card.querySelectorAll(".archive-bhajan-row").forEach((row) => {
          const hit = !query || (row.getAttribute("data-title") || "").includes(query) || (row.getAttribute("data-singer") || "").includes(query);
          row.hidden = !hit;
          if (hit) hits++;
        });
        card.hidden = filtering && hits === 0;
        if (!card.hidden) {
          sessions++;
          bhajans += hits;
        }
      });
      const more = $("historyLoadMoreContainer");
      if (more) more.hidden = filtering || added >= rest.length;
      $("archiveNoMatch").hidden = !(filtering && sessions === 0);
      $("archiveClearBtn").hidden = !filtering;
      $("archiveResultsText").textContent = filtering
        ? counted("js.archive.found", sessions, { bhajans: counted("js.bank.count", bhajans) })
        : t("js.archive.newest");
    }

    let timer = 0;
    if (search) {
      search.addEventListener("input", () => {
        clearTimeout(timer);
        timer = setTimeout(filter, 160);
      });
      search.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          search.blur();
        }
      });
    }
    if (date) date.addEventListener("change", filter);

    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el || !root.contains(el)) return;
      const action = el.getAttribute("data-action");
      if (action === "archive-play") {
        if (typeof window.playSessionAudioBtn === "function") window.playSessionAudioBtn(el);
      } else if (action === "archive-more") {
        addSessions(added + BATCH);
      } else if (action === "archive-reset") {
        if (search) search.value = "";
        if (date) date.value = "";
        filter();
      }
    });

    // A search or a date from the address (My Hub's history links here with ?search=).
    if ((search && search.value) || (date && date.value)) filter();
  }

  window.BPArchives = { init };
})();
