/**
 * Studio state store + lifecycle tracking (DOM-free).
 *  - createStore: one observable snapshot of studio state (broadcast, recording, engine, config ...). The
 *    current UI keeps rendering directly; the redesigned UI subscribes here instead of reading globals.
 *  - createLifecycle: tracks timers, animation frames and listeners so a single dispose() releases them.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStudioStore = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  // Top-level keys are replaced (not deep-merged); subscribers are told which keys changed.
  function createStore(initial) {
    let state = Object.assign({}, initial || {});
    const subs = new Set();

    function get() {
      return state;
    }

    function set(patch) {
      const next = typeof patch === "function" ? patch(state) : patch;
      if (!next || typeof next !== "object") return [];
      const changed = Object.keys(next).filter((k) => !Object.is(state[k], next[k]));
      if (changed.length === 0) return changed;
      state = Object.assign({}, state, next);
      subs.forEach((sub) => {
        if (sub.keys && !sub.keys.some((k) => changed.includes(k))) return;
        try {
          sub.fn(state, changed);
        } catch (err) {
          if (typeof console !== "undefined") console.error("[LiveStudioStore] subscriber failed:", err);
        }
      });
      return changed;
    }

    // keys: optional array; the subscriber only runs when one of them changes.
    function subscribe(fn, keys) {
      const sub = { fn, keys: Array.isArray(keys) && keys.length ? keys.slice() : null };
      subs.add(sub);
      return () => subs.delete(sub);
    }

    return { get, set, subscribe, get subscriberCount() { return subs.size; } };
  }

  function createLifecycle(env) {
    const host = env || (typeof window !== "undefined" ? window : globalThis);
    const pick = (name) => {
      if (host && typeof host[name] === "function") return host[name].bind(host);
      return typeof globalThis[name] === "function" ? globalThis[name].bind(globalThis) : () => 0;
    };
    const g = {
      setInterval: pick("setInterval"),
      clearInterval: pick("clearInterval"),
      setTimeout: pick("setTimeout"),
      clearTimeout: pick("clearTimeout"),
      requestAnimationFrame: pick("requestAnimationFrame"),
      cancelAnimationFrame: pick("cancelAnimationFrame")
    };
    const disposers = new Set();
    let disposed = false;

    function add(fn) {
      if (disposed) {
        fn();
        return () => { };
      }
      disposers.add(fn);
      return () => disposers.delete(fn);
    }

    return {
      add,
      setInterval(fn, ms) {
        const id = g.setInterval(fn, ms);
        add(() => g.clearInterval(id));
        return id;
      },
      setTimeout(fn, ms) {
        let remove = () => { };
        const id = g.setTimeout(() => {
          remove();
          fn();
        }, ms);
        remove = add(() => g.clearTimeout(id));
        return id;
      },
      requestAnimationFrame(fn) {
        let remove = () => { };
        const id = g.requestAnimationFrame((t) => {
          remove();
          fn(t);
        });
        remove = add(() => g.cancelAnimationFrame(id));
        return id;
      },
      listen(target, type, fn, opts) {
        target.addEventListener(type, fn, opts);
        return add(() => target.removeEventListener(type, fn, opts));
      },
      dispose() {
        disposed = true;
        const list = Array.from(disposers);
        disposers.clear();
        list.forEach((fn) => {
          try {
            fn();
          } catch (_) { }
        });
      },
      get size() {
        return disposers.size;
      },
      get disposed() {
        return disposed;
      }
    };
  }

  return { createStore, createLifecycle };
});
