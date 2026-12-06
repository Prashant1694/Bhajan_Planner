const bcrypt = require("bcrypt");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Op, QueryTypes } = require("sequelize");

const sequelize = require("../config/database");
const { decodeHtmlEntities } = require("./securityHelpers");

const AdminUser = require("../models/AdminUser");
const BhajanSubmission = require("../models/BhajanSubmission");
const MasterBhajan = require("../models/MasterBhajan");
const DeityRule = require("../models/DeityRule");
const ActivityLog = require("../models/ActivityLog");
const UserPresence = require("../models/UserPresence");

const Notification = require("../models/Notification");
const NotificationRead = require("../models/NotificationRead");
const PushSubscription = require("../models/PushSubscription");
const Bulletin = require("../models/Bulletin");
const BhajanReport = require("../models/BhajanReport");
const SingerBookmark = require("../models/SingerBookmark");
const Singer = require("../models/Singer");
// Required so that sequelize.sync() creates their tables.
require("../models/SessionPermission");
require("../models/SessionMeta");
const SessionAudio = require("../models/SessionAudio");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
const LiveStream = require("../models/LiveStream");
require("../models/LiveStreamPreset");
require("../models/AdminAuditLog"); // so sequelize.sync() creates admin_audit_log (audit P2.8)
require("../models/NotificationTombstone"); // and notification_tombstones (audit P3.9)
require("../models/UiTranslation"); // and ui_translations (the Languages page's corrections, multilingual module L6)

// WAL lets pages keep reading while one request writes. The mode is stored in the database file
// itself, so switching once at start-up covers every connection opened later.
async function ensureWalMode() {
  try {
    const rows = await sequelize.query("PRAGMA journal_mode = WAL", { type: QueryTypes.SELECT });
    const mode = String((rows && rows[0] && rows[0].journal_mode) || "").toLowerCase();
    if (mode === "wal") {
      console.log("✅ SQLite journal mode: WAL.");
    } else {
      console.warn(
        `⚠️ SQLite journal mode is "${mode || "unknown"}", not WAL: saving still works, but pages wait while someone saves.`
      );
    }
    return mode;
  } catch (err) {
    console.error("Could not switch SQLite to WAL mode:", err.message);
    return null;
  }
}

// Start-up guarantee: at least one active super admin exists. When none does, the account named
// by SUPER_ADMIN_USER becomes a super admin again if it exists, and is created otherwise.
// (Creating it while that username still existed, e.g. after it had been demoted, broke the
// UNIQUE constraint and every start-up failed.)
async function initializeSuperAdmin() {
  const activeSuperAdmins = await AdminUser.count({
    where: { role: "super_admin", is_active: true }
  });
  if (activeSuperAdmins > 0) return;

  let username = process.env.SUPER_ADMIN_USER;
  let password = process.env.SUPER_ADMIN_PASS;
  let displayName = process.env.SUPER_ADMIN_DISPLAY_NAME || "Super Admin";
  let googleEmail = process.env.SUPER_ADMIN_GOOGLE_EMAIL
    ? process.env.SUPER_ADMIN_GOOGLE_EMAIL.trim().toLowerCase()
    : null;

  if (!username || !password) {
    // The well-known test account exists only when a test asks for it explicitly (audit P2.14): a server
    // started with NODE_ENV=test by mistake must not get testadmin / testadmin123.
    if (process.env.NODE_ENV !== "test" || process.env.BP_ALLOW_TEST_ADMIN !== "1") {
      throw new Error("SUPER_ADMIN_USER and SUPER_ADMIN_PASS must be configured.");
    }
    username = "testadmin";
    password = "testadmin123";
    displayName = "Test Admin";
    googleEmail = null;
  }

  const cleanUsername = username.trim().toLowerCase();
  const existing = await AdminUser.findOne({ where: { username: cleanUsername } });
  if (existing) {
    // The password stays as it is: nobody's password changes behind their back.
    await existing.update({ role: "super_admin", is_active: true });
    console.warn(
      `⚠️ No active super admin was found; "${cleanUsername}" (SUPER_ADMIN_USER) is a super admin again.`
    );
    return;
  }

  if (googleEmail && (await AdminUser.count({ where: { google_email: googleEmail } })) > 0) {
    console.warn(
      "⚠️ SUPER_ADMIN_GOOGLE_EMAIL already belongs to another admin; the new super admin is created without Google sign-in."
    );
    googleEmail = null;
  }

  const passwordHash = await bcrypt.hash(password, process.env.NODE_ENV === "test" ? 10 : 12);
  await AdminUser.create({
    username: cleanUsername,
    google_email: googleEmail,
    display_name: displayName.trim(),
    password_hash: passwordHash,
    role: "super_admin",
    is_active: true
  });

  console.log("✅ Initial super admin account created.");
}

// Submissions carry the id of their catalogue entry (master_id), so correcting a bhajan's title
// in the Master Bank does not cut it off from its history.
async function ensureSubmissionMasterLink() {
  try {
    const [columns] = await sequelize.query("PRAGMA table_info(bhajans_submitted_v2)");
    if (columns && columns.length > 0 && !columns.some((col) => col.name === "master_id")) {
      await sequelize.query("ALTER TABLE bhajans_submitted_v2 ADD COLUMN master_id INTEGER");
    }
    await sequelize.query(
      "CREATE INDEX IF NOT EXISTS idx_sub_master_id ON bhajans_submitted_v2(master_id)"
    );
  } catch (err) {
    console.error("Submission master_id column check failed:", err.message);
  }
}

const SUBMISSION_BACKFILL_KEY = "submission_master_id_backfill";

// Runs once per database: links the submissions saved before master_id existed to their
// catalogue entry. A title links when it is the same ignoring case and spacing, or failing that
// the same letters and digits (the key the app uses everywhere else). A title that could belong
// to two different catalogue entries stays unlinked rather than risk a wrong link.
// Plain SQL on purpose: Model.update silently skips a column the model does not define, which
// would mark the work done without linking anything.
async function backfillSubmissionMasterIds() {
  try {
    await sequelize.query(
      "CREATE TABLE IF NOT EXISTS _app_meta (key VARCHAR(100) PRIMARY KEY, value TEXT)"
    );
    const [doneRows] = await sequelize.query(
      "SELECT value FROM _app_meta WHERE key = :key LIMIT 1",
      { replacements: { key: SUBMISSION_BACKFILL_KEY } }
    );
    if (doneRows && doneRows[0]) return null;

    const { normalizeTitleKey } = require("./catalogCache");
    const { normalizeBhajanTitle } = require("./plannerService");

    // Active rows first, then the oldest id: that row wins when the same title exists twice.
    const [masters] = await sequelize.query(
      "SELECT id, title FROM master_bhajans ORDER BY is_active DESC, id ASC"
    );
    const byExact = new Map();
    const byKey = new Map();
    const titlesByKey = new Map();
    for (const master of masters) {
      const exact = normalizeBhajanTitle(master.title);
      if (exact && !byExact.has(exact)) byExact.set(exact, master.id);
      const key = normalizeTitleKey(master.title);
      if (!key) continue;
      if (!byKey.has(key)) byKey.set(key, master.id);
      if (!titlesByKey.has(key)) titlesByKey.set(key, new Set());
      titlesByKey.get(key).add(exact);
    }

    const [submissions] = await sequelize.query(
      "SELECT id, title FROM bhajans_submitted_v2 WHERE master_id IS NULL"
    );
    const idsByMaster = new Map();
    let linked = 0;
    for (const row of submissions) {
      let masterId = byExact.get(normalizeBhajanTitle(row.title));
      if (!masterId) {
        const key = normalizeTitleKey(row.title);
        // Two differently written catalogue titles share this key: do not guess between them.
        if (key && titlesByKey.has(key) && titlesByKey.get(key).size === 1) {
          masterId = byKey.get(key);
        }
      }
      if (!masterId) continue;
      if (!idsByMaster.has(masterId)) idsByMaster.set(masterId, []);
      idsByMaster.get(masterId).push(row.id);
      linked++;
    }

    await sequelize.transaction(async (transaction) => {
      for (const [masterId, ids] of idsByMaster) {
        for (let i = 0; i < ids.length; i += 500) {
          await sequelize.query(
            "UPDATE bhajans_submitted_v2 SET master_id = :masterId WHERE master_id IS NULL AND id IN (:ids)",
            { replacements: { masterId, ids: ids.slice(i, i + 500) }, transaction }
          );
        }
      }
      await sequelize.query(
        "INSERT INTO _app_meta (key, value) VALUES (:key, :value) ON CONFLICT(key) DO UPDATE SET value = :value",
        {
          replacements: { key: SUBMISSION_BACKFILL_KEY, value: new Date().toISOString() },
          transaction
        }
      );
    });
    if (submissions.length > 0) {
      console.log(
        `🔗 Linked ${linked} of ${submissions.length} earlier submissions to their Master Bank entry.`
      );
    }
    return { linked, unlinked: submissions.length - linked };
  } catch (err) {
    console.error("Linking earlier submissions to the Master Bank failed:", err.message);
    return null;
  }
}

async function ensureMasterBhajanSchema() {
  try {
    const [columns] = await sequelize.query("PRAGMA table_info(master_bhajans)");
    if (columns && !columns.some((col) => col.name === "lyrics")) {
      await sequelize.query("ALTER TABLE master_bhajans ADD COLUMN lyrics TEXT");
    }
    if (columns && !columns.some((col) => col.name === "raga_notes")) {
      await sequelize.query("ALTER TABLE master_bhajans ADD COLUMN raga_notes TEXT");
    }
    if (columns && !columns.some((col) => col.name === "sheet_filename")) {
      await sequelize.query("ALTER TABLE master_bhajans ADD COLUMN sheet_filename VARCHAR(255)");
    }
    if (columns && !columns.some((col) => col.name === "recording_url")) {
      await sequelize.query("ALTER TABLE master_bhajans ADD COLUMN recording_url VARCHAR(500)");
    }
    if (columns && !columns.some((col) => col.name === "is_active")) {
      await sequelize.query("ALTER TABLE master_bhajans ADD COLUMN is_active BOOLEAN DEFAULT 1");
    }
    // The title and words in Devanagari (multilingual module L9): additive columns.
    for (const [name, type] of [
      ["title_deva", "VARCHAR(255)"],
      ["lyrics_deva", "TEXT"],
      ["lyrics_deva_from", "VARCHAR(32)"],
      ["lyrics_deva_checked_at", "DATETIME"],
      ["lyrics_deva_by", "VARCHAR(100)"]
    ]) {
      if (columns && !columns.some((col) => col.name === name)) {
        await sequelize.query(`ALTER TABLE master_bhajans ADD COLUMN ${name} ${type}`);
      }
    }
    // Provenance for the start-up sync (see syncMasterBhajans). The default is "admin":
    // a row of unknown origin belongs to the database and the sync never touches it.
    const addOrigin = columns && !columns.some((col) => col.name === "origin");
    const addAdminModified = columns && !columns.some((col) => col.name === "admin_modified");
    if (addOrigin) {
      await sequelize.query(
        "ALTER TABLE master_bhajans ADD COLUMN origin VARCHAR(10) NOT NULL DEFAULT 'admin'"
      );
    }
    if (addAdminModified) {
      await sequelize.query(
        "ALTER TABLE master_bhajans ADD COLUMN admin_modified BOOLEAN NOT NULL DEFAULT 0"
      );
    }
    if (addOrigin || addAdminModified) {
      await classifyExistingMasterRows({ markOrigin: addOrigin, markEdits: addAdminModified });
    }
    await sequelize.query(
      "CREATE INDEX IF NOT EXISTS idx_master_bhajans_is_active ON master_bhajans(is_active)"
    );
    await sequelize.query(
      "CREATE INDEX IF NOT EXISTS idx_master_bhajans_title_nocase ON master_bhajans(title COLLATE NOCASE)"
    );
    await sequelize.query(
      "CREATE INDEX IF NOT EXISTS idx_master_bhajans_deity ON master_bhajans(deity)"
    );
  } catch (err) {
    console.error("MasterBhajan schema check failed:", err.message);
  }
}

// master_bhajans.json is the curated Prashanti Mandir catalogue. The rows it lists are "seed"
// rows; rows created in the app are "admin" rows and belong to the database.
const MASTER_SEED_FILE = path.join(__dirname, "..", "master_bhajans.json");
const SEED_CONTENT_FIELDS = [
  "title",
  "deity",
  "level",
  "tempo",
  "raga",
  "raga_notes",
  "shruti",
  "shruti_female",
  "language",
  "lyrics",
  "sheet_filename",
  "recording_url"
];
// What a catalogue change refreshes in a seed row no admin has corrected: everything but the recording link, which
// only fills a bhajan that has none (a link given on the site, by an admin or by scripts/link-youtube-recordings.js,
// stays: 2026-12-02).
const SEED_REFRESHED_FIELDS = SEED_CONTENT_FIELDS.filter((field) => field !== "recording_url");
const SEED_CHUNK_SIZE = 70;

function readMasterSeed() {
  if (!fs.existsSync(MASTER_SEED_FILE)) return null;
  const rawJson = fs.readFileSync(MASTER_SEED_FILE, "utf8");
  return {
    contentHash: crypto.createHash("sha256").update(rawJson).digest("hex"),
    data: JSON.parse(rawJson)
  };
}

function normalizeSeedDeity(deity) {
  if (!deity) return deity;
  const seenDeities = new Set();
  deity.split(/[,;&\/]+/).forEach((s) => {
    const t = s.trim();
    const l = t.toLowerCase();
    if (l === "anjaneya" || l === "aanjaneya" || l === "hanuman" || l === "maruti" || l === "maruthi") {
      seenDeities.add("Hanuman");
    } else if (l === "vittala" || l === "vithhala" || l === "vithala" || l === "vitthala") {
      seenDeities.add("Vitthala");
    } else if (l === "devi" || l === "mata") {
      seenDeities.add("Mata");
    } else if (l === "sarva dharma" || l === "sarvadharma") {
      seenDeities.add("SarvaDharma");
    } else if (t) {
      seenDeities.add(t);
    }
  });
  return Array.from(seenDeities).join(", ");
}

// The catalogue content of one seed row, exactly as the sync writes it.
function prepareSeedRow(item) {
  return {
    id: item.id,
    title: item.title,
    deity: normalizeSeedDeity(item.deity),
    level: item.level || null,
    tempo: item.tempo || null,
    raga: item.raga || null,
    raga_notes: item.raga_notes || null,
    shruti: item.shruti || null,
    shruti_female: item.shruti_female || null,
    language: item.language || null,
    lyrics: item.lyrics || null,
    sheet_filename: item.sheet_filename || null,
    recording_url: item.recording_url || null
  };
}

async function readStoredSeedHash(transaction) {
  await sequelize.query(
    "CREATE TABLE IF NOT EXISTS _app_meta (key VARCHAR(100) PRIMARY KEY, value TEXT)",
    { transaction }
  );
  const [metaRows] = await sequelize.query(
    "SELECT value FROM _app_meta WHERE key = 'master_bhajans_sha256' LIMIT 1",
    { transaction }
  );
  return metaRows && metaRows[0] ? metaRows[0].value : null;
}

// Runs once, when the provenance columns are added to an existing database. Ids listed in
// master_bhajans.json become seed rows; everything else (super-admin additions, entries from
// older catalogues) stays an admin row. A seed row whose content differs from the file is marked as
// edited, so the sync that follows (and later catalogue updates) never overwrites it.
// If the database was last synced from this same file, such a row can only be an admin correction.
// If it was synced from an older file (production at its first start-up on this code: release plan
// S1.1, 2026-12-06), a difference may also be a catalogue change; it is still kept, because undoing
// an admin's correction loses work and keeping an old catalogue text loses none (an admin can take
// the new text from the file later). The recording link is not compared: the sync only fills an
// empty link and never overwrites one, so a link needs no protection.
async function classifyExistingMasterRows({ markOrigin, markEdits }) {
  const seed = readMasterSeed();
  if (!seed) return;
  const seedIds = seed.data.map((item) => item.id);
  if (markOrigin && seedIds.length) {
    await MasterBhajan.update({ origin: "seed" }, { where: { id: { [Op.in]: seedIds } } });
  }
  if (!markEdits) return;
  const sameFile = (await readStoredSeedHash()) === seed.contentHash;

  const rows = await MasterBhajan.findAll({
    attributes: ["id", ...SEED_REFRESHED_FIELDS],
    where: { id: { [Op.in]: seedIds }, origin: "seed" },
    raw: true
  });
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const same = (a, b) => (a == null ? "" : String(a)) === (b == null ? "" : String(b));
  const editedIds = [];
  for (const item of seed.data) {
    const row = byId.get(Number(item.id));
    if (!row) continue;
    const expected = prepareSeedRow(item);
    if (SEED_REFRESHED_FIELDS.some((field) => !same(row[field], expected[field]))) {
      editedIds.push(row.id);
    }
  }
  if (editedIds.length) {
    await MasterBhajan.update({ admin_modified: true }, { where: { id: { [Op.in]: editedIds } } });
    console.log(
      sameFile
        ? `📝 Master Bhajan Bank: ${editedIds.length} admin-corrected bhajans keep their corrections.`
        : `📝 Master Bhajan Bank: ${editedIds.length} bhajans differ from the catalogue file (last synced from an older one); kept as they are, as corrections.`
    );
  }
}

// Keeps the seed rows in step with master_bhajans.json without undoing admin work:
// - seed rows missing from the database are inserted (every boot);
// - only when the file itself changed: seed rows no admin has edited get the new content, and
//   unedited seed rows the file no longer lists are archived;
// - is_active of an existing row is never changed back, so archive and restore decisions stick;
// - admin rows (added in the app) are never touched.
async function syncMasterBhajans() {
  try {
    const seed = readMasterSeed();
    if (!seed) {
      console.log("ℹ️ master_bhajans.json not found, skipping Master Bhajan sync.");
      return;
    }
    const { contentHash, data } = seed;
    const seedIds = data.map((item) => item.id);

    const result = await sequelize.transaction(async (transaction) => {
      const fileChanged = (await readStoredSeedHash(transaction)) !== contentHash;
      const existing = await MasterBhajan.findAll({
        attributes: ["id", "origin", "admin_modified"],
        where: { id: { [Op.in]: seedIds } },
        raw: true,
        transaction
      });
      const byId = new Map(existing.map((row) => [Number(row.id), row]));
      const inserts = data
        .filter((item) => !byId.has(Number(item.id)))
        .map((item) => ({
          ...prepareSeedRow(item),
          is_active: true,
          origin: "seed",
          admin_modified: false
        }));
      if (!fileChanged && inserts.length === 0) return null;

      const updates = fileChanged
        ? data
            .filter((item) => {
              const row = byId.get(Number(item.id));
              return row && row.origin === "seed" && !row.admin_modified;
            })
            .map(prepareSeedRow)
        : [];

      for (let i = 0; i < inserts.length; i += SEED_CHUNK_SIZE) {
        await MasterBhajan.bulkCreate(inserts.slice(i, i + SEED_CHUNK_SIZE), { transaction });
      }
      for (let i = 0; i < updates.length; i += SEED_CHUNK_SIZE) {
        await MasterBhajan.bulkCreate(updates.slice(i, i + SEED_CHUNK_SIZE), {
          updateOnDuplicate: SEED_REFRESHED_FIELDS,
          transaction
        });
      }

      // A recording link in the file reaches every seed bhajan that has none yet, corrected by an admin or not; a link
      // given on the site stays (2026-12-02).
      let linked = 0;
      if (fileChanged) {
        for (const item of data) {
          const row = byId.get(Number(item.id));
          if (!item.recording_url || !row || row.origin !== "seed") continue;
          const [n] = await MasterBhajan.update(
            { recording_url: item.recording_url },
            { where: { id: item.id, [Op.or]: [{ recording_url: null }, { recording_url: "" }] }, transaction }
          );
          linked += n;
        }
      }

      let archived = 0;
      if (fileChanged) {
        [archived] = await MasterBhajan.update(
          { is_active: false },
          {
            where: {
              origin: "seed",
              admin_modified: false,
              is_active: true,
              id: { [Op.notIn]: seedIds }
            },
            transaction
          }
        );
        await sequelize.query(
          "INSERT INTO _app_meta (key, value) VALUES ('master_bhajans_sha256', :hash) ON CONFLICT(key) DO UPDATE SET value = :hash",
          { replacements: { hash: contentHash }, transaction }
        );
      }
      return {
        fileChanged,
        inserted: inserts.length,
        updated: updates.length,
        archived,
        linked,
        keptEdits: fileChanged
          ? existing.filter((row) => row.origin === "seed" && row.admin_modified).length
          : 0,
        idClashes: fileChanged ? existing.filter((row) => row.origin !== "seed").length : 0
      };
    });
    if (!result) return;

    try {
      const { invalidateMasterCache } = require("./catalogCache");
      invalidateMasterCache();
    } catch (_) {}

    const activeCount = await MasterBhajan.count({ where: { is_active: true } });
    console.log(
      `✅ Master Bhajan Bank synchronized: ${activeCount} active bhajans ` +
        `(${result.inserted} added, ${result.updated} refreshed, ${result.archived} archived, ` +
        `${result.keptEdits} admin corrections kept` +
        (result.linked ? `, ${result.linked} given the catalogue's recording link` : "") +
        `).`
    );
    if (result.idClashes > 0) {
      console.warn(
        `⚠️ Master Bhajan Bank: ${result.idClashes} ids in master_bhajans.json belong to bhajans added in the app; those catalogue entries were not applied.`
      );
    }
  } catch (error) {
    console.error("Error synchronizing master bhajans:", error);
  }
}

// Before anything reads live_streams: the model selects these columns (audit P3.3).
async function ensureLiveStreamColumns() {
  try {
    const [columns] = await sequelize.query("PRAGMA table_info(live_streams)");
    if (!columns.length) return;
    if (!columns.some((column) => column.name === "ingest_token_hash")) {
      await sequelize.query("ALTER TABLE live_streams ADD COLUMN ingest_token_hash VARCHAR(64)");
    }
    if (!columns.some((column) => column.name === "end_reason")) {
      await sequelize.query("ALTER TABLE live_streams ADD COLUMN end_reason VARCHAR(30)");
    }
    await sequelize.query("CREATE INDEX IF NOT EXISTS idx_live_streams_token_hash ON live_streams(ingest_token_hash)");
  } catch (err) {
    console.error("[Database] Could not add the live stream resume columns:", err && err.message);
  }
}

// A session cancelled or moved, and who plays (release plan S8d, S8e): additive columns of session_meta.
async function ensureSessionMetaColumns() {
  try {
    const [columns] = await sequelize.query("PRAGMA table_info(session_meta)");
    const wanted = [
      ["cancelled_at", "DATETIME"],
      ["cancel_note", "VARCHAR(250)"],
      ["moved_to", "DATE"],
      ["cancelled_entries", "TEXT"],
      ["accompanists", "TEXT"]
    ];
    for (const [name, type] of wanted) {
      if (!columns.some((column) => column.name === name)) {
        await sequelize.query(`ALTER TABLE session_meta ADD COLUMN ${name} ${type}`);
      }
    }
  } catch (err) {
    // Logged, not fatal here: verifySchema (after every step) stops the start-up if a column is still missing.
    console.error("[Database] Could not add the session columns:", err && err.message);
  }
}

async function ensureSingerGenderColumn() {
  try {
    const [columns] = await sequelize.query("PRAGMA table_info(singer_dictionary)");
    if (!columns.some((column) => column.name === "gender")) {
      await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN gender VARCHAR(20)");
    }
  } catch (err) {
    // Logged, not fatal here: verifySchema (after every step) stops the start-up if a column is still missing.
    console.error("[Database] Could not add the singers' gender column:", err && err.message);
  }
}

async function ensureSingerPinColumn() {
  try {
    const [columns] = await sequelize.query("PRAGMA table_info(singer_dictionary)");
    if (!columns.some((column) => column.name === "pin")) {
      await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN pin VARCHAR(255)");
    }
    if (!columns.some((column) => column.name === "pin_set_at")) {
      await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN pin_set_at DATETIME");
    }
    if (!columns.some((column) => column.name === "last_login_at")) {
      await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN last_login_at DATETIME");
    }
    if (!columns.some((column) => column.name === "auth_token")) {
      await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN auth_token VARCHAR(255)");
    }
    if (!columns.some((column) => column.name === "preferred_scale")) {
      await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN preferred_scale VARCHAR(50)");
    }
    if (!columns.some((column) => column.name === "failed_attempts")) {
      await sequelize.query(
        "ALTER TABLE singer_dictionary ADD COLUMN failed_attempts INTEGER DEFAULT 0"
      );
    }
    if (!columns.some((column) => column.name === "locked_until")) {
      await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN locked_until DATETIME");
    }
    if (!columns.some((column) => column.name === "unavailable_dates")) {
      await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN unavailable_dates TEXT");
    }
    // PIN safety (audit P2.6): additive columns only.
    const pinSafety = [
      ["pin_version", "INTEGER NOT NULL DEFAULT 0"],
      ["pin_failed_at", "DATETIME"],
      ["setup_code_hash", "VARCHAR(255)"],
      ["setup_code_expires_at", "DATETIME"],
      ["trusted_device_hash", "VARCHAR(255)"],
      // The singer's language (multilingual module L0): "en" | "hi" | "gu", null until they choose.
      ["preferred_language", "VARCHAR(5)"],
      // Not singing these days (release plan S8a): everyone starts active.
      ["is_active", "BOOLEAN NOT NULL DEFAULT 1"]
    ];
    for (const [name, type] of pinSafety) {
      if (!columns.some((column) => column.name === name)) {
        await sequelize.query(`ALTER TABLE singer_dictionary ADD COLUMN ${name} ${type}`);
      }
    }
  } catch (err) {
    // Logged, not fatal here: verifySchema (after every step) stops the start-up if a column is still missing.
    console.error("[Database] Could not add the singers' PIN columns:", err && err.message);
  }
}

// Release plan S1.3: after the start-up changes, every column the code reads must exist. Without
// this check a half-finished upgrade passed /healthz and singers met "no such column" errors.
// A gap in a table the app cannot work without stops the start-up (the copy taken before the
// upgrade, S1.2, is there to go back to); a gap elsewhere is logged loudly and the app goes on.
const CORE_TABLES = new Set([
  "singer_dictionary",
  "bhajans_submitted_v2",
  "master_bhajans",
  "admin_users",
  "session_permissions",
  "session_meta",
  "deity_rules_v4"
]);

async function verifySchema() {
  const gaps = [];
  for (const model of Object.values(sequelize.models)) {
    const table = model.getTableName();
    const tableName = typeof table === "string" ? table : table.tableName;
    const [columns] = await sequelize.query(`PRAGMA table_info("${String(tableName).replace(/"/g, '""')}")`);
    const present = new Set(columns.map((column) => column.name));
    const missing = Object.values(model.rawAttributes)
      .filter((attr) => !(attr.type && attr.type.key === "VIRTUAL"))
      .map((attr) => attr.field || attr.fieldName)
      .filter((field) => !present.has(field));
    if (columns.length === 0) gaps.push({ table: tableName, missing: ["(the whole table)"] });
    else if (missing.length) gaps.push({ table: tableName, missing });
  }
  if (!gaps.length) return gaps;
  const words = gaps.map((gap) => `${gap.table}: ${gap.missing.join(", ")}`).join("; ");
  if (gaps.some((gap) => CORE_TABLES.has(gap.table))) {
    throw new Error(`The database is missing columns the app needs (${words}). Start-up stopped.`);
  }
  console.error(`[Database] Columns missing after start-up (the pages that use them will fail): ${words}`);
  return gaps;
}

async function initDeityRules() {
  try {
    const { VALID_DEITIES } = require("../config/constants");
    const defaultDeities = VALID_DEITIES;

    const existing = await DeityRule.findAll({
      where: { session_date: "default" },
      attributes: ["deity_name"],
      raw: true
    });
    const existingSet = new Set(existing.map((r) => r.deity_name));
    const missing = defaultDeities.filter((d) => !existingSet.has(d));

    if (missing.length > 0) {
      await DeityRule.bulkCreate(
        missing.map((deity) => ({
          session_date: "default",
          deity_name: deity,
          min_required: 0,
          max_allowed: 2
        })),
        { ignoreDuplicates: true }
      );
    }
  } catch (error) {
    console.error("Error initializing deity rules:", error);
  }
}

async function migrateLegacySubmissions() {
  try {
    const count = await BhajanSubmission.count();
    if (count !== 0) return;

    const [oldData] = await sequelize.query("SELECT * FROM bhajan_submissions");
    if (!oldData || oldData.length === 0) return;

    const mappedData = oldData.map((row) => {
      const migratedRow = { ...row };
      delete migratedRow.id;
      return migratedRow;
    });

    await BhajanSubmission.bulkCreate(mappedData);
    console.log(`✅ Migrated ${oldData.length} records.`);
  } catch {
    // Ignore if legacy table does not exist
  }
}

async function normalizeDeityNames() {
  try {
    await MasterBhajan.update({ deity: "SarvaDharma" }, { where: { deity: "Sarva dharma" } });
    await BhajanSubmission.update({ deity: "SarvaDharma" }, { where: { deity: "Sarva dharma" } });

    // Only scan rows containing legacy misspellings (excluding already-normalized exact 'Vitthala')
    const [mbRows] = await sequelize.query(`
      SELECT id, deity FROM master_bhajans
      WHERE deity IS NOT NULL
        AND deity != 'Vitthala'
        AND (LOWER(deity) LIKE '%vittala%' OR LOWER(deity) LIKE '%vithhala%' OR LOWER(deity) LIKE '%vithala%')
    `);
    for (const r of mbRows) {
      const parts = (r.deity || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const normalized = parts
        .map((p) => {
          const low = p.toLowerCase();
          if (low === "vittala" || low === "vithhala" || low === "vithala" || low === "vitthala") {
            return "Vitthala";
          }
          return p;
        })
        .join(", ");
      if (normalized !== r.deity) {
        await sequelize.query(`UPDATE master_bhajans SET deity = :deity WHERE id = :id`, {
          replacements: { deity: normalized, id: r.id }
        });
      }
    }

    await sequelize.query(`
      UPDATE bhajans_submitted_v2
      SET deity = 'Vitthala'
      WHERE LOWER(TRIM(deity)) IN ('vittala', 'vithhala', 'vithala')
    `);
  } catch (error) {
    console.error("Error normalizing deities:", error);
  }
}

async function ensureAdminUserColumns() {
  try {
    const [columns] = await sequelize.query("PRAGMA table_info(admin_users)");
    if (columns && !columns.some((col) => col.name === "title")) {
      await sequelize.query("ALTER TABLE admin_users ADD COLUMN title VARCHAR(255) DEFAULT ''");
    }
    if (columns && !columns.some((col) => col.name === "singer_id")) {
      await sequelize.query("ALTER TABLE admin_users ADD COLUMN singer_id INTEGER NULL");
    }
  } catch (err) {
    console.error("Column check failed for admin_users:", err.message);
  }
}

async function ensureActivityTables() {
  try {
    await sequelize.query("DROP TABLE IF EXISTS user_presence_backup");
    await sequelize.query("DROP TABLE IF EXISTS activity_logs_backup");
    await ActivityLog.sync();
    await UserPresence.sync();

    const [actCols] = await sequelize.query("PRAGMA table_info(activity_logs)");
    if (actCols && !actCols.some((col) => col.name === "session_id")) {
      await sequelize.query(
        "ALTER TABLE activity_logs ADD COLUMN session_id VARCHAR(255) DEFAULT ''"
      );
    }

    const [presCols] = await sequelize.query("PRAGMA table_info(user_presence)");
    if (presCols && !presCols.some((col) => col.name === "session_id")) {
      await sequelize.query(
        "ALTER TABLE user_presence ADD COLUMN session_id VARCHAR(255) DEFAULT ''"
      );
    }
  } catch (err) {
    console.error("Activity tables check failed:", err.message);
  }
}

async function ensureNotificationTables() {
  try {
    await Notification.sync();
    await NotificationRead.sync();
    await PushSubscription.sync();
    await Bulletin.sync();
    // A bulletin's Hindi and Gujarati text (multilingual module L7): one additive column.
    const [bulletinCols] = await sequelize.query("PRAGMA table_info(bulletins)");
    if (bulletinCols && !bulletinCols.some((col) => col.name === "translations")) {
      await sequelize.query("ALTER TABLE bulletins ADD COLUMN translations TEXT");
    }
    // The language a phone's pushes are in (multilingual module L8): one additive column.
    const [pushCols] = await sequelize.query("PRAGMA table_info(push_subscriptions)");
    if (pushCols && !pushCols.some((col) => col.name === "locale")) {
      await sequelize.query("ALTER TABLE push_subscriptions ADD COLUMN locale VARCHAR(5)");
    }
    // The kinds of push a phone turned off (release plan S7a): one additive column.
    if (pushCols && !pushCols.some((col) => col.name === "muted")) {
      await sequelize.query("ALTER TABLE push_subscriptions ADD COLUMN muted TEXT");
    }
    await BhajanReport.sync();
    await SingerBookmark.sync();
    await SessionAudio.sync();
    await SessionAudioTimestamp.sync();

    const [repCols] = await sequelize.query("PRAGMA table_info(bhajan_reports)");
    if (repCols && !repCols.some((col) => col.name === "singer_id")) {
      await sequelize.query("ALTER TABLE bhajan_reports ADD COLUMN singer_id INTEGER");
      await sequelize.query(
        "CREATE INDEX IF NOT EXISTS idx_bhajan_reports_singer_id ON bhajan_reports(singer_id)"
      );
    }
    if (repCols && !repCols.some((col) => col.name === "report_type")) {
      await sequelize.query(
        "ALTER TABLE bhajan_reports ADD COLUMN report_type TEXT NOT NULL DEFAULT 'bhajan'"
      );
    }
    if (repCols && !repCols.some((col) => col.name === "page_context")) {
      await sequelize.query("ALTER TABLE bhajan_reports ADD COLUMN page_context TEXT");
    }
    await sequelize.query(
      "CREATE INDEX IF NOT EXISTS idx_bhajan_reports_type ON bhajan_reports(report_type)"
    );

    console.log("✅ Notification, bulletin, report & singer bookmark tables ready.");
  } catch (err) {
    console.error("Notification tables check failed:", err.message);
  }
}

async function ensureDatabaseIndexes() {
  const indexStatements = [
    "CREATE INDEX IF NOT EXISTS idx_sub_session_date ON bhajans_submitted_v2(session_date)",
    "CREATE INDEX IF NOT EXISTS idx_sub_singer_name ON bhajans_submitted_v2(singer_name COLLATE NOCASE)",
    "CREATE INDEX IF NOT EXISTS idx_sub_partner_name ON bhajans_submitted_v2(partner_name COLLATE NOCASE)",
    "CREATE INDEX IF NOT EXISTS idx_sub_date_title ON bhajans_submitted_v2(session_date, title)",
    "CREATE INDEX IF NOT EXISTS idx_sub_title_nocase ON bhajans_submitted_v2(title COLLATE NOCASE)",
    "CREATE INDEX IF NOT EXISTS idx_singers_name ON singer_dictionary(name COLLATE NOCASE)",
    "CREATE INDEX IF NOT EXISTS idx_bhajan_reports_status_created ON bhajan_reports(status, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_bhajan_reports_reporter_name ON bhajan_reports(reporter_name COLLATE NOCASE)",
    "CREATE INDEX IF NOT EXISTS idx_push_sub_device_id ON push_subscriptions(device_id)",
    "CREATE INDEX IF NOT EXISTS idx_push_sub_singer_enabled ON push_subscriptions(singer_id, enabled)",
    "CREATE INDEX IF NOT EXISTS idx_notifications_target_created ON notifications(target_singer_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON notifications(created_at)",
    "CREATE INDEX IF NOT EXISTS idx_notif_reads_device_notif ON notification_reads(device_id, notification_id)",
    "CREATE INDEX IF NOT EXISTS idx_bulletins_status_pin_pub ON bulletins(status, is_pinned, published_at)",
    "CREATE INDEX IF NOT EXISTS idx_activity_logs_session_created ON activity_logs(session_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_activity_logs_ip_created ON activity_logs(ip_address, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_activity_logs_username_created ON activity_logs(username, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at)",
    "CREATE INDEX IF NOT EXISTS idx_user_presence_last_seen ON user_presence(last_seen_at)",
    "CREATE INDEX IF NOT EXISTS idx_singer_bookmarks_singer ON singer_bookmarks(singer_id)",
    "CREATE INDEX IF NOT EXISTS idx_sessions_expires ON Sessions(expires)",
    "CREATE INDEX IF NOT EXISTS idx_session_perm_date ON session_permissions(date)",
    "CREATE INDEX IF NOT EXISTS idx_session_audios_date ON session_audios(session_date)",
    "CREATE INDEX IF NOT EXISTS idx_session_audio_ts_audio ON session_audio_timestamps(session_audio_id)",
    "CREATE INDEX IF NOT EXISTS idx_admin_users_username ON admin_users(username COLLATE NOCASE)",
    "CREATE INDEX IF NOT EXISTS idx_diwali_part_lead ON diwali_participants(lead_name COLLATE NOCASE)",
    "CREATE INDEX IF NOT EXISTS idx_diwali_bhajans_title ON diwali_participant_bhajans(bhajan_title COLLATE NOCASE)"
  ];

  for (const sql of indexStatements) {
    try {
      await sequelize.query(sql);
    } catch (_) {
      // Safe if an optional table (e.g. Sessions before sync) does not yet exist
    }
  }
  await ensureSessionAudioUniqueDate();
}

// One published recording per session date (audit P3.6): the app reads "the" row of a date, so a second row
// was never shown. The unique index is made only when no date has two rows already (it would fail, and a
// second row may hold a link worth keeping); otherwise the start-up names the dates, every time, until an
// admin removes the extra row. Publishing itself runs in a transaction, which makes no new duplicates.
async function ensureSessionAudioUniqueDate() {
  try {
    const [dups] = await sequelize.query(
      "SELECT session_date, COUNT(*) AS n FROM session_audios GROUP BY session_date HAVING COUNT(*) > 1"
    );
    if (dups.length) {
      console.warn(
        `⚠️  [Database] session_audios has more than one row for ${dups.map((d) => d.session_date).join(", ")}: one recording per date is not enforced until the extra rows are removed.`
      );
      return false;
    }
    await sequelize.query(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_session_audios_date_unique ON session_audios(session_date)"
    );
    return true;
  } catch (err) {
    console.error("[Database] Could not make session dates unique in session_audios:", err && err.message);
    return false;
  }
}

async function repairEscapedBulletinTitles() {
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS _app_meta (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT
      )
    `);

    const [metaRows] = await sequelize.query(
      "SELECT value FROM _app_meta WHERE key = 'bulletin_title_entity_cleanup_v1' LIMIT 1"
    );
    if (metaRows && metaRows[0] && metaRows[0].value === "1") {
      return;
    }

    const entityWhereClause =
      "(title LIKE '%&#039;%' OR title LIKE '%&#39;%' OR title LIKE '%&amp;%' OR title LIKE '%&quot;%' OR title LIKE '%&lt;%' OR title LIKE '%&gt;%')";

    await sequelize.transaction(async (t) => {
      const [bulletinRows] = await sequelize.query(
        `SELECT id, title FROM bulletins WHERE ${entityWhereClause}`,
        { transaction: t }
      );
      for (const row of bulletinRows) {
        const decoded = decodeHtmlEntities(row.title);
        if (decoded !== row.title) {
          await sequelize.query("UPDATE bulletins SET title = :title WHERE id = :id", {
            replacements: { title: decoded, id: row.id },
            transaction: t
          });
        }
      }

      const [notificationRows] = await sequelize.query(
        `SELECT id, title FROM notifications WHERE type = 'bulletin_published' AND ${entityWhereClause}`,
        { transaction: t }
      );
      for (const row of notificationRows) {
        const decoded = decodeHtmlEntities(row.title);
        if (decoded !== row.title) {
          await sequelize.query("UPDATE notifications SET title = :title WHERE id = :id", {
            replacements: { title: decoded, id: row.id },
            transaction: t
          });
        }
      }

      await sequelize.query(
        "INSERT INTO _app_meta (key, value) VALUES ('bulletin_title_entity_cleanup_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
        { transaction: t }
      );
    });
  } catch (error) {
    console.error("Error repairing escaped bulletin titles:", error);
  }
}

// Once (audit P2.6 review): an admin's link to a singer profile was once guessed from names (any singer
// whose name contained the admin's, or a profile made on the spot), and it opens that singer's hub with
// no PIN. Links whose names match exactly stay; the others are removed and written to the audit log, so a
// super admin can set a deliberate one again on the admin's page.
async function reviewAdminSingerLinks() {
  const KEY = "admin_singer_links_reviewed_v1";
  try {
    await sequelize.query("CREATE TABLE IF NOT EXISTS _app_meta (key VARCHAR(100) PRIMARY KEY, value TEXT)");
    const [done] = await sequelize.query("SELECT value FROM _app_meta WHERE key = :key LIMIT 1", { replacements: { key: KEY } });
    if (done && done[0] && done[0].value === "1") return;
    const AdminAuditLog = require("../models/AdminAuditLog");
    const { normalizeName } = require("./helpers");
    const linked = await AdminUser.findAll({ where: { singer_id: { [Op.ne]: null } } });
    for (const admin of linked) {
      const singer = await Singer.findByPk(admin.singer_id);
      if (singer && normalizeName(singer.name) === normalizeName(admin.display_name)) continue;
      await admin.update({ singer_id: null });
      await AdminAuditLog.create({
        admin_id: null,
        admin_name: "start-up check",
        admin_role: "",
        action: "ADMIN_SINGER_UNLINK",
        target: `admin ${admin.id} (${admin.display_name})`,
        details: singer
          ? `was linked to singer ${singer.id} (${singer.name}), whose name does not match`
          : `was linked to singer ${admin.singer_id}, which no longer exists`
      });
    }
    await sequelize.query(
      "INSERT INTO _app_meta (key, value) VALUES (:key, '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
      { replacements: { key: KEY } }
    );
  } catch (err) {
    console.error("Admin-singer link review failed:", err.message);
  }
}

// Start-up only. It also marks live streams as ended and starts the timers, so it must never
// run from a request.
async function initializeDatabase() {
  const backupService = require("./backupService");
  // Only a deployed version (Railway's commit) takes the copy before the upgrade (release plan S1.2).
  const version = process.env.NODE_ENV === "test" ? "" : backupService.deployedVersion();
  try {
    await ensureWalMode();
    await backupService.backUpBeforeUpgrade(version);
    await sequelize.sync();
    // Before anything reads submissions: the model selects this column.
    await ensureSubmissionMasterLink();
    await ensureLiveStreamColumns();
    await ensureSessionMetaColumns();
    // A stream still marked live was cut by this restart: its studio may resume it (audit P3.3).
    await LiveStream.update(
      { status: "offline", ended_at: new Date(), end_reason: "restart", updated_at: new Date() },
      { where: { status: "live" } }
    );
    await ensureAdminUserColumns();
    await ensureSingerGenderColumn();
    await ensureSingerPinColumn();
    await ensureActivityTables();
    await ensureNotificationTables();
    await ensureMasterBhajanSchema();
    const { runDiwaliMigration } = require("./diwaliMigration");
    await runDiwaliMigration();
    await ensureDatabaseIndexes();
    await verifySchema();

    await initializeSuperAdmin();
    await migrateLegacySubmissions();
    await syncMasterBhajans();
    await require("./devanagariWords").syncDevanagariWords();
    await backfillSubmissionMasterIds();
    await initDeityRules();
    await normalizeDeityNames();
    await repairEscapedBulletinTitles();
    await reviewAdminSingerLinks();

    if (process.env.NODE_ENV !== "test") {
      const { startSessionScheduler } = require("./sessionScheduler");
      startSessionScheduler();

      const { startNightlyBackupScheduler } = require("./backupService");
      startNightlyBackupScheduler();

      const { startRetentionSchedule } = require("./retentionService");
      startRetentionSchedule();
    }

    await backupService.recordStartedVersion(version);
    console.log("✅ Database initialization complete.");
  } catch (error) {
    console.error("Database initialization failed:", error);
    throw error;
  }
}

module.exports = {
  initializeDatabase,
  ensureSessionAudioUniqueDate,
  initializeSuperAdmin,
  reviewAdminSingerLinks,
  ensureWalMode,
  repairEscapedBulletinTitles,
  ensureMasterBhajanSchema,
  ensureSubmissionMasterLink,
  backfillSubmissionMasterIds,
  syncMasterBhajans,
  verifySchema
};