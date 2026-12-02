// Redesign R7: after the user's review of the new look on a phone (2026-12-01).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("R7.4: the installed app opens on the launch screen, kept by the service worker, with no inline script", () => {
  const html = read("public/launch.html");
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/, "no inline script");
  assert.doesNotMatch(html, /\son[a-z]+=|\sstyle="/, "no inline handlers or styles");
  // The loading veil's look, always on (public/css/sandhya/veil.css).
  assert.match(html, /<body class="sd-launch">\s*<main class="sd-veil sd-veil--page is-on" aria-busy="true">/);
  assert.match(html, /<div class="sd-veil__mark" role="img" aria-label="Bhajan Planner is opening">/);
  assert.match(html, /<link rel="stylesheet" href="\/css\/sandhya\/veil\.css\?v=\d+">/);

  // Every file it links is in the precache list at the same version, so it shows at once, offline too.
  const sw = read("public/sw.js");
  const links = [...html.matchAll(/(?:href|src)="(\/[^"]+\?v=[^"]+)"/g)].map((m) => m[1]);
  assert.ok(links.length >= 5, links.join(" "));
  for (const link of links) assert.ok(sw.includes(`"${link}",`), `${link} is precached`);
  assert.ok(sw.includes('  "/launch.html",'), "the launch screen is precached");
  assert.match(sw, /request\.mode === "navigate" && url\.pathname === "\/launch\.html"\) \{\s*event\.respondWith\(caches\.match\("\/launch\.html"\)/);
  // ... and the layouts link the same versions of the shared files.
  const shell = read("views/app-shell.ejs");
  for (const link of links.filter((l) => /tokens|fonts|theme-init/.test(l))) assert.ok(shell.includes(link), `${link} as in the app`);

  for (const file of ["public/manifest.json", "public/manifest.dev.json"]) {
    const m = JSON.parse(read(file));
    assert.equal(m.start_url, "/launch.html", file);
    assert.match(m.id, /^bhajan-planner-(dev-)?ssso-gn$/, "the app keeps its identity (an id, so a new start_url is the same app)");
    for (const s of m.shortcuts) assert.match(s.url, /^\/launch\.html\?to=\/[a-z-]+$/, `${file}: ${s.url}`);
  }
});

test("R7.4: the launch screen goes on to a page of this app only, after its first frame, without a Back entry", () => {
  const src = read("public/js/launch.js");
  let cookie = "";
  const go = (search, pathname = "/launch.html") => {
    let replaced = null;
    let frame = null;
    let mark = null;
    cookie = "";
    const sandbox = {
      URLSearchParams,
      document: {
        set cookie(v) {
          cookie = v;
        }
      },
      window: {
        location: { pathname, search, replace: (u) => (replaced = u) },
        requestAnimationFrame: (fn) => (frame = fn),
        setTimeout: (fn) => fn(),
        sessionStorage: { setItem: (k, v) => (mark = [k, JSON.parse(v)]) }
      }
    };
    vm.runInNewContext(src, sandbox);
    assert.equal(replaced, null, "nothing before the first frame");
    frame();
    assert.match(cookie, /^bp_launch=1; Max-Age=15; Path=\/; SameSite=Lax$/, "the hand-off is marked for the service worker");
    // ... and for the page it goes to, which opens with the same view and fades it into itself.
    assert.equal(mark && mark[0], "bp_veil");
    assert.ok(Math.abs(mark[1].at - Date.now()) < 5000, "the moment it left");
    return replaced;
  };
  assert.equal(go(""), "/");
  assert.equal(go("?to=/master-bank"), "/master-bank");
  assert.equal(go("?to=/plan-view?date=2026-12-03"), "/plan-view?date=2026-12-03");
  assert.equal(go("?to=//elsewhere.example"), "/", "never another site");
  assert.equal(go("?to=https://elsewhere.example/"), "/");
  assert.equal(go("?to=/\\elsewhere.example"), "/");
  assert.equal(go("?to=javascript:alert(1)"), "/");
  // Served in place of Home (installed apps that still open "/"): on to the same address.
  assert.equal(go("", "/"), "/");
  assert.equal(go("?source=pwa", "/"), "/?source=pwa");
  // The service worker shows it in place of Home unless that cookie says it is the hand-off; never a loop.
  const sw = read("public/sw.js");
  assert.match(sw, /url\.pathname === "\/" && self\.cookieStore\) \{/);
  assert.match(sw, /handedOff = Boolean\(\(await self\.cookieStore\.get\("bp_launch"\)\) \|\| \(await self\.cookieStore\.get\("bp_launch_off"\)\)\);/);
  assert.match(sw, /if \(!handedOff\) \{\s*const screen = await caches\.match\("\/launch\.html"\);/);
});

test("R7.4: the old splash is gone (photo, quote, timer), and nothing loads it", () => {
  for (const gone of ["views/partials/loading.ejs", "public/css/loading.css", "public/js/loading.js", "public/js/loading-init.js", "public/images/loading/image_1_bg.png"]) {
    assert.equal(fs.existsSync(path.join(ROOT, gone)), false, `${gone} is gone`);
  }
  const main = read("views/layouts/main.ejs");
  assert.doesNotMatch(main, /showLoader|loading\.css|loading\.js|partials\/loading/);
  assert.doesNotMatch(read("public/sw.js"), /\/css\/loading\.css|\/js\/loading\.js/);
  for (const file of fs.readdirSync(path.join(ROOT, "controllers"))) {
    assert.doesNotMatch(read(path.join("controllers", file)), /showLoader/, file);
  }
  // The launch screen (now the loading veil's look) moves only transform and opacity, and stands still with reduced
  // motion; its own sheet went into veil.css (R7.8).
  assert.equal(fs.existsSync(path.join(ROOT, "public/css/sandhya/launch.css")), false);
  const css = read("public/css/sandhya/veil.css");
  for (const m of css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g)) {
    for (const prop of m[1].matchAll(/^\s+([a-z-]+):/gm)) assert.ok(["transform", "opacity"].includes(prop[1]), `animates ${prop[1]}`);
  }
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.sd-veil__halo,[\s\S]*?animation: none !important;/);
});

// R7.5: on a phone the tanpura sounds through an <audio> element (a WAV of its loop, half a minute), so the lock
// screen shows it; computers keep Web Audio. A browser stand-in: two elements, a decoder, the lock screen's session.
function tanpuraOnAPhone({ playFails = false } = {}) {
  const handlers = {};
  const session = { metadata: null, playbackState: "none", setActionHandler: (name, fn) => (handlers[name] = fn) };
  const players = [];
  const blobs = new Map();
  const fetched = [];
  class FakeAudio {
    constructor() {
      this.paused = true;
      this.volume = 1;
      this.src = "";
      this.listeners = {};
      players.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    }
    play() {
      if (playFails && /^blob:wav/.test(this.src)) return Promise.reject(new Error("NotAllowedError"));
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      for (const fn of this.listeners.pause || []) fn({ target: this });
    }
  }
  const buffer = (ch, length, rate) => {
    const data = Array.from({ length: ch }, () => new Float32Array(length).fill(0.25));
    return { numberOfChannels: ch, length, sampleRate: rate, duration: length / rate, getChannelData: (c) => data[c] };
  };
  class FakeOffline {
    createBuffer(ch, length, rate) {
      return buffer(ch, length, rate);
    }
    decodeAudioData(raw, ok) {
      const b = buffer(1, Math.round(24000 * 4.2), 24000);
      ok(b);
      return Promise.resolve(b);
    }
  }
  let n = 0;
  const sandbox = {
    console: { warn() {}, error() {}, log() {} },
    navigator: { mediaSession: session },
    localStorage: { getItem: (k) => (k === "bp_tanpura_element" ? "1" : null), setItem: () => {} },
    document: { readyState: "complete", querySelectorAll: () => [], querySelector: () => null, getElementById: () => null, addEventListener: () => {} },
    CustomEvent: function (type, init) {
      this.type = type;
      this.detail = init && init.detail;
    },
    Audio: FakeAudio,
    Blob,
    URL: {
      createObjectURL: (blob) => {
        const url = (blob.size > 200000 ? "blob:wav" : "blob:silent") + ++n;
        blobs.set(url, blob);
        return url;
      },
      revokeObjectURL: () => {}
    },
    fetch: (url) => {
      fetched.push(url);
      return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: {
      dispatchEvent: () => {},
      MediaMetadata: function (meta) {
        Object.assign(this, meta);
      },
      OfflineAudioContext: FakeOffline
    }
  };
  sandbox.window.URL = sandbox.URL;
  vm.runInNewContext(read("public/js/tanpura.js"), sandbox);
  return { t: sandbox.window.BhajanTanpura, handlers, session, players, blobs, fetched };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("R7.5: on a phone the tanpura plays through an element, half a minute of its loop, with the lock screen's controls", async () => {
  const { t, handlers, session, players, blobs, fetched } = tanpuraOnAPhone();
  assert.equal(t.playsThrough(), "element");
  await t.start();
  assert.equal(t.getState().isPlaying, true);
  const live = players.find((p) => !p.paused);
  assert.ok(live, "an element sounds");
  assert.match(live.src, /^blob:wav/);
  assert.ok(fetched.includes("/audio/tanpura2/cs.wav"), "the recorded strings for C#");
  const wav = blobs.get(live.src);
  const seconds = (wav.size - 44) / 2 / 24000;
  assert.ok(seconds >= 30, `the WAV lasts ${seconds.toFixed(1)} s: more than a phone's five-second short sound`);
  assert.equal(live.loop, true);
  assert.equal(session.metadata.title, "Tanpura · Sa = C#");
  assert.equal(session.playbackState, "playing");
  assert.deepEqual(Object.keys(handlers).sort(), ["nexttrack", "pause", "play", "previoustrack", "stop"]);

  // The track buttons move a half step: the other element takes over, crossfading.
  handlers.nexttrack();
  // The crossfade takes the change-over time (1.3 s): wait for it, however busy the machine.
  const crossed = () => live.paused && players.some((p) => p !== live && !p.paused);
  for (let i = 0; i < 80 && !crossed(); i++) await wait(100);
  assert.ok(fetched.includes("/audio/tanpura2/d.wav"));
  const now = players.filter((p) => !p.paused);
  assert.equal(now.length, 1, "one element after the crossfade");
  assert.notEqual(now[0], live);
  assert.equal(session.metadata.title, "Tanpura · Sa = D");

  handlers.pause();
  await wait(600);
  assert.equal(t.getState().isPlaying, false);
  assert.ok(players.every((p) => p.paused), "both elements quiet");
  assert.equal(session.playbackState, "paused");
});

test("R7.5: a pause by the phone itself (a call) shows as paused; an element that cannot play falls back to Web Audio", async () => {
  const phone = tanpuraOnAPhone();
  await phone.t.start();
  const live = phone.players.find((p) => !p.paused);
  live.pause(); // not the tanpura's own button: the phone took the sound
  assert.equal(phone.t.getState().isPlaying, false);

  const stuck = tanpuraOnAPhone({ playFails: true });
  await stuck.t.start();
  assert.equal(stuck.t.playsThrough(), "webaudio", "Web Audio from then on");
});

test("R7.6: the studio's finishing row guides through Verify, Mix, Render, Preview, Upload and presses nothing", () => {
  const view = read("views/admin-live-stream.ejs");
  const at = view.indexOf('<ol class="ls-finish-row" id="lsFinishRow">');
  assert.ok(at > view.indexOf('id="lsDawMasterExportDockWrap"'), "in the DAW's master export dock");
  const steps = [...view.slice(at, view.indexOf("</ol>", at)).matchAll(/data-finish-step="([a-z]+)"><span class="ls-finish-num" aria-hidden="true">(\d)<\/span><span class="ls-finish-name">([A-Za-z]+)<\/span>/g)];
  assert.deepEqual(steps.map((m) => m[3]), ["Verify", "Mix", "Render", "Preview", "Upload"]);
  assert.match(view, /<nav class="ls-finish" aria-label="Finishing the session">/);
  assert.match(view, /<p class="ls-finish-armed" id="lsFinishArmed" aria-live="polite"><\/p>/);
  assert.match(view, /<script src="\/js\/live-stream-finish-row\.js\?v=\d+"><\/script>/);

  // A guide only: the two taps it makes are on tabs (the console, then its R2 panel); never Upload or any step's own
  // control, and no network.
  const src = read("public/js/live-stream-finish-row.js");
  const clicks = [...src.matchAll(/(\w+)\.click\(\)/g)].map((m) => m[1]);
  assert.deepEqual(clicks, ["live", "r2"]);
  assert.match(src, /var live = \$\("lsTabLiveBtn"\);/);
  assert.match(src, /var r2 = document\.querySelector\('\[data-rec-tab-btn="r2"\]'\);/);
  assert.doesNotMatch(src, /fetch\(|XMLHttpRequest|sendBeacon|dispatchEvent|\.onclick|publish\(/);
  // The studio tells it when the final mix has gone up, after its own success steps.
  const studio = read("public/js/live-stream-studio.js");
  assert.match(studio, /markExportedClean\(\);\s*\}\s*\/\/[^\n]*\n\s*window\.dispatchEvent\(new CustomEvent\("ls:final-mix-published"\)\);/);
  assert.doesNotMatch(read("public/css/live-stream-studio.css"), /!important/);
});

// R7.8 (the user, 2026-12-01): the launch screen's animation whenever a page takes time to load, coming and going with
// it, and fading out into the page.
test("R7.8: the loading veil is the first thing in every page, with the launch screen's look, kept for offline", () => {
  const partial = read("views/partials/veil.ejs");
  const markup = partial.replace(/<%[\s\S]*?%>/g, "");
  assert.doesNotMatch(markup, /\son[a-z]+=|\sstyle="/, "no inline handlers or styles");
  assert.match(markup, /<div class="sd-veil sd-veil--page" id="sdVeil" data-testid="veil" aria-hidden="true">/, "decorative");
  // The same parts, in the same order, as the launch screen: a page that opens with it on looks the same.
  const parts = (html) => [...html.matchAll(/class="(sd-veil__[a-z]+)"/g)].map((m) => m[1]).join(" ");
  assert.equal(parts(markup), parts(read("public/launch.html")));
  assert.equal(parts(markup), "sd-veil__stage sd-veil__mark sd-veil__glow sd-veil__halo sd-veil__disc sd-veil__om sd-veil__name");

  for (const [file, first] of [
    ["views/app-shell.ejs", /<body class="shell-body">\s*<%- include\('partials\/veil'\) %>/],
    ["views/layouts/main.ejs", /<body class="[^"]*">\s*<% if \(!isEmbed\) \{ %><%- include\('\.\.\/partials\/veil'\) %><% \} %>/],
    ["views/layouts/sandhya.ejs", /<body class="sd-root">\s*<%- include\('\.\.\/partials\/veil'\) %>/]
  ]) {
    const view = read(file);
    assert.match(view, first, file + ": first in the page");
    assert.match(view, /<link rel="stylesheet" href="\/css\/sandhya\/veil\.css\?v=1">/, file);
    assert.match(view, /<script src="\/js\/ui\/veil\.js\?v=1"( defer)?><\/script>/, file);
  }
  const shell = read("views/app-shell.ejs");
  assert.ok(shell.indexOf('<script src="/js/ui/veil.js') < shell.indexOf('<script src="/js/app-shell-router.js'), "before the router, which uses it");
  const sw = read("public/sw.js");
  for (const asset of ['"/css/sandhya/veil.css?v=1",', '"/js/ui/veil.js?v=1",']) assert.ok(sw.includes(asset), asset);
  assert.doesNotMatch(sw, /launch\.css/);

  // Over everything when it covers the screen; under the app bar and the tab bar when it covers the page area.
  const css = read("public/css/sandhya/veil.css").replace(/\r\n/g, "\n");
  assert.match(css, /\.sd-veil \{\n  --sd-veil-in: 260ms;\n  --sd-veil-out: 480ms;\n  position: fixed;\n  inset: 0;\n  z-index: var\(--sd-z-overlay\);/);
  assert.match(css, /\.sd-veil--scoped \{\n  position: absolute;\n  z-index: var\(--sd-z-raised\);/);
  assert.match(css, /html\.sd-veil-incoming \.sd-veil--page \{\n  opacity: 1;\n  visibility: visible;\n  pointer-events: auto;\n  transition: none;/, "on from the first paint");
  assert.match(css, /\.sd-veil\.is-leaving \.sd-veil__stage \{\n  transform: scale\(1\.06\);\n  filter: blur\(3px\);/, "it softens into the page");
  // The fade out in the script is the sheet's.
  assert.match(read("public/js/ui/veil.js").replace(/\r\n/g, "\n"), /var FADE_OUT = 480; \/\/ ms: --sd-veil-out in veil\.css/);
});

test("R7.8: a page opens with the veil only when the one before showed it, and only once", () => {
  const { veilIncoming } = require("../public/js/ui/theme-init.js");
  const store = (value) => {
    const data = new Map(value === undefined ? [] : [["bp_veil", value]]);
    return { getItem: (k) => (data.has(k) ? data.get(k) : null), removeItem: (k) => data.delete(k), data };
  };
  const now = Date.UTC(2026, 11, 1, 12);
  const fresh = store(JSON.stringify({ at: now - 900 }));
  assert.equal(veilIncoming(fresh, now), true, "the page left a moment ago showed it");
  assert.equal(fresh.data.has("bp_veil"), false, "used once");
  assert.equal(veilIncoming(fresh, now), false, "the next page opens as usual");
  const stale = store(JSON.stringify({ at: now - 60000 }));
  assert.equal(veilIncoming(stale, now), false, "a mark from a page that never came");
  assert.equal(stale.data.has("bp_veil"), false);
  assert.equal(veilIncoming(store("not json"), now), false);
  assert.equal(veilIncoming(store(JSON.stringify({ at: now + 5000 })), now), false, "not from the future");
  assert.equal(veilIncoming(store(), now), false);
  assert.equal(veilIncoming(null, now), false, "storage blocked");
  // Before the first paint: in the head script, on <html>.
  assert.match(read("public/js/ui/theme-init.js"), /if \(veilIncoming\(session, Date\.now\(\)\)\) html\.classList\.add\("sd-veil-incoming"\);/);
});

test("R7.8: the app shell brings each page under the veil, and sends a whole page off with it", () => {
  const router = read("public/js/app-shell-router.js").replace(/\r\n/g, "\n");
  assert.match(router, /const veil = veilBegin\(getDetailSheetEl\(\)\);\n\s+try \{/, "a page in the detail sheet");
  assert.match(router, /const veil = veilBegin\(document\.getElementById\("shellViewport"\)\);\n\s+try \{/, "a tab's page");
  assert.equal((router.match(/\} finally \{\n\s+veilEnd\(veil\);\n\s+\}/g) || []).length, 2, "it goes whatever happens (in, failed, overtaken)");
  assert.match(router, /if \(window\.BPVeil\) window\.BPVeil\.leave\(\);\n\s+window\.location\.href = normUrl;/, "a whole page");
  // Downloads and other sites never show it; a page brought back by Back takes it away.
  const veil = read("public/js/ui/veil.js").replace(/\r\n/g, "\n");
  assert.match(veil, /function leavesApp\(url\) \{/);
  assert.match(veil, /window\.addEventListener\("pageshow", function \(e\) \{\n\s+if \(e\.persisted\) stay\(\);/);
  assert.match(veil, /var SHOW_AFTER = 400;/);
  assert.match(veil, /var MIN_SHOWN = 550;/);
});

// The user (2026-12-01): on the admin sign-in at night, Google's button sat in a white box. Its frame keeps the light
// colour scheme (no white canvas), and the button is Google's dark one by night and light one by day, redrawn when the
// theme turns.
test("Google's sign-in button matches the page: no white box, dark by night, light by day", () => {
  assert.match(read("public/css/sandhya/pages/singer.css").replace(/\r\n/g, "\n"), /\.sd-auth__google \{\n  display: flex;\n  justify-content: center;\n  min-height: 44px;\n  color-scheme: light;\n\}/);
  for (const [file, id, text] of [
    ["public/js/admin-login.js", "adminGoogleButton", "signin_with"],
    ["public/js/password-recovery.js", "recoveryGoogleButton", "continue_with"]
  ]) {
    let theme = "dark";
    const drawn = [];
    const listeners = {};
    const place = { clientWidth: 312, textContent: "", hidden: false, getAttribute: (n) => (n === "data-client-id" ? "client-1" : null) };
    const document = {
      readyState: "complete",
      documentElement: { getAttribute: (n) => (n === "data-theme" ? theme : null) },
      getElementById: (i) => (i === id ? place : null),
      querySelector: () => null,
      addEventListener: () => {}
    };
    const window = {
      document,
      location: {},
      addEventListener: (type, fn) => (listeners[type] = listeners[type] || []).push(fn),
      google: { accounts: { id: { initialize: () => {}, renderButton: (el, options) => drawn.push({ el, options }) } } }
    };
    vm.runInNewContext(read(file), { window, document, console });
    assert.equal(drawn.length, 1, file + ": drawn once");
    assert.deepEqual(drawn[0].options, { type: "standard", theme: "filled_black", size: "large", text, shape: "pill", width: 312 }, file + ": by night");
    theme = "light";
    for (const fn of listeners["bp:themechange"] || []) fn();
    assert.equal(drawn.length, 2, file + ": drawn again at sunrise");
    assert.equal(drawn[1].options.theme, "outline", file + ": by day");
    for (const fn of listeners["bp:themechange"] || []) fn();
    assert.equal(drawn.length, 2, file + ": not again while the theme stays");
  }
});
