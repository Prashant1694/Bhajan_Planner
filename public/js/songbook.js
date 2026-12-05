/* The Songbook (redesign R2.5): the behaviour of views/master-bank.ejs.
   - Search (words that start with what you type, titles first), deity chips, tempo and raag, and whose pitch the
     rows show (Gents or Ladies, remembered on this device).
   - Every bhajan A to Z in one list, 24 more as you scroll, with an A-Z index (tap a letter, or slide along it).
   - A tap on a bhajan opens its page (the app's detail sheet: the router opens /bhajan/<id> links there). Swipe a row
     left, or use its "more" button: Mark (the Mark page, filled in), Save (your repertoire: "Keep practising" shows
     the latest), Edit for admins (a sheet), Archive for super admins.
   - The search, the filters and how far down you were come back when you return (sessionStorage, as before).
   window.BPSongbook.init(root) runs when the page is set up (script.js's initPageEnhancements): on the first load and
   each time the app shell mounts the page. Stored text is only ever set as text (audit P2.3).
   Words: the page's language (window.BPI18n, js.bank.*); deity, raag and tempo names through its terms, and a
   search finds them in that language too. The admins' editor and Archive stay English (admin tools). */
(function () {
  "use strict";

  if (window.BPSongbook) return;

  const BATCH = 24;
  const MAX_RESTORED_ROWS = 600;
  const PRACTISE_SHOWN = 12;
  const STATE_KEY = "bp_bank_filter_state";
  const VOICE_KEY = "bp_bank_voice";
  const TONES = ["sai", "krishna", "shiva", "devi", "rama", "ganesha", "other"];
  // The deity emblems (services/deityTone.js DEITY_KEYS, R7.2), and the pictures the user gave (DEITY_ART: shown
  // exactly as given; the same addresses as there, a test checks).
  const KEYS = ["ganesha", "sarvadharma", "guru", "sai", "subrahmanya", "shiva", "vitthala", "narayana", "krishna", "hanuman", "rama", "devi", "other"];
  const ART = {
    ganesha: "/images/deities/ganesha.webp?v=1",
    sarvadharma: "/images/deities/sarvadharma.webp?v=1",
    guru: "/images/deities/guru.webp?v=1",
    sai: "/images/deities/sai.webp?v=1",
    shiva: "/images/deities/shiva.webp?v=1",
    narayana: "/images/deities/narayana.webp?v=1",
    krishna: "/images/deities/krishna.webp?v=1",
    hanuman: "/images/deities/hanuman.webp?v=1",
    rama: "/images/deities/rama.webp?v=1",
    devi: "/images/deities/devi-full.webp?v=1"
  };
  const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const SCALE_STEPS = { 1: 0, 1.5: 1, 2: 2, 2.5: 3, 3: 4, 4: 5, 4.5: 6, 5: 7, 5.5: 8, 6: 9, 6.5: 10, 7: 11 };
  // A deity chip finds the bhajans named with another spelling of it too.
  const DEITY_ALIASES = {
    vittala: ["vitthala"],
    vithhala: ["vitthala"],
    vithala: ["vitthala"],
    vitthala: ["vittala"],
    devi: ["mata"],
    mata: ["devi"],
    anjaneya: ["hanuman"],
    aanjaneya: ["hanuman"],
    maruti: ["hanuman"],
    maruthi: ["hanuman"],
    hanuman: ["anjaneya"],
    "sarva dharma": ["sarvadharma"],
    sarvadharma: ["sarva dharma"]
  };
  const PUNCTUATION = /['‘’`".,;:!?()[\]{}/\\~-]/g;
  const pages = new WeakMap(); // the page's root -> its state

  // ---------------------------------------------------------------- small helpers
  const fmt = (n) => Number(n).toLocaleString("en-IN");
  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);
  const term = (kind, value) => (window.BPI18n && window.BPI18n.term ? window.BPI18n.term(kind, value) : String(value || ""));
  // A tempo in the page's language; one the terms do not know ("8 Beat / Keherwa / Adi") as written, capitalised.
  const tempoWord = (value) => {
    const word = term("speed", value);
    return word === value ? value.charAt(0).toUpperCase() + value.slice(1) : word;
  };
  // A count with its words: "1,024 bhajans" (the number as India writes it, the plural from the count).
  const counted = (key, n) => t(key, { count: n, n: fmt(n) });
  const slot = (node, name) => node.querySelector('[data-slot="' + name + '"]');

  function westernNote(pitch) {
    const m = String(pitch || "").trim().match(/^([\d.]+)\s*([PMpm])?/);
    if (!m || SCALE_STEPS[m[1]] === undefined) return "";
    let i = SCALE_STEPS[m[1]];
    if ((m[2] || "").toUpperCase() === "M") i = (i + 5) % 12;
    return NOTES[i];
  }

  const rawPitch = (b, voice) => String((voice === "f" ? b.shruti_female : b.shruti) || "").trim();

  // The pitch a row shows for the voice: "5P · G".
  function keyOf(b, voice) {
    const pitch = rawPitch(b, voice);
    if (!pitch || pitch === "-") return "";
    const note = (voice === "f" ? b.wf : b.wm) || westernNote(pitch);
    return note && note !== "-" ? pitch + " · " + note : pitch;
  }

  // The letter the A-Z index files a title under: its first letter, or "#" when it starts with a number or another
  // script. The catalog comes in this order (services/catalogCache.js has the same rule).
  function letterOf(title) {
    const m = String(title || "").toUpperCase().match(/[A-Z0-9]/);
    return m && m[0] >= "A" ? m[0] : "#";
  }

  function compareTitles(a, b) {
    const la = letterOf(a.title);
    const lb = letterOf(b.title);
    if (la !== lb) return la < lb ? -1 : 1;
    return String(a.title || "").localeCompare(String(b.title || ""), "en", { sensitivity: "base" }) || a.id - b.id;
  }

  function metaOf(b) {
    const deities = String(b.deity || "")
      .split(/[,;&/]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .join(", ");
    const tempo = b.tempo ? tempoWord(b.tempo) : "";
    return [term("deity", deities), b.raga ? t("common.raagOf", { raag: term("raag", b.raga) }) : "", tempo].filter(Boolean).join(" · ");
  }

  // Mark, filled in (the same link the page renders: views/master-bank.ejs).
  function markHref(b, voice) {
    return (
      "/submit-form?prefill_title=" + encodeURIComponent(b.title || "") +
      "&prefill_deity=" + encodeURIComponent(b.deity || "") +
      "&prefill_scale=" + encodeURIComponent(rawPitch(b, voice)) +
      "&prefill_speed=" + encodeURIComponent(b.tempo || "") +
      "&master_id=" + (Number(b.id) || 0)
    );
  }

  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function toast(message) {
    if (window.BPUI && typeof window.BPUI.toast === "function") window.BPUI.toast(message);
  }

  function goTo(url) {
    if (window.AppShell && typeof window.AppShell.navigate === "function") window.AppShell.navigate(url);
    else window.location.href = url;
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

  // A swipe row closes after its action; keyboard focus goes back to its "more" button.
  function closeRow(el) {
    const row = el && el.closest(".sd-row");
    if (!row || !row.classList.contains("is-open")) return;
    const hadFocus = row.querySelector(".sd-row__actions").contains(document.activeElement);
    if (window.BPUI && typeof window.BPUI.setRow === "function") window.BPUI.setRow(row, false);
    const more = slot(row, "more");
    if (hadFocus && more) more.focus();
  }

  // ---------------------------------------------------------------- search (as before: word starts, titles first)
  const words = (str) =>
    String(str || "")
      .toLowerCase()
      .replace(PUNCTUATION, " ")
      .split(/\s+/)
      .filter(Boolean);

  const normalize = (str) =>
    String(str || "")
      .toLowerCase()
      .replace(PUNCTUATION, " ")
      .replace(/\s+/g, " ")
      .trim();
  // A query in Hindi or Gujarati script compares as the titles' Devanagari does (BPI18n.searchKey, L9).
  const searchKey = (str) => (window.BPI18n && window.BPI18n.searchKey ? window.BPI18n.searchKey(str) : str);

  function indexEntry(b) {
    const titleWords = words(b.title);
    // The title in Devanagari, as searchKey writes it (catalog "ts", L9): a search in either script finds it.
    const scriptWords = words(b.ts);
    const deityWords = words(b.deity);
    const ragaWords = words(b.raga);
    const tempoWords = words(b.tempo);
    // The names as the page's language writes them ("शिव", "यमन"), so a search in that language finds them.
    const localDeity = words(term("deity", String(b.deity || "").split(/[;&/]+/).join(",")));
    const localRaag = words(term("raag", String(b.raga || "").replace(/~/g, "")));
    const localTempo = b.tempo ? words(term("speed", b.tempo)) : [];
    const deityList = [];
    String(b.deity || "")
      .toLowerCase()
      .split(/[,;&/]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((d) => {
        [d].concat(DEITY_ALIASES[d] || []).forEach((name) => {
          if (deityList.indexOf(name) === -1) deityList.push(name);
        });
      });
    return {
      item: b,
      titleWords: titleWords.concat(scriptWords),
      titleNorm: titleWords.join(" "),
      scriptNorm: scriptWords.join(" "),
      deityWords: deityWords.concat(localDeity),
      ragaWords: ragaWords.concat(localRaag),
      tempoWords: tempoWords.concat(localTempo),
      allWords: titleWords.concat(scriptWords, deityWords, ragaWords, tempoWords, words(b.language), localDeity, localRaag, localTempo),
      deityList,
      tempoLower: String(b.tempo || "").toLowerCase().trim(),
      ragaList: String(b.raga || "")
        .replace(/~/g, "")
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    };
  }

  // -1: not a match. Otherwise higher is better: the whole query in the title, then each word in the title, then in
  // the deity, raag and tempo.
  function score(entry, query, tokens) {
    for (const tok of tokens) {
      const starts = entry.allWords.some((w) => w.indexOf(tok) === 0);
      if (!starts && entry.titleNorm.indexOf(tok) === -1 && entry.scriptNorm.indexOf(tok) === -1) return -1;
    }
    let s = 0;
    if (entry.titleNorm === query || entry.scriptNorm === query) s += 6000;
    else if (entry.titleNorm.indexOf(query) === 0 || entry.scriptNorm.indexOf(query) === 0) s += 4000;
    else if (entry.titleNorm.indexOf(query) !== -1 || entry.scriptNorm.indexOf(query) !== -1) s += 2500;
    let titleHits = 0;
    for (const tok of tokens) {
      let exact = false;
      let starts = false;
      for (const w of entry.titleWords) {
        if (w === tok) {
          exact = true;
          break;
        }
        if (w.indexOf(tok) === 0) starts = true;
      }
      if (exact) {
        titleHits += 2;
        s += 300;
      } else if (starts) {
        titleHits += 1;
        s += 150;
      } else if (entry.titleNorm.indexOf(tok) !== -1 || entry.scriptNorm.indexOf(tok) !== -1) {
        s += 50;
      }
    }
    if (titleHits >= tokens.length) s += 1200;
    for (const tok of tokens) {
      if (entry.deityWords.some((w) => w.indexOf(tok) === 0)) s += 40;
      if (entry.ragaWords.some((w) => w.indexOf(tok) === 0)) s += 30;
      if (entry.tempoWords.some((w) => w.indexOf(tok) === 0)) s += 20;
    }
    return s;
  }

  // ---------------------------------------------------------------- the page's state
  function makePage(root) {
    const $ = (sel) => root.querySelector(sel);
    const list = $("#masterBankCatalog");
    return {
      root,
      list,
      search: $("#filterBankTitle"),
      clear: $("#clearBankSearchBtn"),
      tempo: $("#filterBankTempo"),
      raga: $("#filterBankRaga"),
      status: $("#bankStatus"),
      live: $("#bankLive"),
      filterCount: $("#bankFilterCount"),
      filterShow: $("#bankFilterShow"),
      filtersChip: $("#bankFiltersChip"),
      count: $("#bankCount"),
      empty: $("#bankEmpty"),
      more: $("#masterBankLoadMore"),
      remaining: $("#bankRemainingCount"),
      az: $("#bankAz"),
      practise: $("#bankPractise"),
      practiseList: $("#bankPractiseList"),
      rowTemplate: $("#bankRowTemplate"),
      cardTemplate: $("#bankCardTemplate"),
      editor: $("#adminEditBhajanModal"),
      admin: root.getAttribute("data-admin") === "1",
      superAdmin: root.getAttribute("data-superadmin") === "1",
      singer: root.getAttribute("data-singer") === "1",
      voice: root.getAttribute("data-voice") === "f" ? "f" : "m",
      shownVoice: root.getAttribute("data-voice") === "f" ? "f" : "m",
      saved: new Set(
        (root.getAttribute("data-saved") || "")
          .split(",")
          .map(Number)
          .filter(Boolean)
      ),
      deity: "",
      catalog: null, // every bhajan, A to Z (from the catalog's URL)
      index: null, // search entries, in the same order
      byId: new Map(),
      matches: null, // what the search and filters let through, in order
      query: false,
      filtered: false,
      rendered: list ? list.children.length : 0,
      observer: null,
      ready: null // the catalog, when it is here
    };
  }

  // Runs fn once the catalog is here; tells the singer when it could not load.
  function whenReady(page, fn) {
    page.ready.then(
      () => {
        if (page.root.isConnected) fn();
      },
      () => toast(t("js.bank.loadFailed"))
    );
  }

  // ---------------------------------------------------------------- rows and cards
  function setSaved(node, on) {
    node.classList.toggle("is-saved", on);
    const mark = slot(node, "saved");
    if (mark) mark.hidden = !on;
    const btn = slot(node, "save");
    if (btn) btn.setAttribute("aria-pressed", on ? "true" : "false");
    const text = slot(node, "save-text");
    if (text) text.textContent = on ? t("common.saved") : t("common.save");
  }

  // The deity's emblem in its colour (R7.2): the template's tile holds the sprite's <use>, pointed at the emblem.
  function setTile(tile, b) {
    tile.className = "sd-tile-icon sd-deity sd-deity--" + (TONES.indexOf(b.tone) !== -1 ? b.tone : "other");
    const key = KEYS.indexOf(b.key) !== -1 ? b.key : "other";
    const art = tile.querySelector("img");
    if (ART[key]) {
      // A picture the user gave fills the tile (the row's template holds a sprite icon: it gives way).
      if (art && art.getAttribute("src") === ART[key]) return;
      const img = document.createElement("img");
      img.className = "sd-icon sd-deity__art";
      img.src = ART[key];
      img.alt = "";
      img.width = 64;
      img.height = 64;
      img.decoding = "async";
      tile.textContent = "";
      tile.appendChild(img);
      return;
    }
    if (art) {
      // A tile that showed a picture and now shows a line emblem: the sprite icon comes back.
      const anyUse = document.querySelector('use[href*="icons.svg"]');
      const sprite = anyUse ? anyUse.getAttribute("href").split("#")[0] : "/images/icons.svg?v=9";
      tile.textContent = "";
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      for (const [k, v] of Object.entries({ class: "sd-icon", width: "22", height: "22", "aria-hidden": "true", focusable: "false", fill: "none", stroke: "currentColor", "stroke-width": "1.9", "stroke-linecap": "round", "stroke-linejoin": "round" })) svg.setAttribute(k, v);
      const fresh = document.createElementNS(ns, "use");
      fresh.setAttribute("href", sprite + "#deity-" + key);
      svg.appendChild(fresh);
      tile.appendChild(svg);
      return;
    }
    const use = tile.querySelector("use");
    if (use) use.setAttribute("href", use.getAttribute("href").split("#")[0] + "#deity-" + key);
  }

  function rowFor(page, b) {
    const id = Number(b.id) || 0;
    const row = page.rowTemplate.content.firstElementChild.cloneNode(true);
    row.id = "card-" + id;
    row.setAttribute("data-id", String(id));
    row.setAttribute("data-letter", letterOf(b.title));
    setTile(slot(row, "tile"), b);
    const link = slot(row, "link");
    link.setAttribute("href", "/bhajan/" + id);
    link.setAttribute("data-title", b.title || "");
    slot(row, "title").textContent = b.title || "";
    slot(row, "meta").textContent = metaOf(b);
    const key = keyOf(b, page.voice);
    const keyEl = slot(row, "key");
    keyEl.textContent = key;
    keyEl.hidden = !key;
    slot(row, "more").setAttribute("aria-label", t("js.bank.moreFor", { title: b.title || "" }));
    slot(row, "mark").setAttribute("href", markHref(b, page.voice));
    ["save", "edit", "delete"].forEach((name) => {
      const el = slot(row, name);
      if (el) el.setAttribute("data-id", String(id));
    });
    setSaved(row, page.saved.has(id));
    return row;
  }

  function setCardKey(page, card, b) {
    const key = card.getAttribute("data-custom") || keyOf(b, page.voice);
    const el = slot(card, "key");
    el.textContent = key;
    el.hidden = !key;
  }

  function cardFor(page, b) {
    const id = Number(b.id) || 0;
    const card = page.cardTemplate.content.firstElementChild.cloneNode(true);
    card.setAttribute("data-id", String(id));
    card.setAttribute("data-custom", "");
    const link = slot(card, "link");
    link.setAttribute("href", "/bhajan/" + id);
    link.setAttribute("data-title", b.title || "");
    setTile(slot(card, "tile"), b);
    slot(card, "title").textContent = b.title || "";
    setCardKey(page, card, b);
    return card;
  }

  // "Keep practising" follows Save: the newest first.
  function updatePractise(page, id, on) {
    if (!page.practiseList || !page.cardTemplate) return;
    const existing = page.practiseList.querySelector('[data-id="' + Number(id) + '"]');
    if (on && !existing) {
      const b = page.byId.get(Number(id));
      if (b) page.practiseList.insertBefore(cardFor(page, b), page.practiseList.firstElementChild);
      while (page.practiseList.children.length > PRACTISE_SHOWN) page.practiseList.lastElementChild.remove();
    } else if (!on && existing) {
      existing.remove();
    }
    if (page.practise) page.practise.hidden = page.practiseList.children.length === 0;
  }

  function render(page) {
    const frag = document.createDocumentFragment();
    page.matches.slice(0, page.rendered).forEach((b) => frag.appendChild(rowFor(page, b)));
    page.list.replaceChildren(frag);
    page.shownVoice = page.voice;
  }

  // The rows on screen are already these (the page's own first rows): nothing to draw again.
  function sameAsShown(page) {
    if (page.shownVoice !== page.voice) return false;
    const rows = page.list.children;
    if (!rows.length || rows.length > page.matches.length) return false;
    for (let i = 0; i < rows.length; i++) {
      if (Number(rows[i].getAttribute("data-id")) !== Number(page.matches[i].id)) return false;
    }
    page.rendered = rows.length;
    return true;
  }

  function renderMore(page, upTo) {
    if (!page.matches) return;
    const target = Math.min(page.matches.length, Math.max(page.rendered + BATCH, upTo || 0));
    if (target > page.rendered) {
      const frag = document.createDocumentFragment();
      page.matches.slice(page.rendered, target).forEach((b) => frag.appendChild(rowFor(page, b)));
      page.list.appendChild(frag);
      page.rendered = target;
    }
    updateMore(page);
  }

  // ---------------------------------------------------------------- filtering
  function filter(page, opts) {
    const o = opts || {};
    if (!page.index) {
      updateControls(page);
      return; // the catalog is not here yet: it runs when it comes
    }
    const query = searchKey(normalize(page.search ? page.search.value : ""));
    const tokens = Array.from(new Set(query.split(" ").filter(Boolean)));
    const tempo = page.tempo ? page.tempo.value.trim().toLowerCase() : "";
    const raga = page.raga ? page.raga.value.trim().toLowerCase() : "";
    const scored = [];
    page.index.forEach((entry, i) => {
      if (page.deity && entry.deityList.indexOf(page.deity) === -1) return;
      if (tempo && entry.tempoLower !== tempo) return;
      if (raga && entry.ragaList.indexOf(raga) === -1) return;
      const s = tokens.length ? score(entry, query, tokens) : 0;
      if (s >= 0) scored.push({ item: entry.item, s, i });
    });
    if (tokens.length) scored.sort((a, b) => b.s - a.s || a.i - b.i);
    page.matches = scored.map((x) => x.item);
    page.query = tokens.length > 0;
    page.filtered = Boolean(tokens.length || page.deity || tempo || raga);
    if (!(o.keep && sameAsShown(page))) {
      page.rendered = Math.min(page.matches.length, Math.max(BATCH, Math.min(o.rendered || 0, MAX_RESTORED_ROWS)));
      render(page);
    }
    updateControls(page);
    updateMore(page);
    if (!o.noSave) saveState(page);
    if (!o.quiet && page.live) {
      const n = page.matches.length;
      page.live.textContent = counted(page.filtered ? "js.bank.countFound" : "js.bank.every", n);
    }
  }

  function updateControls(page) {
    const n = page.matches ? page.matches.length : page.list ? page.list.children.length : 0;
    if (page.matches) {
      if (page.count) page.count.textContent = counted(page.filtered ? "js.bank.countFound" : "js.bank.count", n);
      if (page.filterShow) page.filterShow.textContent = counted("js.bank.show", n);
      if (page.empty) page.empty.hidden = n > 0;
      if (page.list) page.list.hidden = n === 0;
      if (page.az) page.az.hidden = page.query || n < 2;
    }
    if (page.az) requestAnimationFrame(() => fitIndex(page));
    const searching = Boolean(page.search && page.search.value.trim());
    const inSheet = (page.tempo && page.tempo.value ? 1 : 0) + (page.raga && page.raga.value ? 1 : 0);
    if (page.clear) page.clear.hidden = !searching;
    // The count and "Clear filters" show while a filter is on; the Filters chip counts what its sheet has on.
    if (page.status) page.status.hidden = !(searching || page.deity || inSheet);
    if (page.filterCount) {
      page.filterCount.textContent = String(inSheet);
      page.filterCount.hidden = !inSheet;
    }
    if (page.filtersChip) page.filtersChip.classList.toggle("is-active", inSheet > 0);
    page.root.querySelectorAll('[data-action="bank-deity"]').forEach((chip) => {
      chip.setAttribute("aria-pressed", (chip.getAttribute("data-deity") || "") === page.deity ? "true" : "false");
    });
  }

  function updateMore(page) {
    if (!page.matches) return;
    const left = page.matches.length - page.rendered;
    if (page.more) page.more.hidden = left <= 0;
    if (page.remaining) page.remaining.textContent = counted("js.bank.more", Math.max(0, left));
    observe(page);
  }

  // More rows as the end of the list comes near (the shell's pane scrolls, not the window).
  function observe(page) {
    if (!("IntersectionObserver" in window) || !page.more) return;
    if (!page.observer) {
      page.observer = new IntersectionObserver(
        (entries) => {
          if (!page.root.isConnected) {
            page.observer.disconnect();
            return;
          }
          if (entries.some((en) => en.isIntersecting) && page.matches && page.rendered < page.matches.length) renderMore(page);
        },
        { root: page.root.closest(".shell-pane"), rootMargin: "700px 0px" }
      );
    }
    page.observer.disconnect();
    if (page.matches && page.rendered < page.matches.length) page.observer.observe(page.more);
  }

  // ---------------------------------------------------------------- where you were
  const scroller = (page) => page.root.closest(".shell-pane");

  function scrollTop(page) {
    const el = scroller(page);
    return el ? el.scrollTop : window.scrollY || document.documentElement.scrollTop || 0;
  }

  function saveState(page, lastId) {
    try {
      const old = JSON.parse(sessionStorage.getItem(STATE_KEY) || "{}") || {};
      sessionStorage.setItem(
        STATE_KEY,
        JSON.stringify({
          search: page.search ? page.search.value : "",
          deity: page.deity,
          tempo: page.tempo ? page.tempo.value : "",
          raga: page.raga ? page.raga.value : "",
          scrollY: scrollTop(page),
          rendered: page.rendered,
          lastBhajanId: lastId !== undefined ? lastId : old.lastBhajanId || null,
          timestamp: Date.now()
        })
      );
    } catch (_) {}
  }

  function readState() {
    try {
      const state = JSON.parse(sessionStorage.getItem(STATE_KEY) || "null");
      return state && typeof state === "object" ? state : null;
    } catch (_) {
      return null;
    }
  }

  // The filters come back at once; the rows and the place in the list once the catalog is here.
  function restoreFilters(page, state) {
    if (!state) return;
    if (page.search && state.search) page.search.value = String(state.search);
    if (state.deity) page.deity = String(state.deity).toLowerCase();
    if (page.tempo && state.tempo) page.tempo.value = String(state.tempo);
    if (page.raga && state.raga) page.raga.value = String(state.raga);
    updateControls(page);
  }

  function restorePlace(page, state) {
    if (!state) return;
    const el = scroller(page);
    // In the app the Songbook's pane keeps its own place between tabs: only a fresh page goes back to it.
    if (el && el.scrollTop > 0) return;
    if (!el && state.lastBhajanId) {
      const row = page.root.querySelector("#card-" + Number(state.lastBhajanId));
      if (row) {
        row.scrollIntoView({ block: "center" });
        return;
      }
    }
    const y = Number(state.scrollY) || 0;
    if (!y) return;
    if (el) el.scrollTop = y;
    else window.scrollTo(0, y);
  }

  // ---------------------------------------------------------------- the pitch's voice, letters
  function setVoice(page, voice) {
    page.voice = voice === "f" ? "f" : "m";
    try {
      localStorage.setItem(VOICE_KEY, page.voice);
    } catch (_) {}
    page.root.querySelectorAll('input[name="bankVoice"]').forEach((input) => {
      input.checked = input.value === page.voice;
    });
    if (!page.matches) return; // the rows follow when the catalog comes
    render(page);
    if (page.practiseList) {
      Array.from(page.practiseList.children).forEach((card) => {
        const b = page.byId.get(Number(card.getAttribute("data-id")));
        if (b) setCardKey(page, card, b);
      });
    }
  }

  // focus: a keyboard's jump takes focus to the first bhajan of the letter (a finger's does not).
  function jump(page, letter, focus) {
    if (!page.matches || !page.matches.length) return;
    let i = page.matches.findIndex((b) => letterOf(b.title) >= letter);
    if (i === -1) i = page.matches.length - 1;
    if (i >= page.rendered) renderMore(page, i + BATCH);
    const row = page.list.children[i];
    if (!row) return;
    row.scrollIntoView({ block: "start", behavior: "instant" });
    const link = row.querySelector(".sd-row__link");
    if (focus && link) link.focus({ preventScroll: true });
  }

  // The index's letters share the height between the search and the dock (14 to 24 px each), and the index shows
  // only while all of it is on screen: on a phone, once the list has scrolled up under the search.
  const AZ_TOP = 72; // the search's strip, where the index sticks (pages/singer.css: .sd-bank__az top)
  function sizeIndex(page) {
    const az = page.az;
    const pane = scroller(page);
    if (!az || !pane) return;
    const n = az.children.length || 1;
    page.azPad = parseFloat(getComputedStyle(pane).paddingBottom) || 0;
    // (Less the index's own padding, 4 px above and below, and the 1 px between letters.)
    const room = pane.clientHeight - page.azPad - AZ_TOP - 12 - 8 - (n - 1);
    az.style.setProperty("--sd-az-h", Math.max(14, Math.min(24, Math.floor(room / n))) + "px");
    fitIndex(page);
  }

  function fitIndex(page) {
    const az = page.az;
    const pane = scroller(page);
    if (!az || !pane || az.hidden) return;
    // The dock's height changes when something starts playing: the letters follow it.
    const pad = parseFloat(getComputedStyle(pane).paddingBottom) || 0;
    if (pad !== page.azPad) {
      page.azPad = pad;
      sizeIndex(page);
      return;
    }
    const limit = pane.getBoundingClientRect().bottom - pad;
    az.classList.toggle("is-out", az.getBoundingClientRect().bottom > limit + 1);
  }

  // Slide a finger along the index: the list follows the letter under it.
  function wireIndex(page) {
    const az = page.az;
    if (!az) return;
    let last = "";
    const follow = (e) => {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const btn = el && el.closest ? el.closest('[data-action="bank-letter"]') : null;
      if (!btn || !az.contains(btn)) return;
      const letter = btn.getAttribute("data-letter");
      if (letter === last) return;
      last = letter;
      whenReady(page, () => jump(page, letter, false));
    };
    az.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse") return;
      last = "";
      if (az.setPointerCapture) az.setPointerCapture(e.pointerId);
      follow(e);
    });
    az.addEventListener("pointermove", (e) => {
      if (e.pointerType === "mouse" || !az.hasPointerCapture || !az.hasPointerCapture(e.pointerId)) return;
      follow(e);
    });
  }

  // ---------------------------------------------------------------- Save (your repertoire)
  async function toggleSave(page, id, el) {
    if (!id) return;
    if (!page.singer && !page.admin) {
      toast(t("js.bank.signInToSave"));
      setTimeout(() => goTo("/singer/login?redirect=" + encodeURIComponent("/master-bank")), 900);
      return;
    }
    const was = page.saved.has(id);
    const apply = (on) => {
      if (on) page.saved.add(id);
      else page.saved.delete(id);
      page.root.querySelectorAll('.sd-bank__row[data-id="' + id + '"]').forEach((row) => setSaved(row, on));
      updatePractise(page, id, on);
    };
    apply(!was);
    closeRow(el);
    try {
      const res = await fetch("/api/singer/songbook/toggle", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({ master_id: id })
      });
      if (res.status === 401) {
        apply(was);
        toast(t("js.bank.signInToSave"));
        setTimeout(() => goTo("/singer/login?redirect=" + encodeURIComponent("/master-bank")), 900);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || "");
      if (typeof data.bookmarked === "boolean" && data.bookmarked !== !was) apply(data.bookmarked);
      toast(page.saved.has(id) ? t("js.bank.savedTo") : t("js.bank.takenOut"));
      if (window.AppShell && typeof window.AppShell.markStale === "function") window.AppShell.markStale(["hub"]);
    } catch (err) {
      apply(was);
      toast((err && err.message) || t("js.bank.notChanged"));
    }
  }

  // ---------------------------------------------------------------- the admins' editor
  // i18n: English from here (the admins' editor and Archive are admin tools; tests/i18nLeft.test.js skips them).
  // Chooses value in a list, as it is stored or written differently; a value the list does not have is added, so a
  // save never loses it.
  function setSelect(sel, value) {
    if (!sel) return;
    const v = String(value == null ? "" : value).trim();
    if (!v) {
      sel.value = "";
      return;
    }
    const options = Array.from(sel.options);
    const low = v.toLowerCase();
    const found =
      options.find((o) => o.value === v) ||
      options.find((o) => o.value.toLowerCase() === low) ||
      (low === "basic" && options.find((o) => o.value === "simple")) ||
      (v.startsWith("~") && options.find((o) => o.value.toLowerCase() === v.replace(/^~\s*/, "").toLowerCase()));
    if (found) {
      sel.value = found.value;
      return;
    }
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = v;
    sel.appendChild(opt);
    sel.value = v;
  }

  const EDIT_FIELDS = [
    ["editBhajanDeity", "deity"],
    ["editBhajanTempo", "tempo"],
    ["editBhajanRaga", "raga"],
    ["editBhajanLevel", "level"],
    ["editBhajanShrutiMale", "shruti"],
    ["editBhajanShrutiFemale", "shruti_female"],
    ["editBhajanLanguage", "language"],
    ["editBhajanSheet", "sheet_filename"]
  ];

  function openEditor(page, id, opener) {
    const dialog = page.editor;
    if (!dialog || !page.admin) return;
    const adding = !id;
    if (adding && !page.superAdmin) return;
    const b = adding ? null : page.byId.get(id);
    if (!adding && !b) return;
    const f = (name) => dialog.querySelector("#" + name);
    f("adminEditBhajanBadge").textContent = adding ? "Add to the Songbook" : "Songbook editor";
    f("adminEditBhajanTitle").textContent = adding ? "Add a bhajan" : "Edit the bhajan";
    f("btnSaveAdminEdit").textContent = adding ? "Add the bhajan" : "Save changes";
    f("editBhajanId").value = adding ? "" : String(b.id);
    f("editBhajanTitle").value = adding ? "" : b.title || "";
    EDIT_FIELDS.forEach(([fieldId, key]) => setSelect(f(fieldId), adding ? "" : b[key]));
    const recording = f("editBhajanRecording");
    if (recording) recording.value = adding ? "" : b.recording_url || "";
    const lyrics = f("editBhajanLyrics");
    const deva = devaFields(f);
    delete lyrics.dataset.unknown;
    if (deva) delete deva.words.dataset.unknown;
    if (adding || (typeof b.lyrics === "string" && b.deva)) {
      lyrics.value = adding ? "" : b.lyrics;
      lyrics.disabled = false;
      showDeva(deva, adding ? null : b.deva);
    } else {
      lyrics.value = "Loading the words…";
      lyrics.disabled = true;
      showDeva(deva, "loading");
      fetch("/api/bhajan/" + encodeURIComponent(b.id) + "/lyrics", { credentials: "same-origin", headers: { Accept: "application/json" } })
        .then((r) => {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then((data) => {
          b.lyrics = data && typeof data.lyrics === "string" ? data.lyrics : "";
          b.deva = (data && data.deva) || { title_deva: "", lyrics_deva: "", checked: false, current: false };
          if (f("editBhajanId").value !== String(b.id)) return;
          lyrics.value = b.lyrics;
          lyrics.disabled = false;
          showDeva(deva, b.deva);
        })
        .catch(() => {
          if (f("editBhajanId").value !== String(b.id)) return;
          // The words stay as they are: a save without them leaves them unchanged.
          lyrics.value = "The words could not load. Saving keeps them as they are.";
          lyrics.dataset.unknown = "1";
          showDeva(deva, "failed");
        });
    }
    openSheet(dialog, opener);
  }

  // The editor's Devanagari fields (multilingual module L9), or null on a page without them.
  function devaFields(f) {
    const words = f("editBhajanLyricsDeva");
    if (!words) return null;
    return { title: f("editBhajanTitleDeva"), words, checked: f("editBhajanDevaChecked"), state: f("editBhajanDevaState") };
  }

  // Fills them from a bhajan's Devanagari ({ title_deva, lyrics_deva, checked, current }), null for none (a new
  // bhajan), "loading" while it loads or "failed" when it could not (a save then leaves it as it is).
  function showDeva(deva, value) {
    if (!deva) return;
    const waiting = value === "loading" || value === "failed";
    const d = waiting || !value ? { title_deva: "", lyrics_deva: "", checked: false, current: false } : value;
    deva.title.value = d.title_deva || "";
    deva.words.value = d.lyrics_deva || "";
    deva.checked.checked = Boolean(d.checked);
    [deva.title, deva.words, deva.checked].forEach((el) => {
      el.disabled = waiting;
    });
    if (value === "failed") deva.words.dataset.unknown = "1";
    deva.state.textContent =
      value === "loading"
        ? "Loading…"
        : value === "failed"
          ? "These could not load. Saving keeps them as they are."
          : !d.lyrics_deva
            ? "None yet: Hindi and Gujarati readers see the words above."
            : d.checked
              ? "Checked: Hindi and Gujarati readers see these."
              : d.current
                ? "Written automatically from the words above, not yet checked: the page says so."
                : "Written from earlier words above, so not shown: correct them and save, or tick Checked.";
  }

  function placeInOrder(page, b) {
    const i = page.catalog.findIndex((x) => compareTitles(x, b) > 0);
    if (i === -1) page.catalog.push(b);
    else page.catalog.splice(i, 0, b);
  }

  function reindex(page) {
    page.index = page.catalog.map(indexEntry);
    page.byId = new Map(page.catalog.map((b) => [Number(b.id), b]));
  }

  async function submitEditor(page, e) {
    e.preventDefault();
    const dialog = page.editor;
    const f = (name) => dialog.querySelector("#" + name);
    const id = f("editBhajanId").value;
    const adding = !id;
    if (adding && !page.superAdmin) {
      toast("Only a super admin can add bhajans.");
      return;
    }
    const save = f("btnSaveAdminEdit");
    const label = save.textContent;
    save.disabled = true;
    save.textContent = adding ? "Adding…" : "Saving…";
    const payload = { title: f("editBhajanTitle").value.trim() };
    EDIT_FIELDS.forEach(([fieldId, key]) => {
      payload[key] = f(fieldId).value.trim();
    });
    const recording = f("editBhajanRecording");
    if (recording) payload.recording_url = recording.value.trim();
    const lyrics = f("editBhajanLyrics");
    // Not while they load or when they could not (a save then leaves them as they are).
    if (!lyrics.dataset.unknown && !lyrics.disabled) payload.lyrics = lyrics.value.trim();
    // The Devanagari goes with it on the same terms.
    const deva = devaFields(f);
    const devaSent =
      deva && !deva.words.dataset.unknown && !deva.words.disabled
        ? { title_deva: deva.title.value.trim(), lyrics_deva: deva.words.value.trim(), lyrics_deva_checked: deva.checked.checked }
        : {};
    try {
      const res = await fetch(adding ? "/api/add-master-bhajan" : "/api/admin/update-master-bhajan/" + encodeURIComponent(id), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify(Object.assign({}, payload, devaSent))
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        toast(data.error ? "Not saved: " + data.error : "Not saved. Try again.");
        return;
      }
      if (adding) {
        const made = data.bhajan || {};
        if (!made.id) {
          window.location.reload();
          return;
        }
        const created = Object.assign({}, payload, {
          id: made.id,
          title: made.title || payload.title,
          deity: made.deity || payload.deity,
          tone: data.tone || "other",
          key: data.key || "other",
          sheet_filename: made.sheet_filename || payload.sheet_filename || "",
          recording_url: made.recording_url || "",
          lyrics: payload.lyrics || "",
          has_lyrics: Boolean(payload.lyrics),
          deva: data.deva || null
        });
        if (data.deva && data.deva.ts) created.ts = data.deva.ts;
        created.wm = westernNote(created.shruti);
        created.wf = westernNote(created.shruti_female);
        placeInOrder(page, created);
      } else {
        const b = page.byId.get(Number(id));
        if (b) {
          Object.assign(b, payload);
          if (data.deity) b.deity = data.deity;
          if (data.tone) b.tone = data.tone;
          if (data.key) b.key = data.key;
          if (typeof data.recording_url === "string") b.recording_url = data.recording_url;
          if (data.deva) {
            b.deva = data.deva;
            if (data.deva.ts) b.ts = data.deva.ts;
            else delete b.ts;
          }
          b.wm = westernNote(b.shruti);
          b.wf = westernNote(b.shruti_female);
          page.catalog.splice(page.catalog.indexOf(b), 1);
          placeInOrder(page, b);
        }
      }
      reindex(page);
      closeSheet(dialog);
      filter(page, { noSave: true, quiet: true, rendered: page.rendered });
      toast(adding ? "Added to the Songbook" : "Saved");
    } catch (_) {
      toast("Not saved. Check the connection and try again.");
    } finally {
      save.disabled = false;
      save.textContent = label;
    }
  }

  async function archive(page, id, el) {
    if (!page.superAdmin || !id) return;
    const b = page.byId.get(id);
    const question = {
      title: "Archive this bhajan?",
      message: (b ? "“" + b.title + "” leaves the Songbook. " : "It leaves the Songbook. ") + "Archived keeps it, and it can come back from there.",
      confirmText: "Archive",
      isDestructive: true
    };
    const more = el && el.closest(".sd-row") ? slot(el.closest(".sd-row"), "more") : null;
    closeRow(el);
    const ok = window.BPUI && typeof window.BPUI.confirm === "function" ? await window.BPUI.confirm(question) : window.confirm(question.title);
    if (!ok) {
      if (more) more.focus();
      return;
    }
    try {
      const res = await fetch("/api/admin/delete-master-bhajan/" + encodeURIComponent(id), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        toast(data.error || "Not archived. Try again.");
        return;
      }
      page.catalog = page.catalog.filter((x) => Number(x.id) !== id);
      reindex(page);
      updatePractise(page, id, false);
      filter(page, { noSave: true, quiet: true, rendered: page.rendered });
      toast("Archived");
    } catch (_) {
      toast("Not archived. Check the connection and try again.");
    }
  }

  // i18n: English ends here.

  // ---------------------------------------------------------------- the catalog
  function loadCatalog(page) {
    const tag = page.root.querySelector("#allMasterBhajansData");
    const src = (tag && tag.getAttribute("data-src")) || "/api/master-bhajans/catalog.json";
    const attempt = (n) =>
      fetch(src, { credentials: "same-origin", headers: { Accept: "application/json" } })
        .then((r) => {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then((data) => {
          if (!data || !Array.isArray(data.bhajans)) throw new Error("Unexpected catalog");
          return data.bhajans;
        })
        .catch((err) => {
          if (n >= 2) throw err;
          return new Promise((resolve) => setTimeout(resolve, 800 * (n + 1))).then(() => attempt(n + 1));
        });
    return attempt(0);
  }

  function showLoadError(page) {
    if (page.root.querySelector(".sd-bank__error")) return;
    const note = document.createElement("p");
    note.className = "sd-bank__error";
    note.setAttribute("role", "alert");
    note.textContent = t("js.bank.searchFailed");
    const body = page.root.querySelector(".sd-bank__body");
    if (body) body.parentNode.insertBefore(note, body);
  }

  // ---------------------------------------------------------------- set up
  function wire(page) {
    const root = page.root;
    let pending = 0;
    const refilter = () => {
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        filter(page);
      });
    };
    if (page.search) {
      page.search.addEventListener("input", refilter);
      // Enter puts the phone's keyboard away: the results are already there.
      page.search.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          page.search.blur();
        }
      });
    }
    root.addEventListener("change", (e) => {
      const t = e.target;
      if (t === page.tempo || t === page.raga) filter(page);
      else if (t.name === "bankVoice") setVoice(page, t.value);
    });
    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (el && root.contains(el)) {
        const id = Number(el.getAttribute("data-id")) || 0;
        switch (el.getAttribute("data-action")) {
          case "bank-deity":
            page.deity = (el.getAttribute("data-deity") || "").toLowerCase();
            filter(page);
            if (el.scrollIntoView) el.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
            break;
          case "bank-clear":
            if (page.search) {
              page.search.value = "";
              page.search.focus();
            }
            filter(page);
            break;
          case "bank-reset":
            if (page.search) page.search.value = "";
            if (page.tempo) page.tempo.value = "";
            if (page.raga) page.raga.value = "";
            page.deity = "";
            try {
              sessionStorage.removeItem(STATE_KEY);
            } catch (_) {}
            filter(page);
            break;
          case "bank-more":
            whenReady(page, () => renderMore(page));
            break;
          case "bank-letter": {
            const fromKeyboard = e.detail === 0;
            whenReady(page, () => jump(page, el.getAttribute("data-letter") || "A", fromKeyboard));
            break;
          }
          case "bank-save":
            toggleSave(page, id, el);
            break;
          case "bank-edit": {
            const row = el.closest(".sd-row");
            const opener = row ? slot(row, "more") : el;
            closeRow(el);
            whenReady(page, () => openEditor(page, id, opener));
            break;
          }
          case "bank-add":
            whenReady(page, () => openEditor(page, 0, el));
            break;
          case "bank-delete":
            whenReady(page, () => archive(page, id, el));
            break;
          default:
            break;
        }
        return;
      }
      // A bhajan opened from the list: coming back finds it again.
      const link = e.target.closest("a.sd-row__link, a.sd-bank__card-link, a.sd-swipe-act");
      if (link && root.contains(link)) {
        const holder = link.closest("[data-id]");
        saveState(page, holder ? Number(holder.getAttribute("data-id")) || null : undefined);
        if (link.classList.contains("sd-swipe-act")) closeRow(link);
      }
    });
    if (page.editor) {
      const form = page.editor.querySelector("#adminEditBhajanForm");
      if (form) form.addEventListener("submit", (e) => submitEditor(page, e));
    }
    wireIndex(page);
    const pane = scroller(page);
    if (page.az && pane) {
      let queued = 0;
      const onScroll = () => {
        if (queued) return;
        queued = requestAnimationFrame(() => {
          queued = 0;
          fitIndex(page);
        });
      };
      pane.addEventListener("scroll", onScroll, { passive: true });
      window.addEventListener("resize", () => {
        if (root.isConnected) sizeIndex(page);
      });
      sizeIndex(page);
    }
  }

  function init(scope) {
    const root =
      scope && scope.nodeType === 1 && scope.matches("[data-bank-root]")
        ? scope
        : scope && scope.querySelector
          ? scope.querySelector("[data-bank-root]")
          : null;
    if (!root || pages.has(root) || !root.querySelector("#bankRowTemplate")) return;
    const page = makePage(root);
    pages.set(root, page);
    wire(page);

    let stored = "";
    try {
      stored = localStorage.getItem(VOICE_KEY) || "";
    } catch (_) {}
    if ((stored === "m" || stored === "f") && stored !== page.voice) setVoice(page, stored);
    const state = readState();
    restoreFilters(page, state);

    page.ready = loadCatalog(page).then((rows) => {
      page.catalog = rows.slice();
      reindex(page);
      if (!root.isConnected) return;
      filter(page, { keep: true, noSave: true, quiet: true, rendered: state && state.rendered });
      restorePlace(page, state);
    });
    page.ready.catch((err) => {
      console.error("[Songbook] catalog", err);
      if (root.isConnected) showLoadError(page);
    });
  }

  window.BPSongbook = { init, keyOf, letterOf };
})();
