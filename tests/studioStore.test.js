// Studio store + lifecycle (public/js/live-stream-store.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStore, createLifecycle } = require("../public/js/live-stream-store");

test("store notifies only changed keys, supports key filters and unsubscribe", () => {
  const store = createStore({ broadcast: { status: "idle" }, recording: null });
  const all = [];
  const onlyRec = [];
  const unsubAll = store.subscribe((s, changed) => all.push(changed));
  store.subscribe((s) => onlyRec.push(s.recording), ["recording"]);
  const live = { status: "live" };
  store.set({ broadcast: live });
  store.set({ broadcast: live }); // same reference: no change
  store.set((s) => ({ recording: { active: !s.recording } }));
  assert.deepEqual(all, [["broadcast"], ["recording"]]);
  assert.deepEqual(onlyRec, [{ active: true }]);
  assert.equal(store.get().broadcast.status, "live");
  unsubAll();
  store.set({ engine: { running: true } });
  assert.equal(all.length, 2);
  assert.equal(store.subscriberCount, 1);

  // A failing subscriber does not break the others.
  const errs = console.error;
  console.error = () => { };
  store.subscribe(() => { throw new Error("boom"); });
  const seen = [];
  store.subscribe((s) => seen.push(s.x), ["x"]);
  store.set({ x: 1 });
  console.error = errs;
  assert.deepEqual(seen, [1]);
});

test("lifecycle releases timers, frames and listeners with one dispose()", () => {
  const log = [];
  let id = 0;
  const env = {
    setInterval: () => ++id,
    clearInterval: (t) => log.push(`clearInterval ${t}`),
    setTimeout: (fn) => { const t = ++id; env.pendingTimeout = fn; return t; },
    clearTimeout: (t) => log.push(`clearTimeout ${t}`),
    requestAnimationFrame: () => ++id,
    cancelAnimationFrame: (t) => log.push(`cancelAnimationFrame ${t}`)
  };
  const target = {
    addEventListener: (type) => log.push(`add ${type}`),
    removeEventListener: (type) => log.push(`remove ${type}`)
  };
  const lc = createLifecycle(env);
  lc.setInterval(() => { }, 1000);
  lc.setTimeout(() => log.push("timeout fired"), 50);
  lc.requestAnimationFrame(() => { });
  lc.listen(target, "pagehide", () => { });
  assert.equal(lc.size, 4);
  env.pendingTimeout(); // fired timeouts drop out on their own
  assert.equal(lc.size, 3);
  lc.dispose();
  assert.deepEqual(log, ["add pagehide", "timeout fired", "clearInterval 1", "cancelAnimationFrame 3", "remove pagehide"]);
  assert.equal(lc.size, 0);
  let ran = false;
  lc.add(() => { ran = true; });
  assert.equal(ran, true, "cleanup added after dispose runs immediately");
});
