/* Mark a bhajan (views/submit-form.ejs), redesigned (R7.7): one step on screen at a time over one form.
   1. The deity: under the bhajans already marked, one tap from your songbook (it fills everything and goes to the
      check), or a deity's place (a button; a full one shows who sings it).
   2. The bhajan: the deity's bhajans as a list under the search, yours first, any already in the lineup said so; once
      chosen, its raag, lyrics and sheet, and whether someone else has it.
   3. The scale on the pitch dial (or typed), with Sa large and on the tanpura; the tempo (preset from the songbook).
   4. The check: your bhajan as the Live Plan will show it, who you sing with, then Mark it. The router posts the form
      (in the Mark tab); the server keeps every rule.
   window.BPMark.init(root, url) runs when the page is set up: script.js's initPageEnhancements, on the first load
   and each time the app shell mounts the page. The helpers that open the page's sheets stay global (as they were).
   Words: the page's language (window.BPI18n, js.mark.*); deity names, tempos and raags through its terms, so the
   form still sends the stored English values. */
(function () {
  "use strict";

  if (window.BPMark) return;

  const SCALES = ["1", "1.5", "2", "2.5", "3", "4", "4.5", "5", "5.5", "6", "6.5", "7"];
  const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const TEMPOS = ["slow", "medium slow", "medium", "medium fast", "fast"];
  const DIAL_STOPS = 5;
  const LIST_SHOWN = 60;

  // ---------------------------------------------------------------- words
  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);
  const term = (kind, value) => (window.BPI18n && window.BPI18n.term ? window.BPI18n.term(kind, value) : String(value || ""));
  // A deity as the page's language writes it ("SarvaDharma" reads "Sarva Dharma").
  const deityName = (deity) => term("deity", deity);
  // A tempo as the page's language says it; one the terms do not know ("Keherwa") as written, capitalised.
  const speedName = (value) => {
    const raw = String(value || "");
    const word = term("speed", raw);
    return word === raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : word;
  };

  // ---------------------------------------------------------------- sheets
  function openSheet(id, opener) {
    const dialog = document.getElementById(id);
    if (!dialog) return;
    if (window.BPUI && typeof window.BPUI.openSheet === "function") window.BPUI.openSheet(dialog, opener);
    else if (dialog.tagName === "DIALOG" && !dialog.open && typeof dialog.showModal === "function") dialog.showModal();
  }

  function closeSheet(id) {
    const dialog = document.getElementById(id);
    if (!dialog) return;
    if (window.BPUI && typeof window.BPUI.closeSheet === "function") window.BPUI.closeSheet(dialog);
    else if (dialog.open) dialog.close();
  }

  // Who sings a full place.
  function showDetails(deity, singer, bhajan, scale, speed, opener) {
    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    set("modalDeityName", deity ? t("js.mark.full", { deity: deityName(deity) }) : t("js.mark.placeFull"));
    set("modalSinger", singer || "---");
    set("modalBhajan", bhajan || "---");
    set("modalScale", scale || t("common.notGiven"));
    set("modalSpeed", speed ? speedName(speed) : t("common.notGiven"));
    openSheet("detailsModal", opener);
  }

  window.showDetails = showDetails;
  window.closeModal = (id) => closeSheet(id || "detailsModal");
  window.openSelectBhajanModal = () => openSheet("selectBhajanModal");
  window.closeSelectBhajanModal = () => {
    closeSheet("selectBhajanModal");
    const titleInput = document.getElementById("bhajanTitleInput");
    if (titleInput) titleInput.focus();
  };

  // ---------------------------------------------------------------- scales
  // "5P", "4.5", "1.5M", "C#" → its place among the twelve (0-11) and its P/M ending.
  function parseScale(value) {
    const text = String(value || "").trim();
    let m = text.match(/^(\d+(?:\.\d+)?)\s*([PMpm])?$/);
    if (m && SCALES.includes(m[1])) return { index: SCALES.indexOf(m[1]), suffix: (m[2] || "").toUpperCase() };
    m = text.match(/^([A-Ga-g])\s*(#|b)?$/);
    if (m) {
      let index = NOTES.indexOf(m[1].toUpperCase());
      if (m[2] === "#") index += 1;
      if (m[2] === "b") index -= 1;
      return { index: (index + 12) % 12, suffix: "" };
    }
    return null;
  }

  // Sa's note for a scale ("5P" → G; "1M" is Sa at Ma: the note five steps up).
  function noteOf(value) {
    const parsed = parseScale(value);
    if (!parsed) return "";
    return NOTES[(parsed.index + (parsed.suffix === "M" ? 5 : 0)) % 12];
  }

  // A deity name as the tiles have it (the songbook says "Devi" for "Mata", "Anjaneya" for "Hanuman").
  const sameDeity = (a, b) => {
    const x = String(a || "").trim().toLowerCase().replace(/\s+/g, "");
    const y = String(b || "").trim().toLowerCase().replace(/\s+/g, "");
    const alias = { mata: "devi", devi: "mata", hanuman: "anjaneya", anjaneya: "hanuman" };
    return x === y || alias[x] === y;
  };

  // The query of the page being set up (in the app shell, the page the router just loaded: audit P4.3).
  function pageQuery(url) {
    if (!url) return window.location.search;
    try {
      return new URL(url, window.location.origin).search;
    } catch {
      return window.location.search;
    }
  }

  // ---------------------------------------------------------------- the page
  function init(root, url) {
    const scope = root || document;
    const form = scope.querySelector("#bhajanForm") || document.getElementById("bhajanForm");
    if (!form || form.dataset.submitFormBound === "1") return;
    form.dataset.submitFormBound = "1";

    const page = form.closest("[data-mark-root]") || document;
    const isAdmin = form.querySelector('input[name="admin"]')?.value === "true";
    const sessionDate = () => form.querySelector('[name="session_date"]')?.value || "";

    const singerList = document.getElementById("singerList");
    const singerInput = document.getElementById("singerName");
    const singerSuggestions = document.getElementById("singerSuggestions");
    const genderSelect = document.getElementById("gender");
    const lockedGenderInput = document.getElementById("lockedGender");
    const titleInput = document.getElementById("bhajanTitleInput");
    const suggestions = document.getElementById("bhajanSuggestions");
    const masterIdInput = document.getElementById("selectedMasterBhajanId");
    const scaleInput = document.getElementById("scaleInput");
    const speedInput = document.getElementById("speedInput");
    const dial = page.querySelector('[data-role="scale-dial"]');
    const tempoGroup = page.querySelector('[data-role="tempo"]');
    const tempoNote = page.querySelector('[data-role="tempo-note"]');
    const role = (name) => page.querySelector(`[data-role="${name}"]`);

    let singerNames = [];
    let singersByName = new Map();
    let activeSingerIndex = -1;
    let selectedDeity = document.getElementById("selectedDeity")?.value || null;
    let selectedCard = null;
    let currentMasterBhajans = [];
    let activeSuggestionIndex = -1;
    let searchTimeout = null;
    // A pitch the singer keeps (a pick from their songbook, or "Mark this bhajan" with a scale) wins over the
    // songbook's own; and a pick goes straight to the check once its bhajan is found.
    let pinnedScale = "";
    let jumpToCheck = false;

    // Titles already in this session's lineup, and the bhajans this singer keeps (the list puts these first).
    const inLineup = new Set(Array.from(page.querySelectorAll(".sd-mark__lineup-list [data-title]")).map((li) => li.getAttribute("data-title")));
    // The bhajan chosen is one of them (titles as the server compares them: spaces collapsed, any case).
    const plainTitle = (text) => String(text || "").trim().replace(/\s+/g, " ").toLowerCase();
    const alreadyInLineup = () => Boolean(titleInput && inLineup.has(plainTitle(titleInput.value)));
    const yours = new Map(Array.from(page.querySelectorAll('[data-action="mark-pick"]')).map((b) => [Number(b.dataset.masterId), b.dataset.scale || ""]));

    // ---- The steps: one on screen; Next checks the step, Back and Change go back ----
    let step = 1;

    function goTo(n, opts) {
      const target = Math.max(1, Math.min(4, n));
      step = target;
      page.dataset.step = String(target);
      page.querySelectorAll("[data-mark-step]").forEach((s) => {
        s.hidden = Number(s.dataset.markStep) !== target;
      });
      page.querySelectorAll("[data-stepbar]").forEach((bar) => {
        const i = Number(bar.dataset.stepbar);
        bar.classList.toggle("is-on", i <= target);
      });
      const of = role("step-of");
      if (of) of.textContent = t("js.mark.stepOf", { n: target });
      if (target === 2) renderBhajanSuggestions();
      if (target === 3) renderDial();
      if (target === 4) fillCheck();
      if (!(opts && opts.quiet)) {
        const heading = page.querySelector(`#markStep${target}`);
        (page.querySelector(".sd-mark__head") || heading)?.scrollIntoView({ block: "start" });
        heading?.focus({ preventScroll: true });
      }
    }

    function toast(text) {
      if (window.BPUI && typeof window.BPUI.toast === "function") window.BPUI.toast(text);
    }

    // What each step needs before the next; quiet: only whether it has it (no message).
    function ready(n, quiet) {
      if (n === 1) {
        if (!singerInput?.closest("[hidden]")) {
          for (const field of [singerInput, genderSelect]) {
            if (field && !field.disabled && !field.checkValidity()) {
              if (!quiet) field.reportValidity();
              return false;
            }
          }
        }
        const dateInput = form.querySelector('input[type="date"][name="session_date"]');
        if (dateInput && !dateInput.checkValidity()) {
          if (!quiet) dateInput.reportValidity();
          return false;
        }
        if (!document.getElementById("selectedDeity")?.value) {
          if (!quiet) {
            toast(t("js.mark.deityFirst"));
            page.querySelector(".sd-mark__deities")?.scrollIntoView({ behavior: "smooth", block: "center" });
          }
          return false;
        }
        return true;
      }
      if (n === 2) {
        if (!masterIdInput || !masterIdInput.value) {
          if (quiet) return false;
          if (titleInput && titleInput.value.trim()) window.openSelectBhajanModal();
          else {
            toast(t("js.mark.fromList"));
            titleInput?.focus();
          }
          return false;
        }
        // Someone already has it this session: said here, not after step 4 (release plan S2.8).
        if (alreadyInLineup()) {
          if (!quiet) {
            toast(t("js.mark.alreadyInLineup"));
            titleInput?.focus();
          }
          return false;
        }
        return true;
      }
      return true;
    }

    page.addEventListener("click", (e) => {
      const next = e.target.closest("[data-mark-next]");
      if (next && page.contains(next)) {
        const to = Number(next.dataset.markNext);
        for (let n = step; n < to; n++) if (!ready(n)) return;
        goTo(to);
        return;
      }
      const back = e.target.closest("[data-mark-back], [data-mark-change]");
      if (back && page.contains(back)) goTo(Number(back.dataset.markBack || back.dataset.markChange));
    });

    // ---- The pitch dial: five scales around the one chosen; the typed box is the one the form sends ----
    let dialStart = 5;
    let dialSuffix = "P";
    let fromDial = false;

    function showSa() {
      const value = scaleInput ? scaleInput.value.trim() : "";
      const note = role("sa-note");
      const scale = role("sa-scale");
      const parsed = parseScale(value);
      if (note) note.textContent = parsed ? noteOf(value) : "–";
      if (scale) scale.textContent = parsed ? t("js.mark.scale", { scale: value }) : t("js.mark.chooseBelow");
    }

    function renderDial() {
      showSa();
      if (!dial || !scaleInput) return;
      const parsed = parseScale(scaleInput.value);
      const center = parsed ? parsed.index : 7;
      dialStart = Math.min(Math.max(center - 2, 0), SCALES.length - DIAL_STOPS);
      dialSuffix = parsed ? parsed.suffix : dialSuffix;
      dial.classList.toggle("is-unset", !parsed);
      const list = dial.querySelector(".sd-dial__stops");
      list.textContent = "";
      for (let i = dialStart; i < dialStart + DIAL_STOPS; i++) {
        const stop = document.createElement("li");
        stop.className = "sd-dial__stop";
        stop.dataset.value = SCALES[i] + dialSuffix;
        stop.dataset.text = t("js.mark.dialStop", { scale: SCALES[i] + dialSuffix, note: NOTES[i] });
        const value = document.createElement("span");
        value.className = "sd-dial__value";
        value.textContent = SCALES[i] + dialSuffix;
        const note = document.createElement("span");
        note.className = "sd-dial__note";
        note.textContent = NOTES[i];
        stop.append(value, note);
        list.appendChild(stop);
      }
      const range = dial.querySelector(".sd-dial__range");
      range.value = String(center - dialStart);
      if (window.BPUI) window.BPUI.init(dial.parentElement);
    }

    if (dial) {
      const range = dial.querySelector(".sd-dial__range");
      range.addEventListener("input", () => {
        if (!scaleInput) return;
        fromDial = true;
        scaleInput.value = SCALES[dialStart + Number(range.value)] + dialSuffix;
        scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
        fromDial = false;
        dial.classList.remove("is-unset");
      });
      // Let go: the dial turns so that the chosen scale is in the middle.
      range.addEventListener("change", renderDial);
    }
    scaleInput?.addEventListener("input", () => {
      if (!fromDial) renderDial();
      else showSa();
    });

    document.getElementById("btnAuditionScale")?.addEventListener("click", () => {
      if (typeof window.playTanpuraPitch === "function") window.playTanpuraPitch(scaleInput ? scaleInput.value : "");
    });

    // ---- The tempo: five choices; a songbook tempo that is not one of them (a beat, "Keherwa") is kept as it is ----
    function showTempo(value) {
      const v = String(value || "").trim().toLowerCase();
      const known = TEMPOS.includes(v);
      tempoGroup?.querySelectorAll('input[type="radio"]').forEach((radio) => {
        radio.checked = known && radio.value === v;
      });
      if (tempoNote) {
        tempoNote.hidden = known || !v || v === "not specified";
        tempoNote.textContent = known ? "" : t("js.mark.tempoFromSongbook", { tempo: value });
      }
    }
    tempoGroup?.addEventListener("change", (e) => {
      if (e.target && e.target.name === "tempo_choice" && speedInput) {
        speedInput.value = e.target.value;
        if (tempoNote) tempoNote.hidden = true;
      }
    });

    // ---- Scale suggestions: yours last time, and the most common for your voice ----
    const fetchScaleSuggestions = () => {
      const title = titleInput ? titleInput.value.trim() : "";
      const singer = singerInput ? singerInput.value.trim() : "";
      const gender = genderSelect ? genderSelect.value.trim() : "";
      const prevBadge = document.getElementById("singerPrevScaleBadge");
      const prevVal = document.getElementById("singerPrevScaleVal");
      const genderBadge = document.getElementById("genderCommonScaleBadge");
      const genderLabel = document.getElementById("genderCommonScaleLabel");
      const genderVal = document.getElementById("genderCommonScaleVal");
      const hideAll = () => {
        if (prevBadge) prevBadge.hidden = true;
        if (genderBadge) genderBadge.hidden = true;
      };
      if (!title) return hideAll();
      const params = new URLSearchParams({ title, singer_name: singer, gender });
      fetch("/api/scale-suggestions?" + params.toString())
        .then((res) => res.json())
        .then((data) => {
          if (data && data.singerPreviousScale && prevBadge && prevVal) {
            prevVal.textContent = data.singerPreviousScale;
            prevBadge.hidden = false;
          } else if (prevBadge) prevBadge.hidden = true;
          if (data && data.mostCommonGenderScale && genderBadge && genderLabel && genderVal) {
            const voice = String(data.mostCommonGenderScale.gender || "").toLowerCase();
            genderLabel.textContent = t(voice === "male" ? "js.mark.mostMale" : voice === "female" ? "js.mark.mostFemale" : "js.mark.mostOther");
            genderVal.textContent = data.mostCommonGenderScale.scale;
            genderBadge.hidden = false;
          } else if (genderBadge) genderBadge.hidden = true;
        })
        .catch(hideAll);
    };

    // ---- The singer's name (coordinators type it; a singer signed in has theirs) ----
    const hideSingerSuggestions = () => {
      singerSuggestions?.classList.remove("show");
      singerInput?.setAttribute("aria-expanded", "false");
    };

    const applySingerGender = (name) => {
      const singer = singersByName.get((name || "").trim().toLocaleLowerCase());
      if (singer?.gender && genderSelect) {
        const changed = genderSelect.value !== singer.gender;
        genderSelect.value = singer.gender;
        genderSelect.disabled = true;
        if (lockedGenderInput) lockedGenderInput.value = singer.gender;
        if (changed) genderSelect.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (genderSelect && !singerInput?.hasAttribute("readonly")) {
        genderSelect.disabled = false;
        if (lockedGenderInput) lockedGenderInput.value = "";
      }
    };

    // A list that opens below its field is scrolled into view at once: the pane keeps the dock's height free at its
    // end (scroll-padding), so the first options never open under the dock. Not smooth: a tap must not land on a
    // list that is still moving.
    const revealList = (list, wasShown) => {
      if (!wasShown && list.classList.contains("show") && typeof list.scrollIntoView === "function") {
        list.scrollIntoView({ block: "nearest" });
      }
    };

    const renderSingerSuggestions = () => {
      if (!singerInput || !singerSuggestions || singerInput.readOnly) return;
      const singerListShown = singerSuggestions.classList.contains("show");
      const search = singerInput.value.trim().toLocaleLowerCase();
      const matches = singerNames.filter((name) => name.toLocaleLowerCase().includes(search)).slice(0, 12);
      singerSuggestions.textContent = "";
      activeSingerIndex = -1;
      matches.forEach((name, index) => {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "bhajan-suggestion sd-mark__option";
        option.setAttribute("role", "option");
        option.id = `singer-suggestion-${index}`;
        option.dataset.testid = "singer-suggestion";
        option.textContent = name;
        option.addEventListener("mousedown", (event) => {
          event.preventDefault();
          singerInput.value = name;
          applySingerGender(name);
          hideSingerSuggestions();
          fetchScaleSuggestions();
        });
        singerSuggestions.appendChild(option);
      });
      singerSuggestions.classList.toggle("show", matches.length > 0);
      singerInput.setAttribute("aria-expanded", String(matches.length > 0));
      revealList(singerSuggestions, singerListShown);
    };

    if (singerList) {
      fetch("/api/singers")
        .then((res) => res.json())
        .then((data) => {
          if (!Array.isArray(data)) return;
          singerNames = data.map((s) => s.name);
          singersByName = new Map(data.map((s) => [s.name.toLocaleLowerCase(), s]));
          singerList.textContent = "";
          data.forEach((singer) => {
            const option = document.createElement("option");
            option.value = singer.name;
            singerList.appendChild(option);
          });
          if (singerInput?.value) applySingerGender(singerInput.value);
        })
        .catch(() => {});
    }

    singerInput?.addEventListener("input", () => {
      applySingerGender(singerInput.value);
      renderSingerSuggestions();
      fetchScaleSuggestions();
    });
    singerInput?.addEventListener("blur", () => setTimeout(hideSingerSuggestions, 150));
    singerInput?.addEventListener("keydown", (event) => {
      const options = Array.from(singerSuggestions?.querySelectorAll(".bhajan-suggestion") || []);
      if (!options.length) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        activeSingerIndex = event.key === "ArrowDown" ? (activeSingerIndex + 1) % options.length : (activeSingerIndex - 1 + options.length) % options.length;
        options.forEach((opt, idx) => opt.classList.toggle("active", idx === activeSingerIndex));
        singerInput.setAttribute("aria-activedescendant", options[activeSingerIndex].id);
      } else if (event.key === "Enter" && activeSingerIndex >= 0) {
        event.preventDefault();
        options[activeSingerIndex].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      } else if (event.key === "Escape") {
        hideSingerSuggestions();
      }
    });

    // A singer signed in: their name and voice. A coordinator's last name typed on this device comes back.
    if (singerInput) {
      const verifiedName = (singerInput.getAttribute("data-verified-singer") || "").trim();
      const verifiedGender = singerInput.getAttribute("data-verified-gender") || "";
      if (verifiedName) {
        singerInput.value = verifiedName;
        try {
          localStorage.setItem("bj_singer_name", verifiedName);
          if (verifiedGender) localStorage.setItem("bj_gender", verifiedGender);
        } catch (_) {}
        if (verifiedGender && genderSelect) genderSelect.value = verifiedGender;
      } else if (!isAdmin) {
        try {
          const savedName = localStorage.getItem("bj_singer_name");
          const savedGender = localStorage.getItem("bj_gender");
          if (savedName && !singerInput.value) singerInput.value = savedName;
          if (savedGender && genderSelect && !genderSelect.value) genderSelect.value = savedGender;
        } catch (_) {}
      }
    }

    // ---- The bhajan: the chosen deity's bhajans as a list under the search, yours first ----
    const normalizeForSearch = (str) =>
      (str || "")
        .toLowerCase()
        .replace(/[''`".,;:!?()[\]{}/\\-]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    const hideBhajanSuggestions = () => {
      titleInput?.setAttribute("aria-expanded", "false");
    };

    // The list's order: the singer's own bhajans, then (with nothing typed) the ones not sung here for a while, the
    // longest-rested first (release plan S7b: the server marks them `rested`, the last day sung), then the rest.
    const rank = (bhajan, search) => (yours.has(Number(bhajan.id)) ? 0 : !search && bhajan.rested ? 1 : 2);
    const lastSung = (day) => t("js.mark.lastSung", { date: window.BPI18n ? window.BPI18n.date(String(day), "full") : String(day) });

    const renderBhajanSuggestions = () => {
      if (!suggestions || !titleInput || !selectedDeity) return;
      const search = normalizeForSearch(titleInput.value.trim());
      const tokens = search.split(" ").filter(Boolean);
      const chosenId = Number(masterIdInput?.value) || 0;
      const matches = currentMasterBhajans
        .filter((bhajan) => {
          if (!search) return true;
          const normTitle = normalizeForSearch(bhajan.title);
          const normRaag = normalizeForSearch(bhajan.raga);
          return normTitle.includes(search) || normRaag.includes(search) || (tokens.length > 1 && tokens.every((tok) => normTitle.includes(tok)));
        })
        .sort((a, b) => rank(a, search) - rank(b, search) || (rank(a, search) === 1 ? String(a.rested).localeCompare(String(b.rested)) : 0))
        .slice(0, LIST_SHOWN);
      suggestions.textContent = "";
      activeSuggestionIndex = -1;
      let lastGroup = null;
      matches.forEach((bhajan, index) => {
        const place = rank(bhajan, search);
        const group = place === 0 ? t("js.mark.yours") : place === 1 ? t("js.mark.rested") : t("js.mark.allOf", { deity: deityName(selectedDeity) });
        if (group !== lastGroup) {
          const head = document.createElement("p");
          head.className = "sd-mark__options-head";
          head.textContent = group;
          suggestions.appendChild(head);
          lastGroup = group;
        }
        const option = document.createElement("button");
        option.type = "button";
        option.className = "bhajan-suggestion sd-mark__option";
        if (Number(bhajan.id) === chosenId) option.classList.add("is-chosen");
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", Number(bhajan.id) === chosenId ? "true" : "false");
        option.id = `bhajan-suggestion-${index}`;
        option.dataset.testid = "bhajan-suggestion";
        const title = document.createElement("span");
        title.className = "sd-mark__option-title";
        title.textContent = bhajan.title;
        option.appendChild(title);
        const shruti = String(bhajan.shruti || "").trim();
        const own = yours.get(Number(bhajan.id));
        const metaText = [
          bhajan.raga && bhajan.raga !== "#N/A" ? t("common.raagOf", { raag: term("raag", bhajan.raga) }) : "",
          bhajan.tempo ? term("speed", bhajan.tempo) : "",
          own ? t("js.mark.yourPitch", { scale: own }) : shruti && shruti !== "#N/A" ? shruti : "",
          bhajan.rested ? lastSung(bhajan.rested) : ""
        ]
          .filter(Boolean)
          .join(" · ");
        if (metaText) {
          const meta = document.createElement("span");
          meta.className = "sd-mark__option-meta";
          meta.textContent = metaText;
          option.appendChild(meta);
        }
        if (inLineup.has(plainTitle(bhajan.title))) {
          const note = document.createElement("span");
          note.className = "sd-mark__option-note";
          note.textContent = t("js.mark.inLineup");
          option.appendChild(note);
        }
        option.addEventListener("mousedown", (event) => {
          event.preventDefault();
          titleInput.value = bhajan.title;
          if (masterIdInput) masterIdInput.value = bhajan.id;
          titleInput.dispatchEvent(new Event("input", { bubbles: true }));
          renderBhajanSuggestions();
        });
        suggestions.appendChild(option);
      });
      if (!matches.length) {
        const none = document.createElement("p");
        none.className = "sd-mark__options-head";
        none.textContent = currentMasterBhajans.length ? t("js.mark.noMatch") : t("js.mark.loading");
        suggestions.appendChild(none);
      }
      suggestions.classList.add("show");
      titleInput.setAttribute("aria-expanded", "true");
    };

    // Female singers: the songbook's female scale, or five steps below the male one.
    const femaleFallbackShruti = (maleShruti) => {
      const match = String(maleShruti || "").trim().match(/^(1|1\.5|2|2\.5|3|4|4\.5|5|5\.5|6|6\.5|7)\s*([pPmM])$/);
      if (!match) return "";
      let pitch = SCALES.indexOf(match[1]);
      if (match[2].toUpperCase() === "M") pitch = (pitch + 5) % 12;
      return `${SCALES[(pitch - 5 + 12) % 12]}P`;
    };

    const scaleForGender = (bhajan, gender) => {
      const femaleShruti = String(bhajan.shruti_female || "").trim();
      const rawMaleShruti = String(bhajan.shruti || "").trim();
      const maleShruti = rawMaleShruti === "#N/A" ? "" : rawMaleShruti;
      if (gender === "Female") {
        if (femaleShruti && femaleShruti !== "#N/A") return { scale: femaleShruti, usedFallback: false };
        return { scale: femaleFallbackShruti(maleShruti) || maleShruti, usedFallback: true };
      }
      return { scale: maleShruti, usedFallback: false };
    };

    function handleDeityCardSelect(card) {
      if (!card || card.dataset.state !== "available") return;
      const changed = selectedCard !== card;
      page.querySelectorAll(".sd-mark__deity").forEach((c) => {
        c.classList.remove("is-selected");
        if (c.dataset.state === "available") c.setAttribute("aria-pressed", "false");
      });
      card.classList.add("is-selected");
      card.setAttribute("aria-pressed", "true");
      selectedCard = card;
      selectedDeity = card.dataset.deity;
      const name = card.querySelector(".sd-mark__deity-name")?.textContent || selectedDeity;

      const selInput = document.getElementById("selectedDeity");
      if (selInput) selInput.value = selectedDeity;
      const disp = document.getElementById("deityDisplay");
      if (disp) disp.textContent = name;
      const stepTitle = role("step2-title");
      if (stepTitle) stepTitle.textContent = t("js.mark.step2", { deity: name });
      const nextName = role("next-deity");
      if (nextName) nextName.textContent = t("js.mark.nextDeity", { deity: name });
      const tile = role("step-tile");
      const emblem = card.querySelector(".sd-tile-icon");
      if (tile && emblem) {
        tile.textContent = "";
        tile.appendChild(emblem.cloneNode(true));
      }
      if (!changed && currentMasterBhajans.length) return;

      if (titleInput) {
        titleInput.value = "";
        titleInput.placeholder = t("js.mark.loadingOf", { deity: name });
      }
      if (masterIdInput) masterIdInput.value = "";
      const badge = document.getElementById("masterDataBadge");
      if (badge) badge.hidden = true;
      const warning = document.getElementById("cooldownWarning");
      if (warning) warning.hidden = true;
      currentMasterBhajans = [];

      const prefScale = document.getElementById("singerPreferredScale");
      if (prefScale && prefScale.value && scaleInput && !scaleInput.value) {
        scaleInput.value = prefScale.value;
        scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
      }

      fetch(`/api/master-bhajans/${encodeURIComponent(selectedDeity)}`)
        .then((response) => response.json())
        .then((data) => {
          currentMasterBhajans = Array.isArray(data) ? data : [];
          if (titleInput) {
            titleInput.placeholder = t("js.mark.searchOf", { count: currentMasterBhajans.length, deity: name });
            if (titleInput.value) titleInput.dispatchEvent(new Event("input", { bubbles: true }));
          }
          if (step === 2 || (titleInput && titleInput.value)) renderBhajanSuggestions();
        })
        .catch(() => {
          if (titleInput) titleInput.placeholder = t("js.mark.typeName");
        });
    }

    // The tiles: an open place is chosen; a full one shows who sings it.
    page.querySelector(".sd-mark__deity-grid")?.addEventListener("click", (e) => {
      const tile = e.target.closest(".sd-mark__deity");
      if (!tile || tile.disabled) return;
      if (tile.dataset.state === "taken") {
        showDetails(tile.dataset.deity, tile.dataset.by, tile.dataset.bhajan, tile.dataset.scale, tile.dataset.speed, tile);
        return;
      }
      handleDeityCardSelect(tile);
      page.querySelector('[data-mark-next="2"]')?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });

    // ---- One tap from your songbook: its deity's place (if open), its bhajan, your pitch; then the check ----
    const openCardFor = (deityText) => {
      const deities = String(deityText || "").split(/[,;&/]+/).map((s) => s.trim()).filter(Boolean);
      const open = Array.from(page.querySelectorAll('.sd-mark__deity[data-state="available"]'));
      for (const d of deities) {
        const card = open.find((t) => sameDeity(t.dataset.deity, d));
        if (card) return card;
      }
      return null;
    };

    page.querySelectorAll('[data-action="mark-pick"]').forEach((pick) => {
      if (openCardFor(pick.dataset.deity)) return;
      // Its deity has no open place this week: it stays, quiet, and says why.
      pick.classList.add("is-full");
      const meta = pick.querySelector('[data-role="pick-meta"]');
      const first = String(pick.dataset.deity || "").split(/[,;&/]/)[0].trim();
      if (meta) meta.textContent = t("js.mark.fullWeek", { deity: deityName(first) });
    });

    page.addEventListener("click", (e) => {
      const pick = e.target.closest('[data-action="mark-pick"]');
      if (!pick || !page.contains(pick)) return;
      const card = openCardFor(pick.dataset.deity);
      if (!card) {
        toast(pick.querySelector('[data-role="pick-meta"]')?.textContent || t("js.mark.deityFullWeek"));
        return;
      }
      handleDeityCardSelect(card);
      if (titleInput) titleInput.value = pick.dataset.title || "";
      if (masterIdInput) masterIdInput.value = pick.dataset.masterId || "";
      pinnedScale = pick.dataset.scale || "";
      if (scaleInput && pinnedScale) {
        scaleInput.value = pinnedScale;
        scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      jumpToCheck = true;
      titleInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Whether someone has this bhajan: for this session first (the plan's "nobody else has marked it"), then lately.
    function showCooldown(data, title) {
      const box = document.getElementById("cooldownWarning");
      if (!box) return;
      box.classList.remove("is-warn", "is-ok", "is-info");
      if (!title) {
        box.hidden = true;
        return;
      }
      // A session day ("2026-12-10") as the page's language writes it: "Thu 10 Dec".
      const when = (d) => {
        try {
          return window.BPI18n ? window.BPI18n.date(String(d), "weekdayShortDayMonth") : d;
        } catch (_) {
          return d;
        }
      };
      let text;
      if (data && data.sameSession) {
        box.classList.add("is-warn");
        text = t("js.mark.cooldown.same", { name: data.singer_name });
      } else if (data && data.upcoming) {
        box.classList.add("is-info");
        text = t("js.mark.cooldown.upcoming", { name: data.singer_name, date: when(data.session_date) });
      } else if (data) {
        box.classList.add("is-info");
        text = t("js.mark.cooldown.lately", { name: data.singer_name, date: when(data.session_date) });
      } else {
        box.classList.add("is-ok");
        text = t("js.mark.cooldown.none");
      }
      box.textContent = text;
      box.hidden = false;
    }

    function applyMasterBhajan(matchedBhajan) {
      const cleanValue = (val) => (val && val !== "#N/A" && String(val).trim() !== "" ? val : "Not specified");
      const badge = document.getElementById("masterDataBadge");
      const sheetLinkSpan = document.getElementById("badgeSheetLink");
      const lyricsLinkSpan = document.getElementById("badgeLyricsLink");
      const ragaEl = document.getElementById("ragaInput");
      const levelEl = document.getElementById("hiddenLevel");
      const langEl = document.getElementById("hiddenLanguage");
      if (!matchedBhajan) {
        if (badge) badge.hidden = true;
        if (sheetLinkSpan) sheetLinkSpan.hidden = true;
        if (lyricsLinkSpan) lyricsLinkSpan.hidden = true;
        if (speedInput) speedInput.value = "Not specified";
        showTempo("");
        if (ragaEl) ragaEl.value = "Not specified";
        if (levelEl) levelEl.value = "";
        if (langEl) langEl.value = "";
        return;
      }
      const gender = genderSelect ? genderSelect.value : "";
      const scaleSelection = scaleForGender(matchedBhajan, gender);
      if (scaleInput) {
        scaleInput.value = pinnedScale || scaleSelection.scale;
        scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (speedInput) speedInput.value = cleanValue(matchedBhajan.tempo);
      showTempo(matchedBhajan.tempo);
      if (ragaEl) ragaEl.value = cleanValue(matchedBhajan.raga);
      if (levelEl) levelEl.value = matchedBhajan.level || "";
      if (langEl) langEl.value = matchedBhajan.language || "";

      const parts = [];
      const raag = cleanValue(matchedBhajan.raga);
      if (raag !== "Not specified") parts.push(t("js.mark.badgeRaag", { raag: term("raag", raag) }));
      if (scaleSelection.usedFallback && !pinnedScale) parts.push(t("js.mark.femaleBelow", { scale: matchedBhajan.shruti }));
      const details = document.getElementById("badgeDetails");
      if (details) details.textContent = parts.length ? `· ${parts.join(" · ")}` : "";

      const sheetAnchor = document.getElementById("sheetMusicLink");
      if (sheetLinkSpan && sheetAnchor) {
        if (matchedBhajan.sheet_filename) {
          sheetAnchor.href = `/sheets/${encodeURIComponent(matchedBhajan.sheet_filename)}`;
          sheetLinkSpan.hidden = false;
        } else sheetLinkSpan.hidden = true;
      }
      const lyricsAnchor = document.getElementById("lyricsPageLink");
      if (lyricsLinkSpan && lyricsAnchor && matchedBhajan.id) {
        lyricsAnchor.href = `/bhajan/${matchedBhajan.id}`;
        lyricsLinkSpan.hidden = false;
      } else if (lyricsLinkSpan) lyricsLinkSpan.hidden = true;
      if (badge) badge.hidden = false;
      if (jumpToCheck) {
        jumpToCheck = false;
        // A one-tap pick someone already has this session stays on step 2 with the reason.
        if (alreadyInLineup()) {
          goTo(2);
          toast(t("js.mark.alreadyInLineup"));
        } else goTo(4);
      }
    }

    if (titleInput) {
      titleInput.addEventListener("input", function (e) {
        if (e.isTrusted) {
          if (masterIdInput) masterIdInput.value = "";
          pinnedScale = "";
          jumpToCheck = false;
        }
        const entered = e.target.value.trim().toLocaleLowerCase();
        const exactMatch = currentMasterBhajans.find((bhajan) => bhajan.title.trim().toLocaleLowerCase() === entered);
        if (exactMatch && masterIdInput && !masterIdInput.value) masterIdInput.value = exactMatch.id;
        if (step === 2) renderBhajanSuggestions();

        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => {
          const selectedTitle = e.target.value;
          const matchedBhajan = currentMasterBhajans.find((b) => b.title === selectedTitle);
          if (selectedTitle.trim().length > 0) {
            const params = new URLSearchParams({ title: selectedTitle });
            if (sessionDate()) params.set("session_date", sessionDate());
            fetch("/api/check-cooldown?" + params.toString())
              .then((res) => res.json())
              .then((data) => {
                if (titleInput.value !== selectedTitle) return;
                // A failed check says nothing (not "nobody else has it").
                showCooldown(data, data && data.error ? "" : matchedBhajan ? selectedTitle : "");
              })
              .catch(() => showCooldown(null, ""));
          } else {
            showCooldown(null, "");
          }
          fetchScaleSuggestions();
          applyMasterBhajan(matchedBhajan);
        }, 220);
      });

      titleInput.addEventListener("blur", () => setTimeout(hideBhajanSuggestions, 150));
      titleInput.addEventListener("keydown", (event) => {
        const options = Array.from(suggestions?.querySelectorAll(".bhajan-suggestion") || []);
        if (!options.length) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          activeSuggestionIndex = event.key === "ArrowDown" ? (activeSuggestionIndex + 1) % options.length : (activeSuggestionIndex - 1 + options.length) % options.length;
          options.forEach((opt, idx) => opt.classList.toggle("active", idx === activeSuggestionIndex));
          titleInput.setAttribute("aria-activedescendant", options[activeSuggestionIndex].id);
          options[activeSuggestionIndex].scrollIntoView({ block: "nearest" });
        } else if (event.key === "Enter") {
          event.preventDefault();
          (options[activeSuggestionIndex] || options[0]).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        }
      });
    }

    genderSelect?.addEventListener("change", function (e) {
      const selectedTitle = titleInput ? titleInput.value : "";
      if (selectedTitle && currentMasterBhajans.length > 0 && !pinnedScale) {
        const matchedBhajan = currentMasterBhajans.find((b) => b.title === selectedTitle);
        if (matchedBhajan && scaleInput) {
          scaleInput.value = scaleForGender(matchedBhajan, e.target.value).scale;
          scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      fetchScaleSuggestions();
    });

    // ---- The check: your bhajan as the Live Plan will show it ----
    function fillCheck() {
      const set = (id, text) => {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
      };
      const singer = singerInput?.value || "";
      const partner = document.getElementById("partnerName")?.value || "";
      const deityText = document.getElementById("deityDisplay")?.textContent || deityName(selectedDeity || "");
      const scale = scaleInput?.value || "";
      const speed = speedInput?.value || "";
      const speedText = speed && speed !== "Not specified" ? speedName(speed) : "";
      set("modSinger", partner ? t("common.withPartner", { name: singer, partner }) : singer);
      set("modDeity", deityText);
      set("modTitle", titleInput?.value || "");
      set("modScale", scale ? `${scale}${noteOf(scale) ? " · " + noteOf(scale) : ""}` : t("common.notGiven"));
      set("modSpeed", speedText || t("common.notGiven"));
      const put = (name, text) => {
        const el = role(name);
        if (el) el.textContent = text;
      };
      put("pv-title", titleInput?.value || "");
      put("pv-who", singer + (partner ? ` & ${partner}` : ""));
      put("pv-deity", deityText);
      const raga = document.getElementById("ragaInput")?.value || "";
      put("pv-raag", raga && raga !== "Not specified" ? t("common.raagOf", { raag: term("raag", raga) }) : "");
      put("pv-key", noteOf(scale) || scale || "–");
      const tempoChip = role("pv-tempo");
      if (tempoChip) {
        tempoChip.textContent = speedText;
        tempoChip.hidden = !speedText;
      }
      const dot = role("pv-dot");
      if (dot) dot.className = `sd-chip__dot sd-dot-${selectedCard?.dataset.tone || "other"}`;
    }
    document.getElementById("partnerName")?.addEventListener("input", () => {
      if (step === 4) fillCheck();
    });

    // "Mark this bhajan" from the Songbook or a bhajan page: its deity's place, its title, scale and tempo.
    try {
      const params = new URLSearchParams(pageQuery(url));
      const prefillTitle = params.get("prefill_title");
      const prefillDeity = params.get("prefill_deity");
      const prefillScale = params.get("prefill_scale");
      const prefillSpeed = params.get("prefill_speed");
      const masterId = params.get("master_id");
      if (prefillDeity) {
        const card = openCardFor(prefillDeity);
        if (card) {
          handleDeityCardSelect(card);
          if (prefillTitle && titleInput) {
            titleInput.value = prefillTitle;
            if (masterIdInput && masterId) masterIdInput.value = masterId;
            if (prefillScale) pinnedScale = prefillScale;
            if (prefillScale && scaleInput) {
              scaleInput.value = prefillScale;
              scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
            }
            if (prefillSpeed && speedInput) speedInput.value = prefillSpeed;
            titleInput.dispatchEvent(new Event("input"));
            goTo(2, { quiet: true });
          }
        }
      }
    } catch (_) {}

    // ---- Mark it ----
    const confirmBtn = document.getElementById("confirmBtn");
    const closeSelectBhajanBtn = document.getElementById("closeSelectBhajanModalBtn");
    closeSelectBhajanBtn?.addEventListener("click", window.closeSelectBhajanModal);

    let confirmedReadyToSubmit = false;

    const ensureCsrf = () => {
      const token = typeof window.getGlobalCsrfToken === "function" ? window.getGlobalCsrfToken() : "";
      let csrfInput = form.querySelector('input[name="_csrf"]');
      if (!csrfInput && token) {
        csrfInput = document.createElement("input");
        csrfInput.type = "hidden";
        csrfInput.name = "_csrf";
        form.appendChild(csrfInput);
      }
      if (csrfInput && !csrfInput.value && token) csrfInput.value = token;
    };

    function markIt() {
      for (let n = 1; n <= 2; n++) {
        if (!ready(n, true)) {
          goTo(n);
          ready(n);
          return;
        }
      }
      if (!form.checkValidity()) {
        goTo(1);
        // A field the browser cannot show cannot say what it needs (release plan S2.1): show its block first.
        const invalid = form.querySelector("input:invalid, select:invalid, textarea:invalid");
        const hiddenBlock = invalid && invalid.closest("[hidden]");
        if (hiddenBlock && form.contains(hiddenBlock)) hiddenBlock.hidden = false;
        form.reportValidity();
        return;
      }
      if (!isAdmin) {
        try {
          const name = singerInput?.value || "";
          const gender = genderSelect?.value || "";
          if (name) localStorage.setItem("bj_singer_name", name);
          if (gender) localStorage.setItem("bj_gender", gender);
        } catch (_) {}
      }
      // Marking needs the server (the session's rules, what the others marked; release plan S5): offline, it says so
      // and nothing is sent.
      if (navigator.onLine === false) {
        if (window.BPUI && typeof window.BPUI.toast === "function") window.BPUI.toast(t("js.mark.offline"), { timeout: 6000 });
        return;
      }
      ensureCsrf();
      confirmedReadyToSubmit = true;
      setBusy(true);
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.submit();
    }

    // "Marking…" while the form is on its way (release plan S2.12); a second tap does nothing. The page
    // that answers replaces this one; coming back to it (back button, cached page) makes the button usable again.
    const confirmLabel = confirmBtn ? confirmBtn.innerHTML : "";
    function setBusy(busy) {
      if (!confirmBtn) return;
      confirmBtn.disabled = busy;
      confirmBtn.setAttribute("aria-busy", busy ? "true" : "false");
      if (busy) confirmBtn.textContent = t("js.mark.marking");
      else confirmBtn.innerHTML = confirmLabel;
    }
    window.addEventListener("pageshow", () => setBusy(false));
    confirmBtn?.addEventListener("click", markIt);

    // Enter in a field goes to the next step; only Mark it sends the form.
    form.addEventListener("submit", function (e) {
      if (!confirmedReadyToSubmit) {
        e.preventDefault();
        if (step < 4) page.querySelector(`[data-mark-step="${step}"] [data-mark-next]`)?.click();
        else markIt();
        return;
      }
      if (!masterIdInput || !masterIdInput.value) {
        e.preventDefault();
        confirmedReadyToSubmit = false;
        setBusy(false);
        goTo(2);
        window.openSelectBhajanModal();
        return;
      }
      confirmedReadyToSubmit = false;
      ensureCsrf();
    });

    renderDial();
    if (step === 1 && selectedDeity) {
      const card = Array.from(page.querySelectorAll('.sd-mark__deity[data-state="available"]')).find((c) => c.dataset.deity === selectedDeity);
      if (card) handleDeityCardSelect(card);
    }
  }

  window.BPMark = { init, parseScale };
})();
