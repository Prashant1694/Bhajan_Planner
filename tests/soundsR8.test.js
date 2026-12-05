// The app's sounds, remade on 2026-12-02 (the user: "a real piano or a real soft harmonium which sounds sweet" for the
// raag's keyboard; "the C# tanpura looping clips, and all the tanpura scale tones don't sound the same ... fix the
// whole tanpura if you can find better premium tanpura sounds"). Checked from the files themselves:
// - the piano (public/audio/piano): a Kawai grand's soft notes (VCSL, public domain), every second key from middle C
//   to C6, each in tune to a few cents, all at one loudness;
// - the tanpura (public/audio/tanpura2): acoustic tanpuras (Sankalp Gulati, CC0 and CC BY 4.0), twelve keys with Sa in
//   octave 3, in pa and ma tunings, each a seamless loop, in tune, at one loudness, never clipping;
// and the page, the tanpura's script, the service worker and the credits that go with them.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const NAMES = ["c", "cs", "d", "ds", "e", "f", "fs", "g", "gs", "a", "as", "b"];

// A 16-bit PCM WAV: its rate, channels and samples (-1..1).
function wav(rel) {
  const b = fs.readFileSync(path.join(ROOT, rel));
  assert.equal(b.toString("ascii", 0, 4), "RIFF", rel);
  assert.equal(b.toString("ascii", 8, 12), "WAVE", rel);
  let at = 12;
  let fmt = null;
  while (at + 8 <= b.length) {
    const id = b.toString("ascii", at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === "fmt ") fmt = { format: b.readUInt16LE(at + 8), channels: b.readUInt16LE(at + 10), rate: b.readUInt32LE(at + 12), bits: b.readUInt16LE(at + 22) };
    if (id === "data") {
      const n = size / 2;
      const x = new Float64Array(n);
      for (let i = 0; i < n; i++) x[i] = b.readInt16LE(at + 8 + i * 2) / 32768;
      return { ...fmt, x };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(rel + ": no data");
}

// The power at one frequency (a Hann window, then Goertzel).
function power(x, rate, f, from, n) {
  const c = 2 * Math.cos((2 * Math.PI * f) / rate);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    const s = x[from + i] * w + c * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

// Where, within +-30 cents of f, the partial is strongest (cents).
function centsOff(x, rate, f, from, n) {
  let best = 0;
  let top = -1;
  for (let c = -30; c <= 30; c += 1) {
    const p = power(x, rate, f * 2 ** (c / 1200), from, n);
    if (p > top) {
      top = p;
      best = c;
    }
  }
  return best;
}

const rmsDb = (x, from = 0, to = x.length) => {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return 10 * Math.log10(s / (to - from));
};
const peakDb = (x) => 20 * Math.log10(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0));
const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);

test("the piano: thirteen soft notes of a grand, every second key from middle C to C6, in tune, at one loudness", () => {
  const files = fs.readdirSync(path.join(ROOT, "public/audio/piano")).sort();
  const want = [60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80, 82, 84].map((m) => NAMES[m % 12] + (Math.floor(m / 12) - 1) + ".wav");
  assert.deepEqual(files, [...want].sort());
  for (const midi of [60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80, 82, 84]) {
    const rel = "public/audio/piano/" + NAMES[midi % 12] + (Math.floor(midi / 12) - 1) + ".wav";
    const w = wav(rel);
    assert.deepEqual([w.format, w.channels, w.rate, w.bits], [1, 1, 24000, 16], rel);
    assert.ok(Math.abs(w.x.length / w.rate - 2) < 0.05, rel + ": 2 s");
    const from = Math.round(w.rate * 0.05);
    const n = Math.round(w.rate * 0.6);
    assert.ok(Math.abs(centsOff(w.x, w.rate, hz(midi), from, n)) <= 4, rel + ": in tune");
    assert.ok(power(w.x, w.rate, hz(midi), from, n) > 100 * power(w.x, w.rate, hz(midi) / 2, from, n), rel + ": no lower note (the right octave)");
    assert.ok(Math.abs(rmsDb(w.x, 0, w.rate / 2) + 20) < 0.5, rel + ": -20 dBFS over its first half second");
    assert.ok(peakDb(w.x) <= -1, rel + ": never clips");
  }
});

test("the tanpura: twelve keys in pa and ma, Sa in octave 3, each a seamless loop, in tune, at one loudness, never clipping", () => {
  assert.ok(!fs.existsSync(path.join(ROOT, "public/audio/tanpura")), "the old loops are gone");
  const files = fs.readdirSync(path.join(ROOT, "public/audio/tanpura2")).sort();
  assert.deepEqual(files, [...NAMES.map((n) => n + ".wav"), ...NAMES.map((n) => "m" + n + ".wav")].sort());
  NAMES.forEach((name, k) => {
    for (const file of [name, "m" + name]) {
      const rel = "public/audio/tanpura2/" + file + ".wav";
      const w = wav(rel);
      assert.deepEqual([w.format, w.channels, w.rate, w.bits], [1, 1, 22050, 16], rel);
      const seconds = w.x.length / w.rate;
      assert.ok(seconds >= 5.5 && seconds <= 16, rel + ": two cycles of the strings (" + seconds.toFixed(1) + " s)");
      assert.ok(Math.abs(rmsDb(w.x) + 17) < 0.3, rel + ": -17 dBFS, like every other key");
      assert.ok(peakDb(w.x) <= -1, rel + ": never clips");
      // Seamless: the step from the last sample to the first is an ordinary step.
      const steps = [];
      for (let i = 1; i < w.x.length; i++) steps.push(Math.abs(w.x[i] - w.x[i - 1]));
      steps.sort((a, b) => a - b);
      const typical = steps[steps.length >> 1];
      assert.ok(Math.abs(w.x[w.x.length - 1] - w.x[0]) <= 3 * typical + 1e-4, rel + ": the loop joins without a click");
      // Sa (130.81 Hz x 2^(k/12)) in tune over the whole loop (a string just plucked starts a few cents sharp and
      // settles; the loop is what plays).
      const sa = 130.8128 * 2 ** (k / 12);
      assert.ok(Math.abs(centsOff(w.x, w.rate, sa, 0, w.x.length)) <= 3, rel + ": Sa in tune");
    }
  });
});

test("the page and the tanpura's script use them; offline too; the credits say whose they are", () => {
  const page = read("public/js/bhajan-page.js");
  assert.match(page, /const PIANO = \[60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80, 82, 84\];/);
  assert.match(page, /fetch\("\/audio\/piano\/" \+ pianoFile\(midi\) \+ "\.wav"\)/);
  assert.ok(!/createOscillator/.test(page), "no synthesised tone");
  // Every key of the keyboard (C4 to B5) plays a recorded note at most a semitone up.
  const notes = [60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80, 82, 84];
  for (let midi = 60; midi <= 83; midi++) {
    const base = notes.filter((m) => m <= midi).pop();
    assert.ok(midi - base >= 0 && midi - base <= 1, String(midi));
  }
  const tanpura = read("public/js/tanpura.js");
  assert.equal((tanpura.match(/"\/audio\/tanpura2\/" \+ filename \+ "\.wav"/g) || []).length, 2);
  assert.ok(!tanpura.includes("createSeamlessLoopBuffer"), "the loops play as they are (no crossfade cutting the cycle)");
  assert.ok(!tanpura.includes('"/audio/tanpura/"'));
  const sw = read("public/sw.js");
  assert.match(sw, /if \(url\.pathname\.startsWith\("\/audio\/tanpura2\/"\) \|\| url\.pathname\.startsWith\("\/audio\/piano\/"\)\) \{/);
  // The words are in the language files (about.sounds.*), the links in the page.
  const about = read("views/about.ejs");
  const en = JSON.parse(read("locales/en.json"));
  assert.match(about, /data-testid="about-sounds"/);
  assert.match(en["about.sounds.tanpura"], /The tanpura is acoustic tanpuras recorded by Sankalp Gulati/);
  assert.match(about, /ccby: "https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/"/);
  assert.match(en["about.sounds.changed"], /Changed for the app: cut into seamless loops of two cycles, tuned to each of the twelve keys,/);
  assert.match(en["about.sounds.piano"], /Kawai grand from the \[Versilian Community Sample Library\]\(vcsl\)/);
  assert.match(about, /vcsl: "https:\/\/github\.com\/sgossner\/VCSL"/);
  assert.match(read("LICENSE"), /the recordings of the tanpura and the piano, which belong to their makers/);
});
