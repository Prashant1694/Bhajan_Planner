/* A bhajan's page (R8, 2026-12-02; first built in R2.5): the behaviour of views/bhajan-details.ejs.
   - The pitch: Yours, Gents, Ladies (a radio group). The one picked sets the tanpura button, the keyboard's Sa and the
     Sing view's Sa; a visitor's first pick is the voice last chosen on this device (the Songbook's bp_bank_voice).
   - The tanpura (tanpura.js) in that key; its button follows the tanpura (bp:media).
   - The words, a mala: their size starts so most lines fit on one line (20 to 26 px) until the singer picks one with
     A- and A+ (kept on the device).
   - Sing: the words alone on the evening sky in a full-screen dialog, sized so the whole bhajan fits, two columns
     sideways when it is long; the screen kept on (Wake Lock) while it is open; a tap marks a line.
   - The raag on a keyboard: two octaves from C, Sa in gold, the raag's notes (the deity's colour) where the Songbook
     has them, else Pa; a tap on a key or a note plays it, and several fingers on the keys play a chord.
   - Listen: the recording in a dock above the buttons (YouTube's own player from youtube-nocookie.com, or a sound
     file's player); it stops when the app's detail sheet closes (bp:detailclose) or the Sing view opens (YouTube's
     player must stay in sight while it plays).
   - Save (the singer's repertoire), Report a mistake (a ticket kept on the device; a dot on "Your reports" when the
     admins have replied), More (the sheet, print, copy, share, report).
   window.BPBhajanPage.init(root) runs when the page is set up (script.js's initPageEnhancements): on a first load and
   each time the app shows a bhajan in its detail sheet.
   Words: the page's language (window.BPI18n, js.bhajan.*); the keyboard's swaras in its letters (term.swaraShort.*:
   S R G M P D N, सा रे ग म प ध नि), the deity through its terms. */
(function () {
  "use strict";

  if (window.BPBhajanPage) return;

  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);
  const term = (kind, value) => (window.BPI18n && window.BPI18n.term ? window.BPI18n.term(kind, value) : String(value || ""));
  // A swara as the keyboard writes it: "R2" -> "R2" in English, "रे2" in Hindi (the letter through the terms).
  const swaraName = (s) => {
    const m = /^([SRGMPDN])(\d?)$/.exec(String(s || ""));
    return m ? term("swaraShort", m[1]) + m[2] : String(s || "");
  };
  const tanpuraLabel = (note) => (note ? t("js.bhajan.tanpuraIn", { note }) : t("js.bhajan.tanpura"));

  const WORDS_KEY = "bp_bhajan_words_size";
  const LETTERS_KEY = "bp_bhajan_letters"; // "roman": the words in Roman letters on a Hindi or Gujarati page (L9)
  const VOICE_KEY = "bp_bank_voice";
  const TICKETS_KEY = "bp_my_report_tickets";
  const MIN_SIZE = 14;
  const MAX_SIZE = 40;
  const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const SWARA = { S: 0, R1: 1, R2: 2, R3: 3, G1: 2, G2: 3, G3: 4, M1: 5, M2: 6, P: 7, D1: 8, D2: 9, D3: 10, N1: 9, N2: 10, N3: 11 };
  const SVG = "http://www.w3.org/2000/svg";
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

  function read(key) {
    try {
      return localStorage.getItem(key) || "";
    } catch (_) {
      return "";
    }
  }

  function store(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (_) {}
  }

  // ---------------------------------------------------------------- the pitch and the tanpura
  const keyButtons = (root) => Array.from(root.querySelectorAll("[data-action='bhajan-key']"));

  function tanpuraState() {
    try {
      return window.BhajanTanpura && typeof window.BhajanTanpura.getState === "function" ? window.BhajanTanpura.getState() : null;
    } catch (_) {
      return null;
    }
  }

  function syncTanpura(root) {
    const s = tanpuraState();
    const on = Boolean(s && s.isPlaying && (!root.dataset.sa || s.pitchNote === root.dataset.sa));
    root.querySelectorAll("[data-action='bhajan-tanpura']").forEach((b) => b.setAttribute("aria-pressed", on ? "true" : "false"));
  }

  function pickKey(root, btn, how) {
    if (!btn || btn.disabled) return;
    keyButtons(root).forEach((k) => {
      const on = k === btn;
      k.setAttribute("aria-checked", on ? "true" : "false");
      k.tabIndex = on ? 0 : -1;
    });
    const note = btn.dataset.pitch || "";
    const scale = btn.dataset.scale || "";
    root.dataset.sa = note;
    const why = root.querySelector("[data-role='key-why']");
    if (why) why.textContent = btn.dataset.why || "";
    root.querySelectorAll("[data-action='bhajan-tanpura']").forEach((t) => {
      t.dataset.pitch = note;
      t.disabled = !note;
      t.setAttribute("aria-label", tanpuraLabel(note));
    });
    const sa = root.querySelector("[data-role='sing-sa']");
    if (sa) sa.textContent = note ? t("js.bhajan.singSa", { note, scale }) : "";
    drawKeyboard(root);
    if (how === "tap") {
      if (btn.dataset.voice === "gents" || btn.dataset.voice === "ladies") store(VOICE_KEY, btn.dataset.voice === "ladies" ? "f" : "m");
      const s = tanpuraState();
      if (s && s.isPlaying && note && s.pitchNote !== note && typeof window.playTanpuraPitch === "function") window.playTanpuraPitch(note);
    }
    syncTanpura(root);
  }

  function toggleTanpura(root, btn) {
    const note = btn.dataset.pitch || "";
    if (!note) return;
    const s = tanpuraState();
    if (s && s.isPlaying && s.pitchNote === note && window.BhajanTanpura && typeof window.BhajanTanpura.stop === "function") {
      window.BhajanTanpura.stop();
    } else if (typeof window.playTanpuraPitch === "function") {
      window.playTanpuraPitch(note);
      toast(t("js.bhajan.tanpuraIn", { note }));
    }
    setTimeout(() => syncTanpura(root), 60);
  }

  // Left and right (or up and down) move along the pitch choices, as in any radio group.
  function keyArrows(root, e) {
    const keys = keyButtons(root).filter((k) => !k.disabled);
    const at = keys.indexOf(e.target.closest("[data-action='bhajan-key']"));
    if (at === -1) return;
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = keys[(at + step + keys.length) % keys.length];
    pickKey(root, next, "tap");
    next.focus();
  }

  // ---------------------------------------------------------------- the words
  // As large as lets four lines in five fit on one line (20 to 26 px), measured in the words' own face.
  function autoSize(mala) {
    const room = mala.clientWidth - (parseFloat(getComputedStyle(mala).paddingLeft) || 0);
    if (room <= 0) return 22;
    const probe = document.createElement("span");
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.whiteSpace = "nowrap";
    probe.style.fontSize = "20px";
    mala.appendChild(probe);
    const widths = [];
    mala.querySelectorAll(".sd-mala__line").forEach((line) => {
      const copy = line.cloneNode(true);
      copy.querySelectorAll(".sd-mala__again, .sd-visually-hidden").forEach((x) => x.remove());
      probe.textContent = copy.textContent;
      widths.push(probe.offsetWidth);
    });
    probe.remove();
    if (!widths.length) return 22;
    widths.sort((a, b) => a - b);
    const typical = widths[Math.min(widths.length - 1, Math.floor(widths.length * 0.8))] || 1;
    return Math.max(20, Math.min(26, Math.floor((20 * room) / typical)));
  }

  // The page's words: in Hindi or Gujarati there are two, the script's and the Roman letters (L9); one shows.
  const pageMalas = (root) =>
    Array.from(root.querySelectorAll("#lyricsContainer, #lyricsContainerRoman"));
  const shownMala = (root) => pageMalas(root).find((m) => !m.closest("[hidden]")) || null;

  function setWordsSize(root, size, remember) {
    const malas = pageMalas(root);
    if (!malas.length) return;
    const n = Math.max(MIN_SIZE, Math.min(MAX_SIZE, Math.round(size)));
    malas.forEach((mala) => mala.style.setProperty("--sd-lyrics-size", n + "px"));
    root.dataset.size = String(n);
    const smaller = root.querySelector("#fontDec");
    const larger = root.querySelector("#fontInc");
    if (smaller) smaller.disabled = n <= MIN_SIZE;
    if (larger) larger.disabled = n >= MAX_SIZE;
    if (remember) store(WORDS_KEY, String(n));
  }

  function sizeWords(root) {
    const mala = shownMala(root);
    if (!mala) return;
    const kept = parseInt(read(WORDS_KEY), 10);
    setWordsSize(root, isNaN(kept) ? autoSize(mala) : kept, false);
  }

  // The words in the page's script or in Roman letters (L9), on the page and in the Sing view; the choice is kept.
  function showLetters(root, roman, remember) {
    const blocks = root.querySelectorAll("[data-letters]");
    if (!blocks.length) return;
    blocks.forEach((b) => {
      b.hidden = (b.getAttribute("data-letters") === "roman") !== roman;
    });
    root
      .querySelectorAll("[data-action='bhajan-letters']")
      .forEach((b) => b.setAttribute("aria-pressed", roman ? "true" : "false"));
    if (remember) store(LETTERS_KEY, roman ? "roman" : "");
  }

  // Copy takes the words in the letters on the screen (L9): the Hindi or Gujarati script, or the Roman.
  function copyWords(root) {
    const letters = root.querySelector('[data-letters="script"]');
    const raw = (letters && !letters.hidden && root.querySelector("#rawBhajanScript")) || root.querySelector("#rawBhajanData");
    if (!raw) return;
    const words = (raw.content ? raw.content.textContent : raw.textContent || "").trim();
    if (!words) return;
    const title = raw.getAttribute("data-title") || t("common.bhajan");
    const deity = term("deity", raw.getAttribute("data-deity") || "");
    const text = title + (deity ? " (" + deity + ")" : "") + "\n\n" + words + "\n\n— " + t("common.orgName");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast(t("js.bhajan.copied")),
        () => toast(t("js.bhajan.copyFailed"))
      );
    } else {
      toast(t("js.bhajan.cannotCopy"));
    }
  }

  function share(root) {
    const raw = root.querySelector("#rawBhajanData");
    const title = (raw && raw.getAttribute("data-title")) || document.title;
    const url = location.origin + "/bhajan/" + encodeURIComponent(root.dataset.id);
    if (navigator.share) {
      navigator.share({ title: title, text: title, url: url }).catch(() => {});
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        () => toast(t("js.bhajan.linkCopied")),
        () => toast(t("js.bhajan.linkFailed"))
      );
    } else {
      toast(url);
    }
  }

  // ---------------------------------------------------------------- Sing
  let wake = null;
  async function keepAwake(root, on) {
    const note = root.querySelector("[data-role='sing-awake']");
    if (!on) {
      if (wake) wake.release().catch(() => {});
      wake = null;
      if (note) note.classList.remove("is-on");
      return;
    }
    try {
      if (navigator.wakeLock && typeof navigator.wakeLock.request === "function") {
        wake = await navigator.wakeLock.request("screen");
        if (note) note.classList.add("is-on");
        wake.addEventListener("release", () => {
          wake = null;
          if (note) note.classList.remove("is-on");
        });
      }
    } catch (_) {
      if (note) note.classList.remove("is-on");
    }
  }

  // The whole bhajan on one screen: 34 px, or smaller when a long bhajan needs it to fit the screen's height (down
  // to 16 px; a wrapped line's rest is set in, with no bead, so it still reads as one line); then the singer's own
  // steps (A- and A+, 2 px each).
  function fitSing(root) {
    const dialog = root.querySelector("#bhajanSing");
    if (!dialog || !dialog.open) return;
    const body = dialog.querySelector("[data-role='sing-body']");
    const mala = body && body.querySelector(".sd-mala");
    if (!mala) return;
    const lines = mala.querySelectorAll(".sd-mala__line").length;
    mala.classList.toggle("is-two", window.innerWidth > window.innerHeight * 1.15 && lines > 6);
    const room = body.clientHeight - 16;
    let lo = 16;
    let hi = 34;
    while (hi - lo > 0.5) {
      const mid = (lo + hi) / 2;
      mala.style.setProperty("--sd-sing-size", mid + "px");
      if (mala.scrollHeight <= room && mala.scrollWidth <= mala.clientWidth + 1) lo = mid;
      else hi = mid;
    }
    const step = Number(dialog.dataset.step) || 0;
    mala.style.setProperty("--sd-sing-size", Math.max(16, lo + step * 2) + "px");
  }

  function openSing(root) {
    const dialog = root.querySelector("#bhajanSing");
    if (!dialog) return;
    closeDock(root, true);
    if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
    // Full screen on a phone's browser (the bars go); an installed app already has the screen.
    try {
      if (dialog.requestFullscreen && !document.fullscreenElement && window.matchMedia("(pointer: coarse)").matches) {
        dialog.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
      }
    } catch (_) {}
    requestAnimationFrame(() => fitSing(root));
    keepAwake(root, true).then(() => fitSing(root));
  }

  function closeSing(root) {
    const dialog = root.querySelector("#bhajanSing");
    if (dialog && dialog.open) dialog.close();
  }

  function markLine(root, line) {
    const mala = line.closest(".sd-mala");
    const was = line.classList.contains("is-here");
    mala.querySelectorAll(".sd-mala__line.is-here").forEach((l) => l.classList.remove("is-here"));
    if (!was) line.classList.add("is-here");
    mala.classList.toggle("has-here", !was);
  }

  // ---------------------------------------------------------------- the raag on a keyboard
  // The keys play a real piano (2026-12-02, the user: "a real piano or a real soft harmonium which sounds sweet"): the
  // soft notes of a Kawai grand from the Versilian Community Sample Library (public domain), every second key from
  // middle C to C6, each tuned to the cent (/audio/piano/<note>.wav, 2 s); a key between two plays the one below a
  // semitone up. A note is fetched the first time it is played and kept for the visit; a little room round it.
  const PIANO = [60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80, 82, 84];
  const pianoNotes = new Map();
  let audio = null;
  let room = null;

  function sound() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === "suspended") audio.resume().catch(() => {});
      return audio;
    } catch (_) {
      return null;
    }
  }

  // A small, warm room: a short reverb made here (decaying noise, softened), a little of it under each note.
  function roomOf(ctx) {
    if (room) return room;
    const length = Math.floor(ctx.sampleRate * 1.3);
    const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const data = impulse.getChannelData(c);
      let soft = 0;
      for (let i = 0; i < length; i++) {
        soft = soft * 0.62 + (Math.random() * 2 - 1) * 0.38;
        data[i] = soft * Math.pow(1 - i / length, 3.2);
      }
    }
    const convolver = ctx.createConvolver();
    convolver.buffer = impulse;
    const wet = ctx.createGain();
    wet.gain.value = 0.22;
    convolver.connect(wet);
    wet.connect(ctx.destination);
    room = convolver;
    return room;
  }

  const pianoFile = (midi) => NOTES[midi % 12].toLowerCase().replace("#", "s") + (Math.floor(midi / 12) - 1);

  function pianoNote(ctx, midi) {
    if (!pianoNotes.has(midi)) {
      const loading = fetch("/audio/piano/" + pianoFile(midi) + ".wav")
        .then((r) => {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.arrayBuffer();
        })
        .then((bytes) => new Promise((resolve, reject) => ctx.decodeAudioData(bytes, resolve, reject)));
      loading.catch(() => pianoNotes.delete(midi));
      pianoNotes.set(midi, loading);
    }
    return pianoNotes.get(midi);
  }

  // The recorded note nearest below or at the key (keys between two recorded notes play the lower one a semitone up).
  function pianoBase(midi) {
    const at = Math.max(PIANO[0], Math.min(PIANO[PIANO.length - 1], midi));
    let base = PIANO[0];
    PIANO.forEach((m) => {
      if (m <= at) base = m;
    });
    return base;
  }

  // Plays a key; what it gives back lets the note be cut (cutNote).
  function playNote(midi) {
    const held = { level: null, cut: false };
    const ctx = sound();
    if (!ctx) return held;
    const base = pianoBase(midi);
    pianoNote(ctx, base)
      .then((buffer) => {
        if (held.cut) return;
        const voice = ctx.createBufferSource();
        voice.buffer = buffer;
        voice.playbackRate.value = Math.pow(2, (midi - base) / 12);
        const level = ctx.createGain();
        level.gain.value = 0.85;
        voice.connect(level);
        level.connect(ctx.destination);
        level.connect(roomOf(ctx));
        voice.start();
        held.level = level;
      })
      .catch(() => {});
    return held;
  }

  // A note fades out in 80 ms (a finger the browser took back to scroll the page).
  function cutNote(held) {
    held.cut = true;
    if (!held.level || !audio) return;
    const gain = held.level.gain;
    const now = audio.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(0, now + 0.08);
  }

  // Several fingers at once (2026-12-02, the user: "allow multi finger tap, only in the piano section, so its possible
  // to play multiple keys, but only the section of piano should have the multi touch not the whole app"). A key plays
  // as a finger (or the mouse button) goes down on it, each finger its own key, so a chord sounds; a single tap's
  // click plays nothing more. Only the keyboard is touched: its CSS (touch-action: pan-y) keeps fingers on the keys
  // from zooming the page, while a swipe up or down there still scrolls it, and a note the browser takes back for
  // that scroll (pointercancel) fades at once. The rest of the app keeps its pinch-zoom and its taps.
  const fingers = new Map();

  function pressKey(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const board = e.currentTarget;
    const key = e.target && e.target.closest ? e.target.closest("[data-k]") : null;
    if (!key || !board.contains(key)) return;
    // The pointer's later events come to the keyboard, wherever the finger or the mouse is let go.
    try {
      board.setPointerCapture(e.pointerId);
    } catch (_) {}
    const was = fingers.get(e.pointerId);
    if (was) was.key.classList.remove("is-down");
    key.classList.add("is-down");
    fingers.set(e.pointerId, { key, held: playNote(60 + Number(key.getAttribute("data-k"))) });
  }

  function liftKey(e) {
    // A phone's browser lets sound start when a finger is lifted (not when it lands): the first note of a visit that
    // began with a tap on a key sounds then.
    if (e.type === "pointerup") sound();
    const finger = fingers.get(e.pointerId);
    if (!finger) return;
    fingers.delete(e.pointerId);
    finger.key.classList.remove("is-down");
    if (e.type === "pointercancel") cutNote(finger.held);
  }

  function svg(name, attrs, text) {
    const el = document.createElementNS(SVG, name);
    Object.keys(attrs).forEach((k) => el.setAttribute(k, attrs[k]));
    if (text) el.textContent = text;
    return el;
  }

  function drawKeyboard(root) {
    const board = root.querySelector("[data-role='keyboard']");
    if (!board) return;
    const sa = NOTES.indexOf(root.dataset.sa || "");
    const swaras = (board.dataset.swaras || "").split(/\s+/).filter((s) => s in SWARA);
    const lit = new Map();
    if (sa !== -1) {
      (swaras.length ? swaras : ["S", "P"]).forEach((s) => lit.set(sa + SWARA[s], s));
      lit.set(sa, "S");
      lit.set(sa + 12, "S");
    }
    const kind = (k) => (!lit.has(k) ? "" : lit.get(k) === "S" ? "is-sa" : swaras.length ? "is-on" : "is-pa");
    const W = 336;
    const H = 100;
    const kw = W / 14;
    while (board.firstChild) board.removeChild(board.firstChild);
    const whites = [];
    const blacks = [];
    for (let k = 0; k < 24; k++) (NOTES[k % 12].length === 1 ? whites : blacks).push(k);
    whites.forEach((k, i) => {
      const c = kind(k);
      board.appendChild(svg("rect", { class: "sd-keys__w " + c, "data-k": k, x: i * kw + 0.5, y: 0.5, width: kw - 1, height: H - 1, rx: 4 }));
      if (c) board.appendChild(svg("text", { class: "sd-keys__label" + (c === "is-on" ? " on-ink" : ""), x: i * kw + kw / 2, y: H - 9 }, swaraName(lit.get(k))));
    });
    blacks.forEach((k) => {
      const x = whites.indexOf(k - 1) * kw + kw * 0.68;
      const c = kind(k);
      board.appendChild(svg("rect", { class: "sd-keys__b " + c, "data-k": k, x: x, y: 0, width: kw * 0.64, height: H * 0.6, rx: 3 }));
      if (c) board.appendChild(svg("text", { class: "sd-keys__label" + (c === "is-on" ? " on-ink" : ""), x: x + kw * 0.32, y: H * 0.6 - 7 }, swaraName(lit.get(k))));
    });
    const who = root.querySelector("[data-action='bhajan-key'][aria-checked='true']");
    const label = who ? t(who.dataset.voice === "yours" ? "js.bhajan.whoYours" : who.dataset.voice === "ladies" ? "js.bhajan.whoLadies" : "js.bhajan.whoGents") : "";
    board.setAttribute(
      "aria-label",
      sa === -1
        ? t("js.bhajan.keyboardNoPitch")
        : swaras.length
          ? t("js.bhajan.keyboardRaag", { sa: NOTES[sa], notes: swaras.map((s) => swaraName(s) + " " + NOTES[(sa + SWARA[s]) % 12]).join(", ") })
          : t("js.bhajan.keyboardPa", { sa: NOTES[sa], pa: NOTES[(sa + 7) % 12] })
    );
    const caption = root.querySelector("[data-role='raag-key']");
    if (caption) caption.textContent = sa === -1 ? t("js.bhajan.noPitch") : t("js.bhajan.onKeyboard", { sa: NOTES[sa], scale: who ? who.dataset.scale : "", who: label });
    const scale = root.querySelector("[data-role='scale']");
    if (scale) {
      while (scale.firstChild) scale.removeChild(scale.firstChild);
      if (sa !== -1) {
        swaras.forEach((s) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "sd-bhajan__swara";
          b.dataset.action = "bhajan-note";
          b.dataset.k = String(sa + SWARA[s]);
          const strong = document.createElement("b");
          strong.textContent = swaraName(s);
          b.appendChild(strong);
          b.appendChild(document.createTextNode(NOTES[(sa + SWARA[s]) % 12]));
          b.setAttribute("aria-label", t("js.bhajan.playNote", { swara: swaraName(s), note: NOTES[(sa + SWARA[s]) % 12] }));
          scale.appendChild(b);
        });
      }
    }
  }

  // ---------------------------------------------------------------- Listen (the recording, docked above the buttons)
  const PLAYER = /^https:\/\/www\.youtube-nocookie\.com\/embed\/[A-Za-z0-9_-]{11}\?/;

  function openDock(root) {
    const dock = root.querySelector("[data-role='dock']");
    if (!dock) return;
    dock.hidden = false;
    root.querySelectorAll("[data-action='bhajan-listen']").forEach((b) => b.setAttribute("aria-expanded", "true"));
    const box = dock.querySelector("[data-role='player']");
    const src = dock.getAttribute("data-embed") || "";
    if (box && PLAYER.test(src) && !box.querySelector("iframe")) {
      const frame = document.createElement("iframe");
      frame.src = src;
      frame.title = dock.getAttribute("data-title") || t("js.bhajan.recording");
      frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
      frame.allowFullscreen = true;
      frame.referrerPolicy = "strict-origin-when-cross-origin";
      frame.dataset.testid = "bhajan-recording-player";
      box.appendChild(frame);
    }
    const sound = dock.querySelector("audio");
    if (sound) sound.play().catch(() => {});
  }

  function closeDock(root, quiet) {
    const dock = root.querySelector("[data-role='dock']");
    if (!dock || dock.hidden) return;
    dock.querySelectorAll("iframe").forEach((f) => f.remove());
    dock.querySelectorAll("audio").forEach((a) => {
      try {
        a.pause();
      } catch (_) {}
    });
    dock.hidden = true;
    root.querySelectorAll("[data-action='bhajan-listen']").forEach((b) => b.setAttribute("aria-expanded", "false"));
    if (quiet) toast(t("js.bhajan.recordingStops"));
  }

  // The app's detail sheet closed: what plays on its page stops, and the Sing view closes.
  window.addEventListener("bp:detailclose", () => {
    document.querySelectorAll("[data-bhajan-root]").forEach((root) => {
      closeDock(root, false);
      closeSing(root);
    });
  });

  // ---------------------------------------------------------------- Save (the singer's repertoire)
  function showSaved(root, saved) {
    root.dataset.saved = saved ? "1" : "0";
    const btn = root.querySelector("#songbookBtn");
    if (btn) btn.setAttribute("aria-pressed", saved ? "true" : "false");
    const label = root.querySelector("#songbookBtnText");
    if (label) label.textContent = saved ? t("common.saved") : t("common.save");
    const remove = root.querySelector("#sbRemoveBtn");
    if (remove) remove.hidden = !saved;
    const save = root.querySelector("#sbSaveBtn");
    if (save) save.textContent = saved ? t("js.bhajan.saveChanges") : t("common.save");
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
      toast(saved ? t("js.bhajan.pitchSaved") : t("js.bank.savedTo"));
      if (window.AppShell && typeof window.AppShell.markStale === "function") window.AppShell.markStale(["hub", "bank"]);
    } catch (err) {
      toast((err && err.message) || t("js.bhajan.notSaved"));
    } finally {
      btn.disabled = false;
    }
  }

  async function takeOut(root) {
    const ok =
      window.BPUI && typeof window.BPUI.confirm === "function"
        ? await window.BPUI.confirm({ title: t("js.bhajan.takeOutTitle"), message: t("js.bhajan.takeOutText"), confirmText: t("js.bhajan.takeOut"), isDestructive: true })
        : window.confirm(t("js.bhajan.takeOutTitle"));
    if (!ok) return;
    try {
      const res = await postJson("/api/singer/songbook/toggle", { master_id: Number(root.dataset.id) });
      if (!res.ok) throw new Error(res.data.error || "");
      showSaved(root, false);
      closeSheet(root.querySelector("#songbookModal"));
      toast(t("js.bank.takenOut"));
      if (window.AppShell && typeof window.AppShell.markStale === "function") window.AppShell.markStale(["hub", "bank"]);
    } catch (err) {
      toast((err && err.message) || t("js.bhajan.stillIn"));
    }
  }

  // ---------------------------------------------------------------- Report a mistake
  function openReport(root, opener) {
    const dialog = root.querySelector("#reportModal");
    if (!dialog) return;
    closeSheet(root.querySelector("#bhajanMoreSheet"));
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
      toast(t("js.bhajan.chooseWrong"));
      return;
    }
    const visitor = read("bp_device_id");
    btn.disabled = true;
    btn.textContent = t("js.bhajan.sending");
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
        const kept = JSON.parse(read(TICKETS_KEY) || "[]");
        if (code && kept.indexOf(code) === -1) {
          kept.unshift(code);
          store(TICKETS_KEY, JSON.stringify(kept));
        }
      } catch (_) {}
      root.querySelector("#createdTicketCode").textContent = code;
      root.querySelector("#reportFormBody").hidden = true;
      root.querySelector("#reportSuccessBody").hidden = false;
      form.reset();
    } catch (err) {
      toast((err && err.message) || t("js.bhajan.reportFailed"));
    } finally {
      btn.disabled = false;
      btn.textContent = t("js.bhajan.send");
    }
  }

  // A dot on "Your reports" when the admins have replied to one sent from this device.
  function checkReplies(root) {
    let tickets = [];
    try {
      tickets = JSON.parse(read(TICKETS_KEY) || "[]");
    } catch (_) {}
    const visitor = read("bp_device_id");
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
  const pages = new Set();
  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      pages.forEach((root) => {
        if (!root.isConnected) {
          pages.delete(root);
          return;
        }
        if (!read(WORDS_KEY)) sizeWords(root);
        fitSing(root);
        drawKeyboard(root);
      });
    }, 150);
  });
  window.addEventListener("bp:media", () => pages.forEach(syncTanpura));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    pages.forEach((root) => {
      const dialog = root.querySelector("#bhajanSing");
      if (dialog && dialog.open && !wake) keepAwake(root, true);
    });
  });

  // The PDF reader of the sheet window (ui/sheet-reader.js; the same addresses) comes to a phone while a bhajan with a
  // sheet is read, 440 KB once, so that the first sheet opens as fast as the next ones. Not when the phone saves data.
  const READER = "/js/vendor/pdfjs-5.4.624/";
  let readerAsked = false;
  function bringReader(root) {
    const line = navigator.connection || {};
    if (readerAsked || line.saveData || /2g/.test(line.effectiveType || "")) return;
    if (!window.matchMedia("(hover: none) and (pointer: coarse)").matches || !root.querySelector("a[href^='/sheets/']")) return;
    setTimeout(() => {
      if (readerAsked || !root.isConnected || document.hidden) return;
      readerAsked = true;
      ["pdf.min.mjs", "pdf.worker.min.mjs"].forEach((file) => {
        fetch(READER + file + "?v=1", { priority: "low" })
          .then((res) => res.blob())
          .catch(() => (readerAsked = false));
      });
    }, 1500);
  }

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
    pages.add(root);

    // A visitor's first pitch: the voice last chosen on this device.
    let first = root.querySelector("[data-action='bhajan-key'][aria-checked='true']");
    if (root.dataset.guess === "1") {
      const voice = read(VOICE_KEY) === "f" ? "ladies" : read(VOICE_KEY) === "m" ? "gents" : "";
      const stored = voice && root.querySelector("[data-action='bhajan-key'][data-voice='" + voice + "']");
      if (stored && !stored.disabled) first = stored;
    }
    pickKey(root, first || keyButtons(root)[0], "init");
    showLetters(root, read(LETTERS_KEY) === "roman", false);
    sizeWords(root);
    bringReader(root);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        if (root.isConnected && !read(WORDS_KEY)) sizeWords(root);
      });
    }

    root.addEventListener("click", (e) => {
      const line = e.target.closest(".sd-sing .sd-mala__line");
      if (line && root.contains(line)) {
        markLine(root, line);
        return;
      }
      // The keys play as they are pressed (pressKey); a browser without pointer events plays them on the click.
      const key = e.target.closest(".sd-keys [data-k]");
      if (key && root.contains(key)) {
        if (!window.PointerEvent) playNote(60 + Number(key.getAttribute("data-k")));
        return;
      }
      const el = e.target.closest("[data-action]");
      if (!el || !root.contains(el)) return;
      switch (el.getAttribute("data-action")) {
        case "bhajan-key":
          pickKey(root, el, "tap");
          break;
        case "bhajan-tanpura":
          toggleTanpura(root, el);
          break;
        case "bhajan-font":
          setWordsSize(root, (Number(root.dataset.size) || 22) + (Number(el.getAttribute("data-step")) || 0), true);
          break;
        case "bhajan-note":
          playNote(60 + Number(el.dataset.k));
          break;
        case "bhajan-sing":
          openSing(root);
          break;
        case "sing-close":
          closeSing(root);
          break;
        case "sing-size": {
          const dialog = root.querySelector("#bhajanSing");
          dialog.dataset.step = String(Math.max(-5, Math.min(3, (Number(dialog.dataset.step) || 0) + (Number(el.getAttribute("data-step")) || 0))));
          fitSing(root);
          break;
        }
        case "bhajan-listen":
          if (root.querySelector("[data-role='dock']") && !root.querySelector("[data-role='dock']").hidden) closeDock(root, false);
          else openDock(root);
          break;
        case "bhajan-listen-close":
          closeDock(root, false);
          break;
        case "bhajan-ours-play":
          // Just this bhajan, in the session player (release plan S7d).
          if (typeof window.playSessionAudioBtn === "function") window.playSessionAudioBtn(el);
          break;
        case "bhajan-more":
          openSheet(root.querySelector("#bhajanMoreSheet"), el);
          break;
        case "bhajan-copy":
          copyWords(root);
          closeSheet(root.querySelector("#bhajanMoreSheet"));
          break;
        case "bhajan-share":
          share(root);
          closeSheet(root.querySelector("#bhajanMoreSheet"));
          break;
        case "bhajan-print":
          closeSheet(root.querySelector("#bhajanMoreSheet"));
          setTimeout(() => window.print(), 60);
          break;
        case "bhajan-save":
          openSheet(root.querySelector("#songbookModal"), el);
          break;
        case "bhajan-unsave":
          takeOut(root);
          break;
        case "bhajan-report":
          openReport(root, el);
          break;
        case "bhajan-letters":
          showLetters(root, el.getAttribute("aria-pressed") !== "true", true);
          sizeWords(root);
          break;
        default:
          break;
      }
    });
    root.addEventListener("keydown", (e) => keyArrows(root, e));
    const board = root.querySelector("[data-role='keyboard']");
    if (board && window.PointerEvent) {
      board.addEventListener("pointerdown", pressKey);
      board.addEventListener("pointerup", liftKey);
      board.addEventListener("pointercancel", liftKey);
    }
    const sing = root.querySelector("#bhajanSing");
    if (sing) {
      sing.addEventListener("close", () => {
        keepAwake(root, false);
        try {
          if (document.fullscreenElement === sing) document.exitFullscreen().catch(() => {});
        } catch (_) {}
      });
    }
    const songbook = root.querySelector("#songbookForm");
    if (songbook) songbook.addEventListener("submit", (e) => saveToRepertoire(root, e));
    const report = root.querySelector("#bhajanReportForm");
    if (report) report.addEventListener("submit", (e) => sendReport(root, e));

    refreshSaved(root);
    checkReplies(root);
  }

  window.BPBhajanPage = { init };
})();
