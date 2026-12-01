/* Mark a bhajan (redesign R2.3): the behaviour of the Mark page (views/submit-form.ejs), moved out of script.js.
   1. Choose the deity's place (a button; a full one shows who sings it), then the bhajan: suggestions from the songbook
      as you type (or your own songbook), with its raag, lyrics and sheet, and whether someone else has it.
   2. The scale on the pitch dial (or typed), with Sa on the tanpura; the tempo (preset from the songbook).
   3. Who you sing with; then a review sheet and Mark. The router posts the form (in the Mark tab); the server keeps
      every rule.
   window.BPMark.init(root, url) runs when the page is set up: script.js's initPageEnhancements, on the first load
   and each time the app shell mounts the page. The helpers that open the page's sheets stay global (as they were). */
(function () {
  "use strict";

  if (window.BPMark) return;

  const SCALES = ["1", "1.5", "2", "2.5", "3", "4", "4.5", "5", "5.5", "6", "6.5", "7"];
  const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const TEMPOS = ["slow", "medium slow", "medium", "medium fast", "fast"];
  const DIAL_STOPS = 5;

  const escapeText = (str) =>
    typeof window.escapeHTML === "function"
      ? window.escapeHTML(str)
      : String(str == null ? "" : str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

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
    set("modalDeityName", `${deity || "This place"} is full`);
    set("modalSinger", singer || "---");
    set("modalBhajan", bhajan || "---");
    set("modalScale", scale || "Not given");
    set("modalSpeed", speed ? speed.charAt(0).toUpperCase() + speed.slice(1) : "Not given");
    openSheet("detailsModal", opener);
  }

  window.showDetails = showDetails;
  window.closeModal = (id) => closeSheet(id || "detailsModal");
  window.openConfirmModal = () => openSheet("confirmSubmitModal");
  window.closeConfirmModal = () => closeSheet("confirmSubmitModal");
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

  // A deity name as the tiles have it (the songbook says "Devi" for "Mata", "Anjaneya" for "Hanuman").
  const sameDeity = (a, b) => {
    const x = String(a || "").trim().toLowerCase();
    const y = String(b || "").trim().toLowerCase();
    const alias = { mata: "devi", devi: "mata", hanuman: "anjaneya", anjaneya: "hanuman" };
    return x === y || alias[x] === y;
  };

  // ---------------------------------------------------------------- your own songbook
  function initSongbookPicker(scope) {
    const openBtn = scope.querySelector("#openSongbookPickerBtn");
    const list = document.getElementById("songbookPickerList");
    const closeBtn = document.getElementById("closeSongbookPickerBtn");
    if (!openBtn || !list || openBtn.dataset.sbBound === "1") return;
    openBtn.dataset.sbBound = "1";

    closeBtn?.addEventListener("click", () => closeSheet("songbookPickerModal"));

    const note = (iconName, title, text, extra) =>
      `<div class="sd-empty"><span class="sd-empty__icon">${spriteIcon(iconName, 24)}</span>` +
      `<p class="sd-subheading">${escapeText(title)}</p><p class="sd-meta">${escapeText(text)}</p>${extra || ""}</div>`;

    openBtn.addEventListener("click", async () => {
      openSheet("songbookPickerModal", openBtn);
      list.innerHTML = '<div class="sd-mark__picker-wait"><div class="sd-skeleton sd-placeholder__row"></div><div class="sd-skeleton sd-placeholder__row"></div></div>';
      try {
        const res = await fetch("/api/singer/songbook");
        if (!res.ok) throw new Error("Sign in with your PIN to see your songbook.");
        const data = await res.json();
        const bookmarks = (data.bookmarks || []).filter((item) => item.masterBhajan);
        if (bookmarks.length === 0) {
          list.innerHTML = note(
            "book",
            "Your songbook is empty",
            "In the Songbook, save the bhajans you have prepared: they show here with your scale.",
            '<a class="sd-btn sd-btn--sm" href="/master-bank" data-role="picker-browse">Open the Songbook</a>'
          );
          list.querySelector('[data-role="picker-browse"]')?.addEventListener("click", () => closeSheet("songbookPickerModal"));
          return;
        }
        const ul = document.createElement("ul");
        ul.className = "sd-list";
        ul.setAttribute("role", "list");
        bookmarks.forEach((item) => {
          const b = item.masterBhajan;
          const scale = item.custom_scale || b.shruti || "";
          const li = document.createElement("li");
          li.className = "sd-row";
          const main = document.createElement("div");
          main.className = "sd-row__main";
          const pick = document.createElement("button");
          pick.type = "button";
          pick.className = "sd-row__body sd-row__link sd-mark__pick";
          const title = document.createElement("span");
          title.className = "sd-row__title";
          title.textContent = b.title;
          const meta = document.createElement("span");
          meta.className = "sd-row__meta";
          meta.textContent = [b.deity, scale ? `scale ${scale}` : "", item.notes || ""].filter(Boolean).join(" · ");
          pick.append(title, meta);
          main.appendChild(pick);
          if (scale) {
            const key = document.createElement("span");
            key.className = "sd-key sd-key--soft";
            key.textContent = scale;
            main.appendChild(key);
          }
          li.appendChild(main);
          ul.appendChild(li);
          pick.addEventListener("click", () => chooseFromSongbook(b, scale));
        });
        list.textContent = "";
        list.appendChild(ul);
      } catch (err) {
        list.innerHTML = note("alert", "Your songbook did not load", err.message || "Check the connection and try again.");
      }
    });
  }

  // A bhajan from your songbook: its deity's place (if open), then its title and your scale.
  function chooseFromSongbook(bhajan, scale) {
    const deities = String(bhajan.deity || "").split(/[,;&/]+/).map((s) => s.trim()).filter(Boolean);
    const open = Array.from(document.querySelectorAll('.sd-mark__deity[data-state="available"]'));
    let tile = null;
    for (const d of deities) {
      tile = open.find((t) => sameDeity(t.dataset.deity, d));
      if (tile) break;
    }
    closeSheet("songbookPickerModal");
    if (!tile) {
      if (window.BPUI) window.BPUI.toast(`The ${deities[0] || "deity's"} places are full for this session.`);
      return;
    }
    tile.click();
    setTimeout(() => {
      const titleInput = document.getElementById("bhajanTitleInput");
      const masterIdInput = document.getElementById("selectedMasterBhajanId");
      const scaleInput = document.getElementById("scaleInput");
      if (titleInput) titleInput.value = bhajan.title;
      if (masterIdInput) masterIdInput.value = bhajan.id;
      if (scaleInput && scale) scaleInput.value = scale;
      if (titleInput) titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    }, 260);
  }

  // The icon sprite, as the views draw icons (services/icons.js).
  function spriteIcon(name, size) {
    const use = document.querySelector('use[href*="icons.svg"]');
    const sprite = use ? use.getAttribute("href").split("#")[0] : "/images/icons.svg?v=3";
    return (
      `<svg class="sd-icon" width="${size}" height="${size}" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" ` +
      `stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><use href="${sprite}#${name}"></use></svg>`
    );
  }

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
    const sessionDate = form.querySelector('[name="session_date"]')?.value || "";

    const singerList = document.getElementById("singerList");
    const singerInput = document.getElementById("singerName");
    const singerSuggestions = document.getElementById("singerSuggestions");
    const genderSelect = document.getElementById("gender");
    const lockedGenderInput = document.getElementById("lockedGender");
    const titleInput = document.getElementById("bhajanTitleInput");
    const suggestions = document.getElementById("bhajanSuggestions");
    const scaleInput = document.getElementById("scaleInput");
    const speedInput = document.getElementById("speedInput");
    const dial = page.querySelector('[data-role="scale-dial"]');
    const tempoGroup = page.querySelector('[data-role="tempo"]');
    const tempoNote = page.querySelector('[data-role="tempo-note"]');
    const steps = page.querySelectorAll('[data-role="step-scale"], [data-role="step-partner"]');

    // The progress bar's width comes from the page (no inline style in the markup).
    page.querySelectorAll("[data-fill]").forEach((bar) => {
      bar.style.width = `${Math.max(0, Math.min(100, Number(bar.getAttribute("data-fill")) || 0))}%`;
    });

    let singerNames = [];
    let singersByName = new Map();
    let activeSingerIndex = -1;
    let selectedDeity = document.getElementById("selectedDeity")?.value || null;
    let currentMasterBhajans = [];
    let activeSuggestionIndex = -1;
    let searchTimeout = null;

    // ---- The pitch dial: five scales around the one chosen; the typed box is the one the form sends ----
    let dialStart = 5;
    let dialSuffix = "P";
    let fromDial = false;

    function renderDial() {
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
        stop.dataset.text = `Scale ${SCALES[i]}${dialSuffix}, ${NOTES[i]}`;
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
        tempoNote.textContent = known ? "" : `From the songbook: ${value}`;
      }
    }
    tempoGroup?.addEventListener("change", (e) => {
      if (e.target && e.target.name === "tempo_choice" && speedInput) {
        speedInput.value = e.target.value;
        if (tempoNote) tempoNote.hidden = true;
      }
    });

    function revealSteps() {
      steps.forEach((s) => {
        s.hidden = false;
      });
    }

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
            genderLabel.textContent = String(data.mostCommonGenderScale.gender || "").toLowerCase();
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
    // end (scroll-padding), so the first options never open under the dock (the app's frame is the screen's full
    // height since redesign R6.2). Not smooth: a tap must not land on a list that is still moving.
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

    // ---- The bhajan: suggestions from the songbook for the chosen deity ----
    const normalizeForSearch = (str) =>
      (str || "")
        .toLowerCase()
        .replace(/[''`".,;:!?()[\]{}/\\-]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    const hideBhajanSuggestions = () => {
      suggestions?.classList.remove("show");
      titleInput?.setAttribute("aria-expanded", "false");
    };

    const renderBhajanSuggestions = () => {
      if (!suggestions || !titleInput || !selectedDeity) return;
      const bhajanListShown = suggestions.classList.contains("show");
      const search = normalizeForSearch(titleInput.value.trim());
      const tokens = search.split(" ").filter(Boolean);
      const matches = currentMasterBhajans
        .filter((bhajan) => {
          if (!search) return true;
          const normTitle = normalizeForSearch(bhajan.title);
          return normTitle.includes(search) || (tokens.length > 1 && tokens.every((tok) => normTitle.includes(tok)));
        })
        .slice(0, 12);
      suggestions.textContent = "";
      activeSuggestionIndex = -1;
      matches.forEach((bhajan, index) => {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "bhajan-suggestion sd-mark__option";
        option.setAttribute("role", "option");
        option.id = `bhajan-suggestion-${index}`;
        option.dataset.testid = "bhajan-suggestion";
        const title = document.createElement("span");
        title.className = "sd-mark__option-title";
        title.textContent = bhajan.title;
        option.appendChild(title);
        const shruti = String(bhajan.shruti || "").trim();
        if (bhajan.tempo || (shruti && shruti !== "#N/A")) {
          const meta = document.createElement("span");
          meta.className = "sd-mark__option-meta";
          meta.textContent = [shruti && shruti !== "#N/A" ? shruti : "", bhajan.tempo || ""].filter(Boolean).join(" · ");
          option.appendChild(meta);
        }
        option.addEventListener("mousedown", (event) => {
          event.preventDefault();
          titleInput.value = bhajan.title;
          const masterIdInput = document.getElementById("selectedMasterBhajanId");
          if (masterIdInput) masterIdInput.value = bhajan.id;
          hideBhajanSuggestions();
          titleInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
        suggestions.appendChild(option);
      });
      suggestions.classList.toggle("show", matches.length > 0);
      titleInput.setAttribute("aria-expanded", String(matches.length > 0));
      revealList(suggestions, bhajanListShown);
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

    function handleDeityCardSelect(card, skipFocus) {
      if (!card || card.dataset.state !== "available") return;
      page.querySelectorAll(".sd-mark__deity").forEach((c) => {
        c.classList.remove("is-selected");
        if (c.dataset.state === "available") c.setAttribute("aria-pressed", "false");
      });
      card.classList.add("is-selected");
      card.setAttribute("aria-pressed", "true");
      selectedDeity = card.dataset.deity;

      const selInput = document.getElementById("selectedDeity");
      if (selInput) selInput.value = selectedDeity;
      const disp = document.getElementById("deityDisplay");
      if (disp) disp.textContent = card.querySelector(".sd-mark__deity-name")?.textContent || selectedDeity;
      const details = document.getElementById("bhajanDetails");
      if (details) details.hidden = false;

      if (titleInput) {
        titleInput.value = "";
        titleInput.placeholder = `Loading the ${selectedDeity} bhajans…`;
        if (!skipFocus) titleInput.focus({ preventScroll: true });
      }
      const masterIdInput = document.getElementById("selectedMasterBhajanId");
      if (masterIdInput) masterIdInput.value = "";
      const badge = document.getElementById("masterDataBadge");
      if (badge) badge.hidden = true;
      const warning = document.getElementById("cooldownWarning");
      if (warning) warning.hidden = true;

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
            titleInput.placeholder = `Search ${currentMasterBhajans.length} ${selectedDeity} bhajans`;
            if (titleInput.value) titleInput.dispatchEvent(new Event("input", { bubbles: true }));
            else if (document.activeElement === titleInput) renderBhajanSuggestions();
          }
        })
        .catch(() => {
          if (titleInput) titleInput.placeholder = "Type the bhajan's name";
        });

      if (!skipFocus) requestAnimationFrame(() => details?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
    }

    // The tiles: an open place is chosen; a full one shows who sings it.
    page.querySelector(".sd-mark__deity-grid")?.addEventListener("click", (e) => {
      const tile = e.target.closest(".sd-mark__deity");
      if (!tile || tile.disabled) return;
      if (tile.dataset.state === "taken") {
        showDetails(tile.dataset.deity, tile.dataset.by, tile.dataset.bhajan, tile.dataset.scale, tile.dataset.speed, tile);
        return;
      }
      handleDeityCardSelect(tile, false);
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
      const when = (d) => {
        try {
          const [y, m, day] = String(d).split("-").map(Number);
          return new Date(Date.UTC(y, m - 1, day, 12)).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
        } catch (_) {
          return d;
        }
      };
      let text;
      if (data && data.sameSession) {
        box.classList.add("is-warn");
        text = `${data.singer_name} has already marked this bhajan for this session.`;
      } else if (data && data.upcoming) {
        box.classList.add("is-info");
        text = `${data.singer_name} sings this on ${when(data.session_date)}.`;
      } else if (data) {
        box.classList.add("is-info");
        text = `Sung lately: ${data.singer_name} sang it on ${when(data.session_date)}.`;
      } else {
        box.classList.add("is-ok");
        text = "Nobody else has marked this bhajan for this session.";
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
        scaleInput.value = scaleSelection.scale;
        scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (speedInput) speedInput.value = cleanValue(matchedBhajan.tempo);
      showTempo(matchedBhajan.tempo);
      if (ragaEl) ragaEl.value = cleanValue(matchedBhajan.raga);
      if (levelEl) levelEl.value = matchedBhajan.level || "";
      if (langEl) langEl.value = matchedBhajan.language || "";

      const parts = [];
      const raag = cleanValue(matchedBhajan.raga);
      if (raag !== "Not specified") parts.push(`raag ${raag}`);
      if (scaleSelection.usedFallback) parts.push(`female scale five steps below ${matchedBhajan.shruti}`);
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
      revealSteps();
    }

    if (titleInput) {
      titleInput.addEventListener("input", function (e) {
        if (e.isTrusted) {
          const masterIdInput = document.getElementById("selectedMasterBhajanId");
          if (masterIdInput) masterIdInput.value = "";
        }
        const entered = e.target.value.trim().toLocaleLowerCase();
        const exactMatch = currentMasterBhajans.find((bhajan) => bhajan.title.trim().toLocaleLowerCase() === entered);
        if (exactMatch) {
          const masterIdInput = document.getElementById("selectedMasterBhajanId");
          if (masterIdInput && !masterIdInput.value) masterIdInput.value = exactMatch.id;
          hideBhajanSuggestions();
        } else {
          renderBhajanSuggestions();
        }

        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => {
          const selectedTitle = e.target.value;
          const matchedBhajan = currentMasterBhajans.find((b) => b.title === selectedTitle);
          if (selectedTitle.trim().length > 0) {
            const params = new URLSearchParams({ title: selectedTitle });
            if (sessionDate) params.set("session_date", sessionDate);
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

      titleInput.addEventListener("focus", renderBhajanSuggestions);
      titleInput.addEventListener("blur", () => setTimeout(hideBhajanSuggestions, 150));
      titleInput.addEventListener("keydown", (event) => {
        const options = Array.from(suggestions?.querySelectorAll(".bhajan-suggestion") || []);
        if (!options.length) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          activeSuggestionIndex = event.key === "ArrowDown" ? (activeSuggestionIndex + 1) % options.length : (activeSuggestionIndex - 1 + options.length) % options.length;
          options.forEach((opt, idx) => opt.classList.toggle("active", idx === activeSuggestionIndex));
          titleInput.setAttribute("aria-activedescendant", options[activeSuggestionIndex].id);
        } else if (event.key === "Enter") {
          event.preventDefault();
          (options[activeSuggestionIndex] || options[0]).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        } else if (event.key === "Escape") {
          hideBhajanSuggestions();
        }
      });
    }

    genderSelect?.addEventListener("change", function (e) {
      const selectedTitle = titleInput ? titleInput.value : "";
      if (selectedTitle && currentMasterBhajans.length > 0) {
        const matchedBhajan = currentMasterBhajans.find((b) => b.title === selectedTitle);
        if (matchedBhajan && scaleInput) {
          scaleInput.value = scaleForGender(matchedBhajan, e.target.value).scale;
          scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      fetchScaleSuggestions();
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
        const wanted = prefillDeity.split(/[,;&/]+/).map((s) => s.trim()).filter(Boolean);
        const tile = Array.from(page.querySelectorAll('.sd-mark__deity[data-state="available"]')).find((t) => wanted.some((d) => sameDeity(t.dataset.deity, d)));
        if (tile) {
          handleDeityCardSelect(tile, true);
          if (prefillTitle) {
            setTimeout(() => {
              if (!titleInput) return;
              titleInput.value = prefillTitle;
              const masterIdInput = document.getElementById("selectedMasterBhajanId");
              if (masterIdInput && masterId) masterIdInput.value = masterId;
              if (prefillScale && scaleInput) {
                scaleInput.value = prefillScale;
                scaleInput.dispatchEvent(new Event("input", { bubbles: true }));
              }
              if (prefillSpeed && speedInput) speedInput.value = prefillSpeed;
              titleInput.dispatchEvent(new Event("input"));
            }, 350);
          }
        }
      }
    } catch (_) {}

    // ---- Review, then Mark ----
    const preSubmitBtn = document.getElementById("preSubmitBtn");
    const editBtn = document.getElementById("editBtn");
    const confirmBtn = document.getElementById("confirmBtn");
    const closeSelectBhajanBtn = document.getElementById("closeSelectBhajanModalBtn");
    const confirmSheet = document.getElementById("confirmSubmitModal");

    preSubmitBtn?.addEventListener("click", function () {
      if (!document.getElementById("selectedDeity")?.value) {
        if (window.BPUI) window.BPUI.toast("Choose the deity first.");
        page.querySelector(".sd-mark__deities")?.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      if (!form.checkValidity()) {
        form.reportValidity();
        return;
      }
      const masterIdInput = document.getElementById("selectedMasterBhajanId");
      if (!masterIdInput || !masterIdInput.value) {
        window.openSelectBhajanModal();
        return;
      }
      const set = (id, text) => {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
      };
      const singer = singerInput?.value || "";
      const partner = document.getElementById("partnerName")?.value || "";
      set("modSinger", singer + (partner ? ` with ${partner}` : ""));
      set("modDeity", document.getElementById("deityDisplay")?.textContent || document.getElementById("selectedDeity")?.value || "");
      set("modTitle", titleInput?.value || "");
      set("modScale", scaleInput?.value || "Not given");
      const speed = speedInput?.value || "";
      set("modSpeed", speed && speed !== "Not specified" ? speed.charAt(0).toUpperCase() + speed.slice(1) : "Not given");
      openSheet("confirmSubmitModal", preSubmitBtn);
    });

    editBtn?.addEventListener("click", () => closeSheet("confirmSubmitModal"));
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

    confirmBtn?.addEventListener("click", function () {
      if (!isAdmin) {
        try {
          const name = singerInput?.value || "";
          const gender = genderSelect?.value || "";
          if (name) localStorage.setItem("bj_singer_name", name);
          if (gender) localStorage.setItem("bj_gender", gender);
        } catch (_) {}
      }
      ensureCsrf();
      confirmedReadyToSubmit = true;
      closeSheet("confirmSubmitModal");
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.submit();
    });

    form.addEventListener("submit", function (e) {
      const masterIdInput = document.getElementById("selectedMasterBhajanId");
      if (!masterIdInput || !masterIdInput.value) {
        e.preventDefault();
        window.openSelectBhajanModal();
        return;
      }
      if (!confirmedReadyToSubmit && confirmSheet && !confirmSheet.open) {
        e.preventDefault();
        preSubmitBtn?.click();
        return;
      }
      confirmedReadyToSubmit = false;
      ensureCsrf();
    });

    initSongbookPicker(page);
    renderDial();
  }

  window.BPMark = { init, parseScale };
})();
