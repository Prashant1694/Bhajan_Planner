// The live console settings' versioned format (presets, the console state, the copy saved with each recording).
// Old data keeps loading (migrations), bad values are repaired before they reach the DSP, and settings from a
// newer app version are refused instead of being partially read. (The DAW project format went with the DAW.)
const test = require("node:test");
const assert = require("node:assert/strict");
const { setupTestDb } = require("./setup");

const Schema = require("../public/js/live-stream-schema");
const liveStreamService = require("../services/liveStreamService");

function makeMockRes() {
  const out = { statusCode: 200, body: null };
  out.status = (code) => { out.statusCode = code; return out; };
  out.json = (payload) => { out.body = payload; return out; };
  return out;
}

test("valid console settings pass through unchanged (built-in presets keep sounding the same)", () => {
  for (const preset of liveStreamService.DEFAULT_PRESETS) {
    const src = preset.config;
    const out = Schema.normalizeStudioConfig(src);
    assert.equal(out.schemaVersion, Schema.STUDIO_CONFIG_VERSION);
    for (const section of ["inst", "vocal", "reverb", "master"]) {
      for (const [k, v] of Object.entries(src[section] || {})) {
        assert.equal(out[section][k], v, `${preset.id}: ${section}.${k} changed`);
      }
    }
    assert.equal(out.mode, src.mode);
  }
});

test("defaults match the console's built-in channel settings", () => {
  const d = Schema.normalizeStudioConfig({});
  assert.deepEqual([d.vocal.gain, d.vocal.hpf, d.vocal.midFreq, d.vocal.comp, d.vocal.deesser], [112, 85, 3200, true, 2.5]);
  assert.deepEqual([d.inst.gain, d.inst.hpf, d.inst.midFreq, d.inst.comp], [100, 45, 450, false]);
  assert.equal("deesser" in d.inst, false, "instrument channel has no de-esser");
  assert.deepEqual([d.master.glueComp, d.master.limiter, d.master.bypass], [true, true, false]);
  assert.deepEqual([d.ch1InputSource, d.ch2InputSource, d.mode], ["0", "1", "split"]);
});

test("malformed values are repaired before they can reach the live DSP", () => {
  const out = Schema.normalizeStudioConfig({
    vocal: { compRatio: "abc", gain: Infinity, hpf: 1e9, comp: "false", gate: "true", pan: -500, midQ: null },
    inst: { compThreshDb: NaN, comp: "1", trimDb: "" },
    reverb: { preset: "<script>alert(1)</script>", wet: 250 },
    master: { b80: "12", limiter: 0, glueComp: "0" },
    ch1InputSource: "stereo:0:1",
    ch2InputSource: "rm -rf /"
  });
  assert.equal(out.vocal.compRatio, 3.5);
  assert.equal(out.vocal.gain, 112);
  assert.equal(out.vocal.hpf, 1000);
  assert.equal(out.vocal.comp, false);
  assert.equal(out.vocal.gate, true);
  assert.equal(out.vocal.pan, -100);
  assert.equal(out.vocal.midQ, 1.1);
  assert.equal(out.inst.compThreshDb, -16);
  assert.equal(out.inst.comp, true);
  assert.equal(out.inst.trimDb, 0);
  assert.equal(out.reverb.preset, "medium_prayer_hall");
  assert.equal(out.reverb.wet, 100);
  assert.equal(out.master.b80, 12);
  assert.equal(out.master.limiter, false);
  assert.equal(out.master.glueComp, false);
  assert.equal(out.ch1InputSource, "stereo:0:1");
  assert.equal(out.ch2InputSource, "1", "invalid routing falls back to the default input");
  for (const section of ["inst", "vocal", "reverb", "master"]) {
    for (const v of Object.values(out[section])) {
      if (typeof v === "number") assert.ok(Number.isFinite(v));
    }
  }
  // Bad input objects never throw.
  assert.equal(Schema.normalizeStudioConfig(null).schemaVersion, 2);
  assert.equal(Schema.normalizeStudioConfig([1, 2]).vocal.gain, 112);
});

test("console settings migrate from the unversioned format and are idempotent", () => {
  const legacy = { mode: "split", swapChannels: true, vocal: { gain: 120 }, inst: { gain: 90 } };
  const m = Schema.migrateStudioConfig(legacy);
  assert.equal(m.fromVersion, 1);
  assert.equal(m.migrated, true);
  assert.deepEqual([m.config.ch1InputSource, m.config.ch2InputSource], ["1", "0"], "swap flag becomes explicit routing");
  assert.equal(m.config.vocal.gain, 120);
  assert.deepEqual(Schema.normalizeStudioConfig(m.config), m.config);
  assert.equal(Schema.migrateStudioConfig(m.config).migrated, false);
  assert.equal(Schema.migrateStudioConfig({ schemaVersion: 99 }).newerThanSupported, true);
});

test("server: presets are validated and upgraded on save and on read", async () => {
  await setupTestDb();
  const LiveStreamPreset = require("../models/LiveStreamPreset");
  const liveCtrl = require("../controllers/liveStreamController");
  await LiveStreamPreset.destroy({ where: { name: "Schema Test Preset" } }).catch(() => {});

  const saveRes = makeMockRes();
  await liveCtrl.savePreset({
    body: { name: "Schema Test Preset", config: { swapChannels: true, vocal: { compRatio: "abc", gain: 118 } } },
    session: {}
  }, saveRes);
  assert.equal(saveRes.statusCode, 200);
  assert.equal(saveRes.body.preset.config.vocal.compRatio, 3.5);
  const row = await LiveStreamPreset.findOne({ where: { name: "Schema Test Preset" }, raw: true });
  const stored = JSON.parse(row.config_json);
  assert.equal(stored.schemaVersion, Schema.STUDIO_CONFIG_VERSION);
  assert.equal(stored.vocal.compRatio, 3.5, "stored config is the validated one");
  assert.equal(stored.vocal.gain, 118);
  assert.equal(stored.ch1InputSource, "1");

  // An old-format row written directly to the DB is upgraded when listed.
  await LiveStreamPreset.update(
    { config_json: JSON.stringify({ swapChannels: true, vocal: { gain: "130" } }) },
    { where: { id: row.id } }
  );
  const listRes = makeMockRes();
  await liveCtrl.listPresets({}, listRes);
  const listed = listRes.body.presets.find((p) => p.name === "Schema Test Preset");
  assert.equal(listed.config.schemaVersion, Schema.STUDIO_CONFIG_VERSION);
  assert.equal(listed.config.vocal.gain, 130);
  assert.ok(listRes.body.presets.filter((p) => p.isBuiltIn).every((p) => p.config.schemaVersion === Schema.STUDIO_CONFIG_VERSION));

  const bigRes = makeMockRes();
  await liveCtrl.savePreset({ body: { name: "Too Big", config: { pad: "x".repeat(40000) } }, session: {} }, bigRes);
  assert.equal(bigRes.statusCode, 413);

  const newerRes = makeMockRes();
  await liveCtrl.savePreset({ body: { name: "From Future", config: { schemaVersion: 99 } }, session: {} }, newerRes);
  assert.equal(newerRes.statusCode, 400);

  await LiveStreamPreset.destroy({ where: { name: "Schema Test Preset" } }).catch(() => {});
});

test("the DAW project format and its server routes are gone", () => {
  assert.equal(Schema.migrateDawProject, undefined);
  const liveCtrl = require("../controllers/liveStreamController");
  ["listStudioProjects", "getStudioProject", "saveStudioProject", "deleteStudioProject"].forEach((n) => assert.equal(liveCtrl[n], undefined, n));
});
