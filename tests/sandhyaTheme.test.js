// Redesign R0.5: Day and Night follow the sun in Gandhinagar (Auto); production always uses Auto; only the
// development site lets a tester pick a mode; ?theme= sets it for one tab. public/js/ui/theme-init.js is the script
// pages load in <head>; it exports its logic for this test.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const theme = require("../public/js/ui/theme-init.js");

// An India Standard Time clock reading as a timestamp.
const ist = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh, mm) - 330 * 60000;
const clock = (ms) => {
  const t = new Date(ms + 330 * 60000);
  return `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`;
};

// Within two minutes of a time of day (h:mm, India Standard Time) on the given date.
const near = (ms, y, m, d, hh, mm) => assert.ok(Math.abs(ms - ist(y, m, d, hh, mm)) <= 2 * 60000, `${clock(ms)} is not about ${hh}:${mm}`);

test("R0.5: sunrise and sunset in Gandhinagar, within a minute or two of the published times", () => {
  const dec = theme.sunTimes(new Date(ist(2026, 12, 3, 12, 0)));
  near(dec.rise, 2026, 12, 3, 7, 5);
  near(dec.set, 2026, 12, 3, 17, 53);
  const jun = theme.sunTimes(new Date(ist(2026, 6, 21, 12, 0)));
  near(jun.rise, 2026, 6, 21, 5, 54);
  near(jun.set, 2026, 6, 21, 19, 28);
});

test("R0.5: Auto is Night from sunset to sunrise", () => {
  const cases = [
    [ist(2026, 12, 3, 17, 0), false],
    [ist(2026, 12, 3, 19, 0), true],
    [ist(2026, 12, 3, 6, 30), true],
    [ist(2026, 12, 3, 8, 0), false],
    [ist(2026, 12, 3, 0, 30), true], // after midnight, before the UTC day turns
    [ist(2026, 12, 3, 23, 50), true],
    [ist(2026, 6, 21, 6, 30), false],
    [ist(2026, 6, 21, 19, 0), false],
    [ist(2026, 6, 21, 19, 35), true] // the Thursday session starts at sunset in June
  ];
  for (const [now, night] of cases) assert.equal(theme.isNight(now), night, `${clock(now)} on ${new Date(now).toISOString()}`);
});

test("R0.5: the next change is the next sunrise or sunset", () => {
  const morning = ist(2026, 12, 3, 6, 0);
  near(theme.nextChange(morning), 2026, 12, 3, 7, 5);
  near(theme.nextChange(ist(2026, 12, 3, 12, 0)), 2026, 12, 3, 17, 53);
  const evening = theme.nextChange(ist(2026, 12, 3, 21, 0));
  near(evening, 2026, 12, 4, 7, 6);
  assert.ok(evening > ist(2026, 12, 3, 21, 0));
});

test("R0.5: production stays on Auto; a tester's pick counts only where switching is allowed; ?theme= wins", () => {
  const night = ist(2026, 12, 3, 20, 0);
  const day = ist(2026, 12, 3, 11, 0);
  assert.deepEqual(theme.resolve({ now: day, switchOn: false, choice: "night" }), { mode: "auto", theme: "light" }, "production ignores a stored pick");
  assert.deepEqual(theme.resolve({ now: night, switchOn: false }), { mode: "auto", theme: "dark" });
  assert.deepEqual(theme.resolve({ now: day, switchOn: true, choice: "night" }), { mode: "night", theme: "dark" });
  assert.deepEqual(theme.resolve({ now: night, switchOn: true, choice: "day" }), { mode: "day", theme: "light" });
  assert.deepEqual(theme.resolve({ now: night, switchOn: false, session: "day" }), { mode: "day", theme: "light" }, "?theme= works everywhere");
  assert.deepEqual(theme.resolve({ now: day, switchOn: true, choice: "bogus" }), { mode: "auto", theme: "light" });
});

// A page in a fake browser: what the script does on load and through window.BPTheme.
function fakePage({ switchOn, search = "", now }) {
  const attrs = {};
  const classes = new Set();
  const store = () => {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  };
  const metas = {
    'meta[name="bp-theme-switch"]': switchOn ? { getAttribute: () => "1" } : null,
    'meta[name="theme-color"]': { content: "", setAttribute(_, v) { this.content = v; } }
  };
  const win = {
    location: { search },
    localStorage: store(),
    sessionStorage: store(),
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: {
      documentElement: {
        setAttribute: (k, v) => {
          attrs[k] = v;
        },
        classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) }
      },
      querySelector: (s) => metas[s] || null,
      addEventListener: () => {}
    }
  };
  const realNow = Date.now;
  Date.now = () => now;
  try {
    theme.boot(win);
  } finally {
    Date.now = realNow;
  }
  return { win, attrs, classes, bar: metas['meta[name="theme-color"]'], at: (fn) => { Date.now = () => now; try { return fn(); } finally { Date.now = realNow; } } };
}

test("R0.5: on load the page gets data-theme, the old .dark class and the browser bar colour", () => {
  const night = fakePage({ switchOn: false, now: ist(2026, 12, 3, 20, 0) });
  assert.equal(night.attrs["data-theme"], "dark");
  assert.equal(night.attrs["data-theme-mode"], "auto");
  assert.ok(night.classes.has("dark"));
  assert.equal(night.bar.content, theme.THEME_COLOR.dark);

  const day = fakePage({ switchOn: false, now: ist(2026, 12, 3, 11, 0) });
  assert.equal(day.attrs["data-theme"], "light");
  assert.ok(!day.classes.has("dark"));

  const asked = fakePage({ switchOn: false, search: "?theme=night", now: ist(2026, 12, 3, 11, 0) });
  assert.equal(asked.attrs["data-theme"], "dark", "?theme=night in daytime");
});

test("R0.5: the switch works on the development site only", () => {
  const prod = fakePage({ switchOn: false, now: ist(2026, 12, 3, 11, 0) });
  prod.at(() => prod.win.BPTheme.set("night"));
  assert.equal(prod.attrs["data-theme"], "light", "production ignores the pick");
  assert.equal(prod.win.localStorage.getItem("bp-theme-choice"), null, "and stores nothing");

  const dev = fakePage({ switchOn: true, now: ist(2026, 12, 3, 11, 0) });
  dev.at(() => dev.win.BPTheme.set("night"));
  assert.equal(dev.attrs["data-theme"], "dark");
  assert.equal(dev.win.localStorage.getItem("bp-theme-choice"), "night");
  dev.at(() => dev.win.BPTheme.set("auto"));
  assert.equal(dev.attrs["data-theme"], "light", "back to Auto in daytime");
  assert.equal(dev.win.localStorage.getItem("bp-theme-choice"), null);
});

test("R0.5: the browser bar colours match the tokens", () => {
  const tokens = fs.readFileSync(path.join(__dirname, "..", "public", "css", "sandhya", "tokens.css"), "utf8");
  const [day, night] = [...tokens.matchAll(/--sd-theme-color:\s*(#[0-9a-f]{6})/g)].map((m) => m[1]);
  assert.equal(theme.THEME_COLOR.light, day);
  assert.equal(theme.THEME_COLOR.dark, night);
});
