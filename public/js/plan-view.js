/* The Live Plan (views/plan-view.ejs): its inline script moved to a file (redesign R6.1: no inline script anywhere).
   The page's data (the WhatsApp text, the date, the recording) is a JSON block in the page.
   - Another date: the date menu opens it (in the app shell when there is one).
   - Share (the phone's share sheet, else WhatsApp), Copy, Print; Coordinators' Print links (?autoprint=1) print once
     the page has loaded.
   - During the session the live stream says what is sung now: the list marks it, and a card shows it and the next one
     (with Tune when the next is the singer's own).
   - The session's recording with its starts, for the player (public/js/session-audio-player.js).
   window.BPPlanView.init(root) runs when the page is set up (script.js's initPageEnhancements): on the first load and
   each time the app shell mounts the page. Words: the page's language (window.BPI18n, js.plan.*). */
(function () {
  "use strict";

  if (window.BPPlanView) return;

  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);

  function dataOf(plan) {
    const el = plan.querySelector('script[type="application/json"][data-role="plan-data"]');
    if (!el) return {};
    try {
      return JSON.parse(el.textContent || "{}");
    } catch (_) {
      return {};
    }
  }

  function init(root) {
    const scope = root || document;
    const plan = scope.matches && scope.matches("[data-plan-root]") ? scope : scope.querySelector("[data-plan-root]:not([data-initialized])");
    if (!plan || plan.hasAttribute("data-initialized")) return;
    plan.setAttribute("data-initialized", "1");
    const data = dataOf(plan);
    const planDate = data.date || plan.getAttribute("data-session") || "";

    const dateSelect = plan.querySelector("#planDateSelect");
    if (dateSelect) {
      dateSelect.addEventListener("change", () => {
        const dest = `/plan-view?session_date=${encodeURIComponent(dateSelect.value)}`;
        if (window.AppShell && typeof window.AppShell.navigate === "function") window.AppShell.navigate(dest);
        else window.location.href = dest;
      });
    }

    async function sharePlan() {
      const ta = document.getElementById("planShareText");
      const text = ta ? ta.value : "";
      const url = `${window.location.origin}/plan-view?session_date=${encodeURIComponent(planDate)}`;
      if (navigator.share) {
        try {
          await navigator.share({ title: t("js.plan.shareTitle", { date: planDate }), text, url });
          return;
        } catch (e) {
          if (e && e.name === "AbortError") return;
        }
      }
      window.open(`https://wa.me/?text=${data.whatsapp || ""}`, "_blank", "noopener");
    }

    async function copyPlanText(btn) {
      const ta = document.getElementById("planShareText");
      const text = ta ? ta.value : "";
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
        else if (ta) {
          ta.select();
          document.execCommand("copy");
        }
        if (window.BPUI) window.BPUI.toast(t("js.plan.copied"));
        else if (btn) btn.textContent = t("js.plan.copiedShort");
      } catch (_) {
        /* the clipboard may be refused */
      }
    }

    // The page's buttons: one listener (no inline handlers).
    plan.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el || !plan.contains(el)) return;
      const action = el.getAttribute("data-action");
      if (action === "plan-share") sharePlan();
      else if (action === "plan-copy") copyPlanText(el);
      else if (action === "plan-print") window.print();
      else if (action === "plan-play" && typeof window.playSessionAudioBtn === "function") window.playSessionAudioBtn(el);
      else if (action === "plan-tune" && typeof window.playTanpuraPitch === "function") window.playTanpuraPitch(el.getAttribute("data-scale") || "");
    });

    // Coordinators' Print links come here with ?autoprint=1: print once the page and its logos have loaded.
    if (new URLSearchParams(window.location.search).get("autoprint") === "1") {
      const runAutoPrint = () => setTimeout(() => window.print(), 250);
      if (document.readyState === "complete") runAutoPrint();
      else window.addEventListener("load", runAutoPrint, { once: true });
    }

    // During the session: the live stream says what is sung now; the list marks it, and the card shows it and the
    // next one (with Tune when the next is the singer's own).
    const live = plan.querySelector('[data-role="plan-live"]');
    const rows = Array.from(plan.querySelectorAll(".sd-plan__row"));
    const statusChip = plan.querySelector('[data-role="plan-status"]');
    const statusText = statusChip ? statusChip.textContent : "";
    const statusClass = statusChip ? statusChip.className : "";
    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
    const part = (role) => live && live.querySelector(`[data-role="${role}"]`);

    function liveUpdate() {
      if (!live) return;
      if (!plan.isConnected) {
        window.removeEventListener("bp:media", liveUpdate);
        return;
      }
      const st = window.LiveStreamPlayer && typeof window.LiveStreamPlayer.getState === "function" ? window.LiveStreamPlayer.getState() : null;
      const onHere = Boolean(st && st.isLive) && (st.sessionDate ? st.sessionDate === planDate : plan.getAttribute("data-today") === "1");
      const ns = onHere ? st.nowSinging : null;
      rows.forEach((r) => r.classList.remove("is-now"));
      if (statusChip) {
        statusChip.className = onHere ? "sd-status sd-status--live" : statusClass;
        statusChip.textContent = onHere ? t("js.plan.liveNow") : statusText;
      }
      if (!ns || !ns.title) {
        live.hidden = true;
        return;
      }
      let at = ns.submissionId ? rows.findIndex((r) => r.getAttribute("data-id") === String(ns.submissionId)) : -1;
      if (at < 0) at = rows.findIndex((r) => norm(r.getAttribute("data-title")) === norm(ns.title));
      part("live-title").textContent = ns.title;
      part("live-singer").textContent = ns.singerName || (at >= 0 ? rows[at].getAttribute("data-singer") : "");
      part("live-pos").textContent = at >= 0 ? ` · ${t("js.plan.pos", { n: at + 1, total: rows.length })}` : "";
      const nextBox = part("live-next");
      const next = at >= 0 ? rows[at + 1] : null;
      if (at >= 0) rows[at].classList.add("is-now");
      if (next) {
        const mine = next.getAttribute("data-you") === "1";
        nextBox.hidden = false;
        nextBox.classList.toggle("is-you", mine);
        part("next-num").textContent = next.getAttribute("data-step");
        part("next-label").textContent = mine ? t("js.plan.nextYou") : t("js.plan.next");
        part("next-title").textContent = next.getAttribute("data-title");
        const scale = next.getAttribute("data-scale") || "";
        const key = next.getAttribute("data-key") || "";
        part("next-meta").textContent = [next.getAttribute("data-singer"), scale + (key ? ` · ${key}` : "")].filter(Boolean).join(" · ");
        const tune = part("next-tune");
        tune.hidden = !mine || !scale;
        tune.setAttribute("data-scale", scale);
      } else {
        nextBox.hidden = true;
      }
      live.hidden = false;
    }
    window.addEventListener("bp:media", liveUpdate);
    liveUpdate();

    if (data.audio) {
      if (window.SessionAudioPlayer && typeof window.SessionAudioPlayer.registerSession === "function") {
        window.SessionAudioPlayer.registerSession(data.audio);
      } else if (window.SessionAudioPlayer && typeof window.SessionAudioPlayer.init === "function") {
        window.SessionAudioPlayer.init(data.audio);
      }
    }
  }

  window.BPPlanView = { init };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => init(document));
  else init(document);
})();
