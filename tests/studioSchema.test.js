// Versioned studio formats: live console settings (presets) and DAW project manifests.
// Old data keeps loading (migrations), bad values are repaired before they reach the DSP, and files from
// a newer app version are refused instead of being partially read.
const test = require("node:test");
const assert = require("node:assert/strict");
const { setupTestDb } = require("./setup");

const Schema = require("../public/js/live-stream-schema");
const Engine = require("../public/js/live-stream-daw-engine");
const Dsp = require("../public/js/live-stream-dsp");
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

test("DAW projects: v2 files upgrade, damaged plugin data is repaired, unknown plugins are reported", () => {
  const eq = Dsp.createDefaultFxSlot("eq", { id: "eq-1" });
  eq.params.b1k = "not-a-number";
  eq.customLabel = "Vocal EQ";
  const v2 = {
    schemaVersion: "2.0",
    projectUid: "proj-x",
    tracks: [
      { id: "t1", role: "ch1", gain: "NaN", pan: 30, fxRack: [eq, { id: "old", type: "vst_old", name: "Old VST" }] },
      { id: "t2", role: "ch2", fxRack: [{ id: "cd", type: "console_dynamics", params: { compEnabled: 1 } }] }
    ],
    masterTrack: { id: "master", fxRack: [Dsp.createDefaultFxSlot("limiter", { id: "lim" })] },
    activeFxConfig: { swapChannels: true }
  };
  const res = Schema.migrateDawProject(v2);
  assert.equal(res.fromVersion, 2);
  assert.equal(res.manifest.schemaVersion, Schema.DAW_PROJECT_VERSION);
  assert.equal(res.manifest.migratedFromVersion, 2);
  assert.deepEqual(res.droppedPlugins, ["Old VST"]);
  const t1 = res.manifest.tracks[0];
  assert.equal(t1.fxRack.length, 1);
  assert.equal(t1.fxRack[0].params.b1k, Dsp.FX_CATALOG.eq.defaultParams.b1k, "bad param falls back to default");
  assert.equal(t1.fxRack[0].customLabel, "Vocal EQ", "extra slot fields are kept");
  assert.equal(t1.gain, 100);
  assert.equal(t1.pan, 30);
  const cd = res.manifest.tracks[1].fxRack[0];
  assert.equal(cd.params.compEnabled, 1);
  assert.equal(cd.params.compRatio, Dsp.FX_CATALOG.console_dynamics.defaultParams.compRatio, "missing params filled");
  assert.equal(res.manifest.activeFxConfig.ch1InputSource, "1");
  assert.equal(v2.tracks[0].fxRack.length, 2, "input manifest is not mutated");

  const again = Schema.migrateDawProject(res.manifest);
  assert.equal(again.migrated, false);
  assert.deepEqual(again.manifest.tracks, res.manifest.tracks, "idempotent");
});

test("DAW engine: export stamps the current format, import upgrades and refuses newer files", () => {
  const st = Engine.createInitialState();
  const manifest = Engine.exportProjectManifest(st, { sessionDate: "2026-11-27" });
  assert.equal(manifest.schemaVersion, Schema.DAW_PROJECT_VERSION);
  const report = Engine.importProjectManifest(Engine.createInitialState(), manifest);
  assert.equal(report.ok, true);
  assert.equal(report.migrated, false);

  const legacy = Object.assign({}, manifest, { schemaVersion: "2.0" });
  legacy.tracks = legacy.tracks.map((t, i) => (i === 0 ? Object.assign({}, t, { fxRack: [{ type: "gone", name: "Gone FX" }] }) : t));
  const st2 = Engine.createInitialState();
  const r2 = Engine.importProjectManifest(st2, legacy);
  assert.equal(r2.migrated, true);
  assert.deepEqual(r2.droppedPlugins, ["Gone FX"]);
  assert.equal(st2.tracks[0].fxRack.length, 0);

  assert.throws(
    () => Engine.importProjectManifest(Engine.createInitialState(), Object.assign({}, manifest, { schemaVersion: 99 })),
    /newer version/
  );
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

test("server: studio projects are upgraded on save and read; newer formats are refused", async () => {
  await setupTestDb();
  const StudioProject = require("../models/StudioProject");
  const liveCtrl = require("../controllers/liveStreamController");
  await StudioProject.destroy({ where: { project_uid: "proj-schema-test" } }).catch(() => {});

  const manifest = Engine.exportProjectManifest(Engine.createInitialState(), { projectUid: "proj-schema-test", sessionDate: "2026-11-27" });
  manifest.tracks[0].fxRack = [{ id: "x", type: "removed_plugin", name: "Removed Plugin" }];
  const saveRes = makeMockRes();
  await liveCtrl.saveStudioProject({ body: { project_uid: "proj-schema-test", session_date: "2026-11-27", manifest } }, saveRes);
  assert.equal(saveRes.statusCode, 200);
  assert.deepEqual(saveRes.body.droppedPlugins, ["Removed Plugin"]);

  // Simulate a row saved by the previous app version.
  const legacy = Object.assign({}, manifest, { schemaVersion: "2.0" });
  delete legacy.migratedFromVersion;
  await StudioProject.update({ project_state_json: JSON.stringify(legacy) }, { where: { project_uid: "proj-schema-test" } });
  const getRes = makeMockRes();
  await liveCtrl.getStudioProject({ params: { idOrDate: "proj-schema-test" } }, getRes);
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.project.manifest.schemaVersion, Schema.DAW_PROJECT_VERSION);
  assert.equal(getRes.body.project.manifest.tracks[0].fxRack.length, 0);

  const newerRes = makeMockRes();
  await liveCtrl.saveStudioProject({
    body: { project_uid: "proj-schema-test", session_date: "2026-11-27", manifest: Object.assign({}, manifest, { schemaVersion: 99 }) }
  }, newerRes);
  assert.equal(newerRes.statusCode, 400);
  assert.match(newerRes.body.error, /newer version/);

  await StudioProject.destroy({ where: { project_uid: "proj-schema-test" } }).catch(() => {});
});
