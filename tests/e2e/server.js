// Starts the app for the smoke test in isolation (see env.js), seeds a small realistic data set and
// stops it again. The database is new on every run.
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const E = require("./env");

function thursdaysAround(today = new Date()) {
  const local = new Date(today.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const day = new Date(local.getFullYear(), local.getMonth(), local.getDate());
  const toNext = (4 - day.getDay() + 7) % 7 || 7;
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const shift = (n) => iso(new Date(day.getFullYear(), day.getMonth(), day.getDate() + n));
  return { next: shift(toNext), previous: [shift(toNext - 7), shift(toNext - 14), shift(toNext - 21)] };
}

async function waitHealthy(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${E.BASE}/healthz`)).status === 200) return;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`the app did not answer ${E.BASE}/healthz within ${timeoutMs / 1000} s (see ${path.join(E.RUN, "server.log")})`);
}

async function start({ fresh = true } = {}) {
  fs.mkdirSync(E.RUN, { recursive: true });
  try {
    if ((await fetch(`${E.BASE}/healthz`)).status) throw new Error(`port ${E.PORT} is already in use; set E2E_PORT`);
  } catch (err) {
    if (/already in use/.test(err.message)) throw err;
  }
  if (fresh) {
    for (const f of fs.readdirSync(E.RUN)) if (/^e2e\.db/.test(f)) fs.rmSync(path.join(E.RUN, f), { force: true });
  }
  const log = fs.openSync(path.join(E.RUN, "server.log"), fresh ? "w" : "a");
  const t0 = Date.now();
  const child = spawn(process.execPath, [path.join(E.REPO, "app.js")], {
    cwd: __dirname,
    env: E.serverEnv(),
    stdio: ["ignore", log, log],
    windowsHide: true
  });
  let exited = null;
  child.on("exit", (code) => (exited = code));
  try {
    await waitHealthy(120000);
  } catch (err) {
    child.kill();
    throw exited === null ? err : new Error(`the app exited with code ${exited} (see ${path.join(E.RUN, "server.log")})`);
  }
  return { child, bootMs: Date.now() - t0 };
}

async function stop(server) {
  if (!server || !server.child || server.child.exitCode !== null) return;
  await new Promise((resolve) => {
    server.child.once("exit", resolve);
    server.child.kill();
    setTimeout(resolve, 5000).unref();
  });
}

// Seeds through the app's own models, in this process, against the server's database file.
async function seed() {
  process.env.DB_PATH = E.serverEnv().DB_PATH;
  const req = (m) => require(path.join(E.REPO, m));
  const bcrypt = req("node_modules/bcrypt");
  const MasterBhajan = req("models/MasterBhajan.js");
  const BhajanSubmission = req("models/BhajanSubmission.js");
  const Singer = req("models/Singer.js");
  const Bulletin = req("models/Bulletin.js");
  const sequelize = req("config/database.js");

  const singers = [
    ["Aarti Sharma", "Female", true], ["Bhavesh Patel", "Male", true], ["Chitra Iyer", "Female", true],
    ["Deepak Joshi", "Male", true], ["Esha Mehta", "Female", true], ["Farhan Desai", "Male", true],
    ["Gita Nair", "Female", false], ["Harish Rao", "Male", false]
  ];
  const pinHash = await bcrypt.hash(E.SINGER_PIN, 10);
  const singerIds = {};
  for (const [name, gender, withPin] of singers) {
    const row = await Singer.create({ name, gender, pin: withPin ? pinHash : null, pin_set_at: withPin ? new Date() : null });
    singerIds[name] = row.id;
  }

  const master = await MasterBhajan.findAll({ where: { is_active: true }, raw: true, limit: 400 });
  const byDeity = {};
  for (const m of master) (byDeity[m.deity] = byDeity[m.deity] || []).push(m);
  const deities = Object.keys(byDeity);
  const dates = thursdaysAround();
  let k = 0;
  for (const [date, n] of [[dates.next, 6], ...dates.previous.map((d) => [d, 10])]) {
    const rows = [];
    for (let i = 0; i < n; i++) {
      const deity = deities[(i + k) % deities.length];
      const m = byDeity[deity][(i * 7 + k) % byDeity[deity].length];
      const [name, gender] = singers[(i + k) % singers.length];
      rows.push({ session_date: date, singer_name: name, gender, title: m.title, deity: m.deity, speed: ["Slow", "Medium", "Fast"][i % 3], scale: ["C", "D", "E", "G#", "A"][i % 5], list_order: i + 1, raga: m.raga, level: m.level, language: m.language });
    }
    k += 3;
    await BhajanSubmission.bulkCreate(rows);
  }
  // Away on the coming Thursday, as said in My Hub: the console and the Singers page name him (2026-12-07).
  const awaySinger = "Harish Rao";
  await Singer.update({ unavailable_dates: JSON.stringify([dates.next]) }, { where: { id: singerIds[awaySinger] } });
  const now = new Date();
  const bulletin = await Bulletin.create({ title: "Bhajan practice this Saturday", content: "Practice at 6 pm in the hall.\n\nSecond paragraph with <b>tags</b> & symbols.", category: "event", status: "published", is_pinned: true, published_at: now });
  await Bulletin.create({ title: "New bhajans added to the bank", content: "Twelve new bhajans were added this month.", category: "update", status: "published", published_at: now });
  await Bulletin.create({ title: "Draft notice", content: "Not yet published.", category: "announcement", status: "draft" });
  const someBhajan = master[0];
  await sequelize.close();
  return { dates, singerIds, awaySinger, bulletinId: bulletin.id, bhajanId: someBhajan.id, bhajanTitle: someBhajan.title };
}

module.exports = { start, stop, seed, thursdaysAround };
