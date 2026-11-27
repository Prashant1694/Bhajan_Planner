/**
 * Small UI helpers shared by the live console and the DAW (previously duplicated in both files):
 * colour alpha mixing, HiDPI canvas setup, pan labels and theme palette reading from CSS variables.
 * Each view passes its own palette spec, so the shared code never changes a view's colours.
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

  function prepareHiDpiCanvas(canvas, fallbackW, fallbackH) {
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const cssW = Math.max(120, Math.round(canvas.clientWidth || fallbackW || 420));
    const cssH = Math.max(64, Math.round(canvas.clientHeight || fallbackH || 120));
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

  // spec: { key: [cssVariable, fallback] }. Adds isDark (cosmic studio theme or a dark page theme).
  function readStudioPalette(spec) {
    const host = document.querySelector(".ls-studio-wrap") || document.documentElement;
    const cs =
      typeof window !== "undefined" && typeof window.getComputedStyle === "function" && host
        ? window.getComputedStyle(host)
        : { getPropertyValue: () => "" };
    const v = (name, fb) => (cs.getPropertyValue(name) || "").trim() || fb;
    const isCosmic = Boolean(host && host.hasAttribute && host.hasAttribute("data-studio-cosmic"));
    const isDark =
      isCosmic ||
      document.documentElement.getAttribute("data-theme") === "dark" ||
      document.documentElement.classList.contains("dark") ||
      Boolean(document.body && (document.body.getAttribute("data-theme") === "dark" || document.body.classList.contains("dark")));
    const out = { isDark };
    Object.keys(spec).forEach((key) => {
      out[key] = v(spec[key][0], spec[key][1]);
    });
    return out;
  }

  return { colorWithAlpha, prepareHiDpiCanvas, formatPanLabel, readStudioPalette };
});
