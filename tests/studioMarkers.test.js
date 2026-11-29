// Phase 8: bhajan markers suggested from the gaps in the instruments channel and checked before publishing
// (public/js/live-stream-markers.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../public/js/live-stream-markers");

const SR = 8000; // the method does not depend on the rate; a low one keeps the test fast

// A session: optional lead-in, bhajans of the given lengths separated by gaps. In a gap the instruments are
// near silent while someone may speak on the vocal mic; `tuning` puts a short harmonium burst into a gap.
function session({ leadIn = 20, bhajans, gaps, tuningInGap = -1, quietDipAt = null }) {
  const total = leadIn + bhajans.reduce((a, b) => a + b, 0) + gaps.reduce((a, b) => a + b, 0) + 5;
  const n = Math.round(total * SR);
  const ch1 = new Float32Array(n);
  const ch2 = new Float32Array(n);
  let x = 12345;
  const rnd = () => ((x = (x * 1103515245 + 12345) >>> 0) / 4294967296) - 0.5;
  for (let i = 0; i < n; i++) {
    ch2[i] = 0.0003 * rnd(); // -70 dB floor
    ch1[i] = 0.0003 * rnd();
  }
  const starts = [];
  let t = leadIn;
  bhajans.forEach((len, b) => {
    starts.push(t);
    for (let i = Math.round(t * SR); i < Math.round((t + len) * SR); i++) {
      const sec = i / SR;
      const swell = 0.6 + 0.4 * Math.sin(sec / 7);
      let amp = 0.1 * swell;
      if (quietDipAt != null && b === 1 && sec > t + quietDipAt && sec < t + quietDipAt + 2) amp *= 0.18; // -15 dB for 2 s
      ch2[i] += amp * (Math.sin(2 * Math.PI * 220 * sec) + 0.5 * rnd());
      ch1[i] += 0.08 * swell * Math.sin(2 * Math.PI * 330 * sec);
    }
    t += len;
    if (b < gaps.length) {
      const g0 = t;
      for (let i = Math.round(g0 * SR); i < Math.round((g0 + gaps[b]) * SR); i++) {
        const sec = i / SR;
        if (Math.floor(sec * 2) % 3 !== 0) ch1[i] += 0.05 * Math.sin(2 * Math.PI * 180 * sec); // an announcement
      }
      if (b === tuningInGap) {
        const mid = g0 + gaps[b] / 2 - 5;
        for (let i = Math.round(mid * SR); i < Math.round((mid + 10) * SR); i++) ch2[i] += 0.08 * Math.sin(2 * Math.PI * 261 * (i / SR));
      }
      t += gaps[b];
    }
  });
  return { ch1, ch2, starts, ends: starts.map((s, i) => s + bhajans[i]), durationSec: n / SR };
}

const PLAN = [
  { id: 11, title: "Ganesha Sharanam", singer_name: "A" },
  { id: 12, title: "Govinda Hare", singer_name: "B" },
  { id: 13, title: "Om Namah Shivaya", singer_name: "C" },
  { id: 14, title: "Sri Rama Jaya Rama", singer_name: "D", deity: "Rama" },
  { id: 15, title: "Hari Om", singer_name: "E" }
];

test("suggested markers land on the bhajan starts and follow the plan", () => {
  const s = session({ bhajans: [180, 240, 150, 200, 210], gaps: [8, 15, 6, 25], tuningInGap: 3, quietDipAt: 60 });
  const res = M.suggestMarkers({ instruments: s.ch2, vocals: s.ch1, sampleRate: SR, durationSec: s.durationSec, plan: PLAN });
  assert.equal(res.markers.length, 5);
  assert.equal(res.mergedSegments, 1, "the tuning burst joined a bhajan instead of becoming one");
  res.markers.forEach((m, i) => {
    assert.ok(Math.abs(m.start_seconds - (s.starts[i] - 0.5)) <= 1, `start ${i}: ${m.start_seconds} vs ${s.starts[i]}`);
    assert.equal(m.submission_id, PLAN[i].id);
    assert.equal(m.bhajan_title, PLAN[i].title);
    assert.equal(m.suggested, true);
    assert.ok(m.end_seconds > m.start_seconds);
  });
  // The end of a bhajan is where its music stops, not the next start (the announcement is left out)...
  assert.ok(Math.abs(res.markers[0].end_seconds - (s.ends[0] + 0.5)) <= 1);
  // ...except where the tuning burst was joined to the bhajan before it.
  assert.ok(res.markers[3].end_seconds > s.ends[3] + 5);
  assert.equal(res.markers[3].deity, "Rama");
  assert.ok(res.markers[1].confidence > 0.5);
  assert.deepEqual(res.unassignedPlan, []);
});

test("more music than planned bhajans joins across the weakest gap; fewer leaves plan entries unassigned", () => {
  const s = session({ bhajans: [180, 240, 150, 200, 210], gaps: [8, 15, 4, 25] });
  const four = M.suggestMarkers({ instruments: s.ch2, sampleRate: SR, durationSec: s.durationSec, plan: PLAN.slice(0, 4) });
  assert.equal(four.markers.length, 4);
  assert.ok(Math.abs(four.markers[2].start_seconds - (s.starts[2] - 0.5)) <= 1);
  assert.ok(Math.abs(four.markers[3].start_seconds - (s.starts[4] - 0.5)) <= 1, "the 4 s gap was the weakest");
  const six = M.suggestMarkers({ instruments: s.ch2, sampleRate: SR, durationSec: s.durationSec, plan: PLAN.concat([{ id: 16, title: "Extra" }]) });
  assert.equal(six.markers.length, 5);
  assert.deepEqual(six.unassignedPlan.map((p) => p.id), [16]);
  const noPlan = M.suggestMarkers({ instruments: s.ch2, sampleRate: SR, durationSec: s.durationSec });
  assert.deepEqual(noPlan.markers.map((m) => m.bhajan_title), ["Bhajan 1", "Bhajan 2", "Bhajan 3", "Bhajan 4", "Bhajan 5"]);
  // Only a vocal channel: it is used instead.
  const vocalsOnly = M.suggestMarkers({ instruments: null, vocals: s.ch2, sampleRate: SR, durationSec: s.durationSec, plan: PLAN });
  assert.equal(vocalsOnly.markers.length, 5);
  assert.deepEqual(M.suggestMarkers({ sampleRate: SR, plan: PLAN }).markers, []);
});

test("level envelope and gap finder", () => {
  const sig = new Float32Array(SR * 10);
  for (let i = 0; i < sig.length; i++) sig[i] = i < SR * 4 || i >= SR * 8 ? 0.5 * Math.sin(i / 3) : 0;
  const env = M.levelEnvelope(sig, SR, 0.5);
  assert.equal(env.length, 20);
  assert.ok(Math.abs(env[0] - 20 * Math.log10(0.5 / Math.SQRT2)) < 0.2);
  assert.equal(env[10], -120);
  const { gaps } = M.findGaps(env, { windowSec: 0.5, minGapSec: 3 });
  assert.deepEqual(gaps.map((g) => [g.startSec, g.endSec]), [[4, 8]]);
  assert.equal(M.findGaps(env, { windowSec: 0.5, minGapSec: 5 }).gaps.length, 0);
});

test("checks before publishing name what a listener would notice", () => {
  const plan = PLAN.slice(0, 4);
  const markers = [
    { submission_id: 12, bhajan_title: "Govinda Hare", start_seconds: 10, end_seconds: 300 },
    { submission_id: 11, bhajan_title: "Ganesha Sharanam", start_seconds: 200 },
    { submission_id: 11, bhajan_title: "Ganesha Sharanam", start_seconds: 400, suggested: true },
    { submission_id: null, bhajan_title: "A song not planned", start_seconds: 500 },
    { submission_id: null, bhajan_title: "om namah SHIVAYA", start_seconds: 600, end_seconds: 590 },
    { submission_id: 14, bhajan_title: "Sri Rama Jaya Rama", start_seconds: 7200 }
  ];
  const res = M.checkMarkers(markers, { plan, durationSec: 3600 });
  const types = res.issues.map((i) => i.type).sort();
  assert.deepEqual(types, ["duplicate", "end", "order", "outside", "overlap", "suggested", "unlinked"]);
  assert.equal(res.ok, false, "a marker past the end blocks");
  assert.ok(res.issues.find((i) => i.type === "outside").message.includes("2:00:00"));
  const missing = M.checkMarkers(markers.slice(0, 2), { plan, durationSec: 3600 });
  assert.deepEqual(missing.issues.filter((i) => i.type === "missing").map((i) => i.message), [
    "\"Om Namah Shivaya\" from the plan has no marker.",
    "\"Sri Rama Jaya Rama\" from the plan has no marker."
  ]);
  assert.equal(missing.ok, true);
  assert.deepEqual(M.checkMarkers([], { plan }).issues.map((i) => i.type), ["none"]);
});

test("DAW engine: markers keep their end and suggested flag through edits, undo and the project file", () => {
  const Engine = require("../public/js/live-stream-daw-engine");
  const st = Engine.createInitialState();
  const src = Engine.addSource(st, { id: "main", name: "Stems", duration: 600 });
  Engine.appendClip(st, { sourceId: src, duration: 600 });
  Engine.setMarkers(st, [
    { bhajan_title: "One", start_seconds: 10, end_seconds: 200, suggested: true, submission_id: 11 },
    { bhajan_title: "Two", start_seconds: 230, end_seconds: 400, suggested: true },
    { bhajan_title: "Three", start_seconds: 420, end_seconds: 590 },
    { bhajan_title: "Bad end", start_seconds: 595, end_seconds: 590 }
  ]);
  assert.equal(st.markers[3].end_seconds, undefined, "an end before the start is dropped");
  assert.equal(Engine.confirmMarkers(st, [st.markers[0].id]), 1);
  assert.deepEqual(st.markers.map((m) => Boolean(m.suggested)), [false, true, false, false]);
  assert.ok(Engine.updateMarker(st, st.markers[1].id, { bhajan_title: "Two (renamed)", submission_id: 12, end_seconds: 410 }));
  assert.deepEqual([st.markers[1].bhajan_title, st.markers[1].submission_id, st.markers[1].end_seconds], ["Two (renamed)", 12, 410]);
  assert.ok(Engine.updateMarker(st, st.markers[1].id, { end_seconds: null }));
  assert.equal(st.markers[1].end_seconds, undefined);
  Engine.undo(st);
  assert.equal(st.markers[1].end_seconds, 410);

  // Cut the talk 200..235: One's end stays, Two (230) keeps its marker at the cut point, the rest moves up.
  assert.ok(Engine.rippleDeleteRange(st, 200, 235, { joinCrossfadeSec: 0 }));
  const by = (t) => st.markers.find((m) => m.bhajan_title.startsWith(t));
  assert.deepEqual([by("One").start_seconds, by("One").end_seconds], [10, 200]);
  assert.deepEqual([by("Two").start_seconds, by("Two").end_seconds], [200, 375]);
  assert.deepEqual([by("Three").start_seconds, by("Three").end_seconds], [385, 555]);
  // A cut that holds a whole bhajan removes its marker.
  assert.ok(Engine.rippleDeleteRange(st, 380, 560, { joinCrossfadeSec: 0 }));
  assert.equal(by("Three"), undefined);
  // Trimming the front moves the markers and their ends with the audio.
  const clipId = st.clips[0].id;
  assert.ok(Engine.trimClip(st, clipId, { newSourceStart: 5 }));
  assert.deepEqual([by("One").start_seconds, by("One").end_seconds], [5, 195]);

  const manifest = Engine.exportProjectManifest(st, {});
  const back = Engine.createInitialState();
  Engine.importProjectManifest(back, JSON.parse(JSON.stringify(manifest)));
  assert.deepEqual(back.markers.map((m) => [m.bhajan_title, m.end_seconds, Boolean(m.suggested)]), st.markers.map((m) => [m.bhajan_title, m.end_seconds, Boolean(m.suggested)]));
});

test("end times: up to the next bhajan, or to the gap before it", () => {
  const list = [{ start_seconds: 100 }, { start_seconds: 10 }, { start_seconds: 300, end_seconds: 350 }];
  assert.deepEqual(M.fillEndTimes(list, 400).map((m) => [m.start_seconds, m.end_seconds]), [[10, 100], [100, 300], [300, 350]]);
  const gaps = [{ startSec: 80, endSec: 95 }, { startSec: 250, endSec: 299 }];
  assert.deepEqual(M.fillEndTimes(list, 400, gaps).map((m) => m.end_seconds), [80.5, 250.5, 350]);
  assert.equal(M.formatTime(3725), "1:02:05");
  assert.equal(M.formatTime(65), "1:05");
});
