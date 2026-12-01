/* The deity rules (redesign R4.4): the behaviour of views/admin-rules.ejs, the old page's logic with no inline handler.
   - Each deity's "at least" and "at most", by typing or with − and +; its state follows ("Always in", "If marked",
     "Not this time"); three ready-made sets; a search.
   - A bar then saves every rule at once (/admin/update-rules; an empty field is sent as null, the default: audit
     P6.2) or discards the changes.
   Messages are the app's toasts (public/js/ui/ui.js). */
(function () {
  "use strict";

  const root = document.querySelector("[data-rules-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const $ = (id) => document.getElementById(id);
  const date = root.getAttribute("data-date") || "default";
  const rows = () => Array.from(root.querySelectorAll(".sd-rules__row"));
  function say(text) {
    if (window.BPUI && window.BPUI.toast) window.BPUI.toast(text);
    else window.alert(text);
  }
  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function changed() {
    const bar = $("rulesSaveBar");
    if (bar) bar.hidden = false;
  }

  function sync(row) {
    const min = parseInt(row.querySelector(".rule-min").value, 10) || 0;
    const max = parseInt(row.querySelector(".rule-max").value, 10) || 0;
    const chip = row.querySelector(".rule-status-chip");
    if (!chip) return;
    if (max === 0) {
      chip.className = "sd-status sd-status--locked rule-status-chip";
      chip.textContent = "Not this time";
    } else if (min > 0) {
      chip.className = "sd-status sd-status--published rule-status-chip";
      chip.textContent = "Always in";
    } else {
      chip.className = "sd-status rule-status-chip";
      chip.textContent = "If marked";
    }
  }

  function step(button) {
    const input = button.parentElement.querySelector("input");
    if (!input) return;
    const max = Number(button.getAttribute("data-max")) || 99;
    const next = Math.min(max, Math.max(0, (parseInt(input.value, 10) || 0) + Number(button.getAttribute("data-step"))));
    input.value = String(next);
    sync(button.closest(".sd-rules__row"));
    changed();
  }

  function preset(name) {
    rows().forEach((r) => {
      const deity = r.getAttribute("data-deity") || "";
      const min = r.querySelector(".rule-min");
      const max = r.querySelector(".rule-max");
      if (name === "traditional") {
        if (deity === "ganesha") [min.value, max.value] = ["1", "2"];
        else if (deity === "sai") [min.value, max.value] = ["1", "3"];
        else [min.value, max.value] = ["0", "2"];
      } else if (name === "open") {
        [min.value, max.value] = ["0", "99"];
      } else if (name === "strict") {
        if (deity === "ganesha") [min.value, max.value] = ["1", "1"];
        else [min.value, max.value] = ["0", "1"];
      }
      sync(r);
    });
    changed();
  }

  async function save(button) {
    const read = (input) => {
      const n = parseInt(input.value, 10);
      return Number.isNaN(n) ? null : n;
    };
    const rules = rows().map((r) => ({
      deity_name: r.querySelector(".rule-deity").value,
      min_required: read(r.querySelector(".rule-min")),
      max_allowed: read(r.querySelector(".rule-max"))
    }));
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const res = await fetch("/admin/update-rules", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({ rules, date })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || "");
      window.location.href = date === "default" ? "/admin" : `/admin/date/${encodeURIComponent(date)}`;
    } catch (err) {
      say((err && err.message) || "The rules could not be saved. Try again.");
      button.disabled = false;
      button.textContent = "Save the rules";
    }
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el || !root.contains(el) || el.disabled) return;
    switch (el.getAttribute("data-action")) {
      case "rules-step":
        step(el);
        break;
      case "rules-preset":
        preset(el.getAttribute("data-preset"));
        break;
      case "rules-save":
        save(el);
        break;
      case "rules-discard":
        window.location.reload();
        break;
      default:
        break;
    }
  });
  root.addEventListener("input", (e) => {
    if (e.target.classList && (e.target.classList.contains("rule-min") || e.target.classList.contains("rule-max"))) {
      sync(e.target.closest(".sd-rules__row"));
      changed();
    } else if (e.target.id === "ruleSearchInput") {
      const q = e.target.value.trim().toLowerCase();
      let shown = 0;
      const all = rows();
      all.forEach((r) => {
        const hit = !q || (r.getAttribute("data-deity") || "").includes(q);
        r.hidden = !hit;
        if (hit) shown++;
      });
      const count = $("rulesCountDisplay");
      if (count) count.textContent = shown === all.length ? `${all.length} deities` : `${shown} of ${all.length} deities`;
    }
  });
})();
