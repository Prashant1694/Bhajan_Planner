/* My Hub (redesign R2.7): the behaviour of views/singer-hub.ejs.
   - Away on a Thursday: each tap saves at once (/api/singer/availability).
   - The repertoire: a row's swipe or "more" button edits its pitch and notes (a sheet) or takes it out.
   - The history: play a bhajan's recording from where it starts (the session player).
   - Settings sheets: the usual pitch, the PIN, switching singer (admins); signing out forgets this phone's names.
   - "Show all" opens the rest of a long list.
   Words: the page's language (window.BPI18n, js.hub.*); a message the server sends is shown as it comes.
   window.BPHub.init(root) runs when the page is set up (script.js's initPageEnhancements). */
(function () {
  "use strict";

  if (window.BPHub) return;

  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);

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

  function say(el, text, ok) {
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("is-ok", Boolean(ok));
    el.hidden = !text;
  }

  function refresh() {
    if (window.AppShell && typeof window.AppShell.refreshCurrent === "function") {
      if (typeof window.AppShell.markStale === "function") window.AppShell.markStale(["singer", "bank"]);
      window.AppShell.refreshCurrent();
    } else {
      window.location.reload();
    }
  }

  // A swipe row closes after its action; keyboard focus goes back to its "more" button.
  function closeRow(el) {
    const row = el && el.closest(".sd-row");
    if (!row || !row.classList.contains("is-open")) return null;
    if (window.BPUI && typeof window.BPUI.setRow === "function") window.BPUI.setRow(row, false);
    return row.querySelector('[data-action="row-more"]');
  }

  // ---------------------------------------------------------------- away on a Thursday
  async function toggleAway(root, btn) {
    if (btn.disabled) return;
    const status = root.querySelector("#hubAvailStatus");
    btn.disabled = true;
    try {
      const res = await postJson("/api/singer/availability", { toggle_date: btn.getAttribute("data-date") });
      if (!res.ok || !res.data.success) throw new Error(res.data.error || "");
      const away = Array.isArray(res.data.unavailable_dates) ? res.data.unavailable_dates : [];
      root.querySelectorAll('[data-action="hub-away"]').forEach((el) => {
        const isAway = away.indexOf(el.getAttribute("data-date")) !== -1;
        el.classList.toggle("is-away", isAway);
        el.setAttribute("aria-pressed", isAway ? "true" : "false");
        const state = el.querySelector(".sd-hub__thursday-state");
        if (state) state.textContent = isAway ? t("js.hub.away") : t("js.hub.coming");
      });
      if (status) status.textContent = t("js.hub.awaySaved");
    } catch (err) {
      if (status) status.textContent = (err && err.message) || t("js.bhajan.notSaved");
    } finally {
      btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- the repertoire
  function editRepertoire(root, btn) {
    const opener = closeRow(btn) || btn;
    root.querySelector("#modalMasterId").value = btn.getAttribute("data-id") || "";
    root.querySelector("#modalBhajanTitle").textContent = btn.getAttribute("data-title") || "";
    root.querySelector("#modalCustomScale").value = btn.getAttribute("data-scale") || "";
    root.querySelector("#modalNotes").value = btn.getAttribute("data-notes") || "";
    openSheet(root.querySelector("#hubSongbookSheet"), opener);
  }

  async function saveRepertoire(root, e) {
    e.preventDefault();
    const btn = root.querySelector("#saveSongbookBtn");
    btn.disabled = true;
    try {
      const res = await postJson("/api/singer/songbook/update", {
        master_id: root.querySelector("#modalMasterId").value,
        custom_scale: root.querySelector("#modalCustomScale").value.trim(),
        notes: root.querySelector("#modalNotes").value.trim()
      });
      if (!res.ok) throw new Error(res.data.error || "");
      closeSheet(root.querySelector("#hubSongbookSheet"));
      toast(t("js.bhajan.pitchSaved"));
      refresh();
    } catch (err) {
      toast((err && err.message) || t("js.bhajan.notSaved"));
    } finally {
      btn.disabled = false;
    }
  }

  async function takeOut(root, btn) {
    const title = btn.getAttribute("data-title") || t("js.hub.thisBhajan");
    const more = closeRow(btn);
    const ok =
      window.BPUI && typeof window.BPUI.confirm === "function"
        ? await window.BPUI.confirm({ title: t("js.bhajan.takeOutTitle"), message: t("js.hub.takeOutText", { title }), confirmText: t("js.bhajan.takeOut"), isDestructive: true })
        : window.confirm(t("js.hub.takeOutAsk", { title }));
    if (!ok) {
      if (more) more.focus();
      return;
    }
    try {
      const res = await postJson("/api/singer/songbook/toggle", { master_id: Number(btn.getAttribute("data-id")) });
      if (!res.ok) throw new Error(res.data.error || "");
      const row = btn.closest(".sd-row");
      if (row) row.remove();
      const count = root.querySelector("#hubRepertoireCount");
      if (count) count.textContent = String(Math.max(0, (Number(count.textContent) || 1) - 1));
      toast(t("js.bank.takenOut"));
      if (window.AppShell && typeof window.AppShell.markStale === "function") window.AppShell.markStale(["bank"]);
    } catch (err) {
      toast((err && err.message) || t("js.bhajan.stillIn"));
    }
  }

  // ---------------------------------------------------------------- settings
  async function saveScale(root, e) {
    e.preventDefault();
    const alert = root.querySelector("#preferredScaleAlert");
    const btn = root.querySelector("#savePreferredScaleBtn");
    say(alert, "");
    btn.disabled = true;
    try {
      const res = await postJson("/api/singer/profile/scale", { preferred_scale: root.querySelector("#inputPreferredScale").value.trim() });
      if (!res.ok) throw new Error(res.data.error || "");
      const scale = res.data.preferred_scale || "";
      const shown = root.querySelector("#displayPreferredScale");
      if (shown) shown.textContent = scale || t("js.hub.notSet");
      const meta = root.querySelector("#hubScaleMeta");
      if (meta) meta.textContent = scale ? t("js.hub.pitchMeta", { key: scale }) : t("js.hub.pitchNotSet");
      closeSheet(root.querySelector("#hubScaleSheet"));
      toast(scale ? t("js.hub.usualIs", { scale }) : t("js.hub.usualCleared"));
    } catch (err) {
      say(alert, (err && err.message) || t("js.bhajan.notSaved"));
    } finally {
      btn.disabled = false;
    }
  }

  async function changePin(root, e) {
    e.preventDefault();
    const alert = root.querySelector("#pinChangeAlert");
    const btn = root.querySelector("#changePinBtn");
    const now = root.querySelector("#currentPin").value.trim();
    const next = root.querySelector("#newPin").value.trim();
    say(alert, "");
    if (!/^\d{4}$/.test(next)) {
      say(alert, t("js.hub.pin4"));
      return;
    }
    btn.disabled = true;
    try {
      const res = await postJson("/api/singer/change-pin", { current_pin: now, new_pin: next });
      if (!res.ok) throw new Error(res.data.error || "");
      say(alert, res.data.message || t("js.hub.pinChanged"), true);
      root.querySelector("#currentPin").value = "";
      root.querySelector("#newPin").value = "";
      setTimeout(() => closeSheet(root.querySelector("#hubPinSheet")), 1200);
    } catch (err) {
      say(alert, (err && err.message) || t("js.hub.pinNotChanged"));
    } finally {
      btn.disabled = false;
    }
  }

  async function switchSinger(root, e) {
    e.preventDefault();
    const alert = root.querySelector("#adminSwitchAlert");
    const btn = root.querySelector("#adminSwitchSubmitBtn");
    say(alert, "");
    btn.disabled = true;
    try {
      const res = await postJson("/api/admin/switch-singer", {
        singer_id: root.querySelector("#adminSwitchSingerSelect").value,
        pin: root.querySelector("#adminSwitchSingerPin").value,
        save_permanent: root.querySelector("#adminSwitchSavePermanent").checked
      });
      if (!res.ok) throw new Error(res.data.error || "");
      say(alert, res.data.message || t("js.hub.switched"), true);
      setTimeout(() => {
        closeSheet(root.querySelector("#hubSwitchSheet"));
        if (window.AppShell && res.data.singer && typeof window.AppShell.onAuthChange === "function") window.AppShell.onAuthChange(res.data.singer);
        refresh();
      }, 450);
    } catch (err) {
      say(alert, (err && err.message) || t("js.hub.notSwitched"));
      btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- set up
  function init(scope) {
    const root =
      scope && scope.nodeType === 1 && scope.matches("[data-hub-root]")
        ? scope
        : scope && scope.querySelector
          ? scope.querySelector("[data-hub-root]")
          : null;
    if (!root || root.getAttribute("data-ready") === "1") return;
    root.setAttribute("data-ready", "1");
    // Withdrawing the singer's own bhajan (public/js/my-entry.js, release plan S7b).
    if (window.BPMyEntry) window.BPMyEntry.bind(root);

    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el || !root.contains(el)) return;
      switch (el.getAttribute("data-action")) {
        case "hub-away":
          toggleAway(root, el);
          break;
        case "hub-sheet":
          openSheet(root.querySelector("#" + (el.getAttribute("data-target") || "")), el);
          break;
        case "hub-scale-pick": {
          const input = root.querySelector("#inputPreferredScale");
          if (input) {
            input.value = el.getAttribute("data-scale") || "";
            input.focus();
          }
          break;
        }
        case "hub-edit":
          editRepertoire(root, el);
          break;
        case "hub-unsave":
          takeOut(root, el);
          break;
        case "hub-play":
          if (typeof window.playSessionAudioBtn === "function") window.playSessionAudioBtn(el);
          break;
        case "hub-show-all": {
          const group = el.getAttribute("data-group");
          root.querySelectorAll('[data-more-group="' + group + '"][hidden]').forEach((row) => {
            row.hidden = false;
          });
          el.remove();
          break;
        }
        case "hub-welcome-done": {
          const card = root.querySelector("#hubWelcome");
          if (card) card.remove();
          break;
        }
        default:
          break;
      }
    });

    const forms = [
      ["#hubScaleForm", saveScale],
      ["#hubPinForm", changePin],
      ["#hubSongbookForm", saveRepertoire],
      ["#adminSwitchForm", switchSinger]
    ];
    forms.forEach(([sel, fn]) => {
      const form = root.querySelector(sel);
      if (form) form.addEventListener("submit", (e) => fn(root, e));
    });

    // Signing out forgets the names this phone keeps for the app (the form itself goes to the server), and the pages
    // kept on it for offline use (release plan S5).
    const signOut = root.querySelector("#hubSignOut");
    if (signOut) {
      signOut.addEventListener("submit", () => {
        try {
          ["bp_singer_id", "bp_singer_name", "bp_is_admin", "bp_admin_name", "bp_admin_role"].forEach((k) => localStorage.removeItem(k));
        } catch (_) {}
        try {
          const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
          if (sw) sw.postMessage({ type: "BP_FORGET_OFFLINE" });
        } catch (_) {}
      });
    }

    // The Appearance switch (development site only) shows itself where switching is allowed.
    if (window.BPUI && typeof window.BPUI.init === "function") window.BPUI.init(root);
  }

  window.BPHub = { init };
})();
