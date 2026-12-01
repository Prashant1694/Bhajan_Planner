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
  assert.match(html, /<div class="sd-launch__mark" role="img" aria-label="Bhajan Planner is opening">/);
  assert.match(html, /<main class="sd-launch__stage" aria-busy="true">/);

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
        setTimeout: (fn) => fn()
      }
    };
    vm.runInNewContext(src, sandbox);
    assert.equal(replaced, null, "nothing before the first frame");
    frame();
    assert.match(cookie, /^bp_launch=1; Max-Age=15; Path=\/; SameSite=Lax$/, "the hand-off is marked for the service worker");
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
  // The launch screen moves only transform and opacity, and stands still with reduced motion.
  const css = read("public/css/sandhya/launch.css");
  for (const m of css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g)) {
    for (const prop of m[1].matchAll(/^\s+([a-z-]+):/gm)) assert.ok(["transform", "opacity"].includes(prop[1]), `animates ${prop[1]}`);
  }
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.sd-launch__halo,[\s\S]*?animation: none !important;/);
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
  assert.ok(fetched.includes("/audio/tanpura/cs.wav"), "the recorded strings for C#");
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
  assert.ok(fetched.includes("/audio/tanpura/d.wav"));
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
