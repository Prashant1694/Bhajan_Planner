/**
 * Small UI helpers shared by the live console and the DAW (previously duplicated in both files):
 * colour alpha mixing, HiDPI canvas setup, pan labels, theme palette reading from CSS variables, and
 * questions asked inside the page. Each view passes its own palette spec, so the shared code never changes a
 * view's colours.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStudioUiKit = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  function colorWithAlpha(col, alpha) {
    const s = String(col || "").trim();
    if (s.startsWith("#")) {
      const hex = s.slice(1);
      const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
      if (full.length === 6) {
        const r = parseInt(full.slice(0, 2), 16);
        const g = parseInt(full.slice(2, 4), 16);
        const b = parseInt(full.slice(4, 6), 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
    }
    const rgbMatch = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (rgbMatch) {
      return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
    }
    return `rgba(129, 69, 217, ${alpha})`;
  }

  // knownSize ({ w, h }, e.g. from a ResizeObserver) spares reading the canvas's layout.
  function prepareHiDpiCanvas(canvas, fallbackW, fallbackH, knownSize) {
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const cw = knownSize ? knownSize.w : canvas.clientWidth;
    const ch = knownSize ? knownSize.h : canvas.clientHeight;
    const cssW = Math.max(120, Math.round(cw || fallbackW || 420));
    const cssH = Math.max(64, Math.round(ch || fallbackH || 120));
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w: cssW, h: cssH };
  }

  function formatPanLabel(panVal) {
    const p = Math.round(Number(panVal) || 0);
    return p === 0 ? "C" : (p > 0 ? `R${p}` : `L${Math.abs(p)}`);
  }

  // spec: { key: [cssVariable, fallback] }. Adds isDark (the page's night-sky theme; light is the sunrise theme).
  function readStudioPalette(spec) {
    const host = document.querySelector(".ls-studio-wrap") || document.documentElement;
    const cs =
      typeof window !== "undefined" && typeof window.getComputedStyle === "function" && host
        ? window.getComputedStyle(host)
        : { getPropertyValue: () => "" };
    const v = (name, fb) => (cs.getPropertyValue(name) || "").trim() || fb;
    const isDark =
      document.documentElement.getAttribute("data-theme") === "dark" ||
      document.documentElement.classList.contains("dark") ||
      Boolean(document.body && (document.body.getAttribute("data-theme") === "dark" || document.body.classList.contains("dark")));
    const out = { isDark };
    Object.keys(spec).forEach((key) => {
      out[key] = v(spec[key][0], spec[key][1]);
    });
    return out;
  }

  // ---- Questions asked inside the page (audit P7.3) ----
  // window.prompt and window.confirm stop the page's scripts while they are open: the live broadcast's audio
  // piled up unsent and the DAW preview stopped. These ask in a modal <dialog> placed in the studio instead (it
  // has the studio's theme, and shows above the app's header). One question at a time: a new one cancels one
  // still open. Keys typed in it do not reach the DAW's shortcuts.
  let openAsk = null;
  let askCount = 0;

  // options: { title, message, fields: [{ label, value, placeholder, required }], okLabel, cancelLabel, danger }.
  // Resolves to the fields' values (strings) on OK and null on Cancel; with no fields, to true or false.
  function askInPage(options) {
    const o = options || {};
    if (openAsk) openAsk.cancel();
    const host = document.querySelector(".ls-studio-wrap") || document.body;
    const id = `lsAsk${++askCount}`;
    const dlg = document.createElement("dialog");
    dlg.className = "ls-ask-dialog";
    dlg.setAttribute("aria-labelledby", `${id}-title`);
    const title = document.createElement("h3");
    title.className = "ls-ask-title";
    title.id = `${id}-title`;
    title.textContent = o.title || "Confirm";
    dlg.appendChild(title);
    if (o.message) {
      const msg = document.createElement("p");
      msg.className = "ls-ask-message";
      msg.id = `${id}-message`;
      msg.textContent = o.message;
      dlg.setAttribute("aria-describedby", msg.id);
      dlg.appendChild(msg);
    }
    const fields = Array.isArray(o.fields) ? o.fields : [];
    const inputs = fields.map((f) => {
      const label = document.createElement("label");
      label.className = "ls-ask-field";
      const name = document.createElement("span");
      name.textContent = f.label || "";
      const input = document.createElement("input");
      input.type = "text";
      input.className = "ls-input";
      input.autocomplete = "off";
      input.value = f.value == null ? "" : String(f.value);
      if (f.placeholder) input.placeholder = f.placeholder;
      label.appendChild(name);
      label.appendChild(input);
      dlg.appendChild(label);
      return input;
    });
    const actions = document.createElement("div");
    actions.className = "ls-ask-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "ls-btn";
    cancelBtn.textContent = o.cancelLabel || "Cancel";
    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = o.danger ? "ls-btn ls-btn-stop" : "ls-btn ls-btn-primary";
    okBtn.textContent = o.okLabel || "OK";
    actions.appendChild(cancelBtn);
    actions.appendChild(okBtn);
    dlg.appendChild(actions);
    const focusedBefore = document.activeElement;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (openAsk && openAsk.dlg === dlg) openAsk = null;
        try {
          if (dlg.open) dlg.close();
        } catch { }
        dlg.remove();
        if (focusedBefore && focusedBefore.isConnected && typeof focusedBefore.focus === "function") {
          try {
            focusedBefore.focus();
          } catch { }
        }
        resolve(value);
      };
      const cancel = () => finish(inputs.length ? null : false);
      const accept = () => {
        if (inputs.length === 0) {
          finish(true);
          return;
        }
        const values = inputs.map((el) => el.value);
        const missing = fields.findIndex((f, i) => f.required && !values[i].trim());
        if (missing >= 0) {
          inputs[missing].focus();
          return;
        }
        finish(values);
      };
      openAsk = { dlg, cancel };
      okBtn.addEventListener("click", accept);
      cancelBtn.addEventListener("click", cancel);
      dlg.addEventListener("close", cancel); // Escape, or closed some other way
      dlg.addEventListener("keydown", (ev) => {
        ev.stopPropagation(); // not the DAW's shortcuts (Space plays, Delete cuts)
        if (ev.key === "Enter" && ev.target && ev.target.tagName === "INPUT") {
          ev.preventDefault();
          accept();
        }
      });
      host.appendChild(dlg);
      if (typeof dlg.showModal === "function") dlg.showModal();
      else dlg.setAttribute("open", "");
      const first = inputs[0] || (o.danger ? cancelBtn : okBtn);
      try {
        first.focus();
        if (typeof first.select === "function") first.select();
      } catch { }
    });
  }

  // A yes / no question: resolves to true for OK.
  function confirmInPage(message, options) {
    return askInPage(Object.assign({ title: "Confirm", message }, options || {}));
  }

  return { colorWithAlpha, prepareHiDpiCanvas, formatPanLabel, readStudioPalette, askInPage, confirmInPage };
});
