/* The sheet window: a bhajan's sheet music, or another PDF, inside the app with a way back (window.BPSheetReader.open),
   and a file handed to an iPhone's own "save or open" list (.keep). Which links lead here, and why: native-ui.js, which
   fetches this file and css/sandhya/pages/reader.css with the first one tapped.
   PDF.js draws the pages (vendor/pdfjs-5.4.624, Apache 2.0): fetched with the first sheet, then kept by the service
   worker. The phone's Back closes the window (app-shell-router.js). */
(function () {
  "use strict";

  const LIBRARY = "/js/vendor/pdfjs-5.4.624/";
  const ZOOMS = [1, 1.5, 2, 3, 4];
  const PATIENCE = 30000; // ms: what has not come by then is given up, with a way to try again
  const MAX_PIXELS = 8e6; // of one page: sharp when enlarged, and well under what an iPhone allows

  const doc = document;
  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);

  // An iPad says it is a Mac.
  const apple = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  // The phone's own list for a file (iPhones: save to Files, print, open in another app).
  const canHandOver = (file) => Boolean(navigator.canShare && navigator.canShare({ files: [file] }));

  async function fetchFile(href, name, stop) {
    const timer = setTimeout(() => stop.abort(), PATIENCE);
    try {
      const res = await fetch(href, { credentials: "same-origin", signal: stop.signal });
      const type = (res.headers.get("Content-Type") || "").split(";")[0];
      if (!res.ok) throw new Error("HTTP " + res.status);
      if (type === "text/html") {
        // A page came instead of the file (signed out meanwhile): that page, as the link would have shown it.
        window.location.assign(res.url);
        throw new Error("not a file");
      }
      const given = /filename="?([^";]+)/i.exec(res.headers.get("Content-Disposition") || "");
      return new File([await res.blob()], given ? given[1] : name, { type });
    } finally {
      clearTimeout(timer);
    }
  }

  // A file to keep, in the app on an iPhone.
  async function keepFile(link, name) {
    const say = (words, options) => window.BPUI && window.BPUI.toast(words, options);
    let file;
    try {
      file = await fetchFile(link.href, name, new AbortController());
    } catch (_) {
      say(t("js.sheet.failed"));
      return;
    }
    const handOver = () => navigator.share({ files: [file] });
    try {
      await handOver();
    } catch (err) {
      if (err.name === "AbortError") return; // closed without choosing
      // The file took longer than a tap counts for: one more tap.
      say(t("js.sheet.ready"), { action: { label: t("common.save"), onClick: () => handOver().catch(() => {}) } });
    }
  }

  /* ---------- The window ---------- */
  let shown = null; // the window on screen

  function icon(name) {
    const use = doc.querySelector('use[href*="icons.svg"]');
    const sprite = use ? use.getAttribute("href").split("#")[0] : "/images/icons.svg?v=9";
    return `<svg class="sd-icon" width="22" height="22" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><use href="${sprite}#${name}"></use></svg>`;
  }

  function openWindow(link, name) {
    if (shown) shown.dialog.close();
    // Opened from a bhajan's "More": the sheet takes its place, and Back leads to the bhajan.
    const under = link.closest("dialog");
    if (under && under.open) under.close();

    const dialog = doc.createElement("dialog");
    dialog.className = "sd-reader sd-chrome";
    dialog.setAttribute("aria-labelledby", "sdReaderTitle");
    dialog.dataset.testid = "sheet-reader";
    dialog.innerHTML = `
      <div class="sd-reader__top">
        <button type="button" class="sd-reader__back" data-role="back" data-testid="sheet-back">${icon("chevron-left")}<span></span></button>
        <h2 class="sd-reader__title" id="sdReaderTitle" tabindex="-1" autofocus></h2>
        <button type="button" class="sd-icon-btn" data-role="save" hidden>${icon("download")}</button>
      </div>
      <div class="sd-reader__body" data-role="body" tabindex="0">
        <div class="sd-reader__note" data-role="note"><p role="status"></p><button type="button" class="sd-btn" data-role="again" hidden></button></div>
        <div class="sd-reader__pages" data-role="pages"></div>
      </div>
      <div class="sd-reader__sizes" data-role="sizes" hidden>
        <button type="button" data-role="smaller">${icon("minus")}</button>
        <button type="button" data-role="larger">${icon("plus")}</button>
      </div>`;
    const v = { dialog, href: link.href, name, file: null, stop: null, task: null, render: null, list: [], zoom: 1, turn: 0, tries: 0, timer: 0 };
    dialog.querySelectorAll("[data-role]").forEach((el) => (v[el.dataset.role] = el));
    v.back.lastElementChild.textContent = t("common.back");
    dialog.querySelector("h2").textContent = name.replace(/([-_ ]sheet[-_ ]music)?\.pdf$/i, "").replace(/_/g, " ");
    v.again.textContent = t("common.retry");
    v.save.setAttribute("aria-label", t("common.save"));
    v.smaller.setAttribute("aria-label", t("js.sheet.smaller"));
    v.larger.setAttribute("aria-label", t("js.sheet.larger"));

    v.back.addEventListener("click", () => dialog.close());
    v.again.addEventListener("click", () => load(v));
    v.save.addEventListener("click", () => save(v.file));
    v.larger.addEventListener("click", () => zoomTo(v, ZOOMS.find((z) => z > v.zoom + 0.01) || v.zoom));
    v.smaller.addEventListener("click", () => zoomTo(v, [...ZOOMS].reverse().find((z) => z < v.zoom - 0.01) || 1));
    watchFingers(v);
    dialog.addEventListener("close", () => {
      if (shown === v) shown = null;
      clearTimeout(v.timer);
      if (v.stop) v.stop.abort();
      if (v.render) v.render.cancel();
      if (v.task) v.task.destroy().catch(() => {});
      dialog.querySelectorAll("canvas").forEach(drop);
      dialog.remove();
    });

    shown = v;
    doc.body.appendChild(dialog);
    dialog.showModal();
    load(v);
  }

  function save(file) {
    if (apple && canHandOver(file)) {
      navigator.share({ files: [file] }).catch(() => {});
      return;
    }
    const link = doc.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }

  async function load(v) {
    const words = v.note.firstElementChild;
    v.note.hidden = false;
    v.again.hidden = true;
    words.textContent = t("js.sheet.opening");
    v.tries += 1;
    let timer;
    try {
      if (!v.file) {
        v.stop = new AbortController();
        v.file = await fetchFile(v.href, v.name, v.stop);
        if (shown !== v) return;
        // (In the app on an iPhone too old for the phone's list, a download would cover the app again.)
        v.save.hidden = navigator.standalone === true && !canHandOver(v.file);
      }
      const late = new Promise((_, no) => (timer = setTimeout(() => no(new Error("too slow")), PATIENCE)));
      await Promise.race([readFile(v), late]);
      v.note.hidden = true;
    } catch (_) {
      if (v.file) startAfresh();
      if (shown !== v) return;
      const cannot = v.file && navigator.onLine !== false && v.tries > 1;
      words.textContent = cannot && !v.save.hidden ? t("js.sheet.cannot") : t("js.sheet.failed");
      v.again.hidden = false;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------- The pages ---------- */
  let library = null;
  let misses = 0;
  function loadLibrary() {
    if (library) return library;
    const version = "?v=1" + (misses ? "&again=" + misses : "");
    library = import(LIBRARY + "pdf.min.mjs" + version).then((lib) => {
      if (!lib.getDocument) throw new Error("no reader"); // offline, the service worker answers with an empty script
      lib.GlobalWorkerOptions.workerSrc = LIBRARY + "pdf.worker.min.mjs" + version;
      return lib;
    });
    return library;
  }
  // A script that did not load is not asked for again under its address, and PDF.js gives its worker up for good after
  // one failure: the next try takes both anew.
  function startAfresh() {
    library = null;
    misses += 1;
  }

  async function readFile(v) {
    const lib = await loadLibrary();
    const data = await v.file.arrayBuffer();
    if (shown !== v) return;
    if (v.task) v.task.destroy().catch(() => {});
    v.pages.textContent = "";
    v.list = [];
    v.task = lib.getDocument({ data, isEvalSupported: false, useWasm: false, verbosity: 0 });
    const pdf = await v.task.promise;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const { width, height } = page.getViewport({ scale: 1 });
      const box = doc.createElement("div");
      box.className = "sd-reader__page";
      box.setAttribute("role", "img");
      box.setAttribute("aria-label", t("js.sheet.page", { n, total: pdf.numPages }));
      box.style.aspectRatio = `${width} / ${height}`;
      v.pages.appendChild(box);
      v.list.push({ page, box, width, height, scale: 0 });
    }
    v.zoom = 1;
    v.pages.style.width = "100%";
    v.smaller.disabled = true;
    await draw(v);
    v.sizes.hidden = false;
  }

  // A canvas keeps its memory until it is empty (iPhones allow all of a page's canvases only so much).
  function drop(canvas) {
    canvas.width = 0;
    canvas.height = 0;
    canvas.remove();
  }

  // Each page as sharp as its size on screen needs, the ones in view first. A newer call takes over from an older one.
  async function draw(v) {
    const turn = (v.turn += 1);
    if (v.render) v.render.cancel();
    const inView = (p) => {
      const r = p.box.getBoundingClientRect();
      return r.bottom > 0 && r.top < window.innerHeight ? 0 : 1;
    };
    for (const p of [...v.list].sort((a, b) => inView(a) - inView(b))) {
      const dots = p.box.clientWidth * Math.min(window.devicePixelRatio || 1, 3);
      const scale = Math.min(dots / p.width, Math.sqrt(MAX_PIXELS / (p.width * p.height)));
      if (scale <= p.scale * 1.02) continue;
      const viewport = p.page.getViewport({ scale });
      const canvas = doc.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      v.render = p.page.render({ canvas, viewport });
      try {
        await v.render.promise;
      } catch (err) {
        drop(canvas);
        if (turn !== v.turn || shown !== v) return;
        throw err;
      }
      if (turn !== v.turn || shown !== v) return drop(canvas);
      p.box.querySelectorAll("canvas").forEach(drop);
      p.box.appendChild(canvas);
      p.scale = scale;
    }
  }

  function drawSoon(v) {
    clearTimeout(v.timer);
    v.timer = setTimeout(() => draw(v).catch(() => {}), 180);
  }
  window.addEventListener("resize", () => shown && drawSoon(shown));

  /* ---------- Larger and smaller ---------- */
  // The point under the fingers (or the middle) stays where it is.
  function zoomTo(v, zoom, at) {
    const next = Math.max(1, Math.min(ZOOMS[ZOOMS.length - 1], zoom));
    const r = v.body.getBoundingClientRect();
    const x = at ? at.x - r.left : r.width / 2;
    const y = at ? at.y - r.top : r.height / 2;
    const by = next / v.zoom;
    const left = (v.body.scrollLeft + x) * by - x;
    const top = (v.body.scrollTop + y) * by - y;
    v.zoom = next;
    v.pages.style.width = next * 100 + "%";
    v.body.scrollLeft = left;
    v.body.scrollTop = top;
    v.smaller.disabled = next === 1;
    v.larger.disabled = next === ZOOMS[ZOOMS.length - 1];
    drawSoon(v);
  }

  // Two fingers make the page larger or smaller, a double tap switches between whole and enlarged; one finger scrolls,
  // as everywhere (touch-action in reader.css keeps the browser's own zoom out of it).
  function watchFingers(v) {
    const fingers = ({ touches: [a, b] }) => ({
      apart: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
      x: (a.clientX + b.clientX) / 2,
      y: (a.clientY + b.clientY) / 2
    });
    let pinch = null;
    const start = (e) => {
      pinch = e.touches.length === 2 && v.list.length ? { ...fingers(e), zoom: v.zoom } : null;
      if (pinch && e.cancelable) e.preventDefault();
    };
    v.body.addEventListener("touchstart", start, { passive: false });
    v.body.addEventListener("touchend", start, { passive: false });
    v.body.addEventListener("touchcancel", start, { passive: false });
    v.body.addEventListener(
      "touchmove",
      (e) => {
        if (!pinch || e.touches.length !== 2) return;
        if (e.cancelable) e.preventDefault();
        const now = fingers(e);
        v.body.scrollLeft += pinch.x - now.x;
        v.body.scrollTop += pinch.y - now.y;
        zoomTo(v, (pinch.zoom * now.apart) / pinch.apart, now);
        pinch.x = now.x;
        pinch.y = now.y;
      },
      { passive: false }
    );

    let last = null;
    v.pages.addEventListener("click", (e) => {
      const twice = last && e.timeStamp - last.timeStamp < 350 && Math.hypot(e.clientX - last.clientX, e.clientY - last.clientY) < 40;
      last = twice ? null : e;
      if (twice) zoomTo(v, v.zoom > 1.2 ? 1 : 2, { x: e.clientX, y: e.clientY });
    });
  }

  window.BPSheetReader = { open: openWindow, keep: keepFile };
})();
