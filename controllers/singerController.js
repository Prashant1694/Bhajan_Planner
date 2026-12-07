const { Sequelize, Op } = require("sequelize");
const bcrypt = require("bcrypt");
const sequelize = require("../config/database");
const Singer = require("../models/Singer");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
const { timeSince, formatDateHuman, normalizeName, getLocalDateStr } = require("../services/helpers");
const { invalidateSingerCache } = require("../services/catalogCache");
const PinRules = require("../services/singerPinService");
const { recordAudit } = require("../services/auditLog");
const { serverFailed } = require("../services/errorResponse");
const { isInactive } = require("../services/notMarked");

// Rows whose column holds this name, ignoring case and surrounding spaces (how the Singers page
// already matches history to people).
function sameNameIn(column, name) {
  return {
    [Op.and]: [
      sequelize.where(
        sequelize.fn("lower", sequelize.fn("trim", sequelize.col(column))),
        String(name).trim().toLowerCase()
      )
    ]
  };
}

// The Thursdays still to come that a singer said in My Hub they will be away, soonest first (2026-12-07).
function awayAhead(singer, today) {
  try {
    const dates = JSON.parse(singer.unavailable_dates || "[]");
    if (!Array.isArray(dates)) return [];
    return [...new Set(dates.filter((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today))].sort();
  } catch {
    return [];
  }
}

// A setup code just issued: shown on this one page load, then gone from the session.
function takeSetupCodeNotice(req, res) {
  const notice = req.session && req.session.setupCodeNotice;
  if (!notice) return null;
  delete req.session.setupCodeNotice;
  res.set("Cache-Control", "no-store");
  return notice;
}

exports.showSingers = async (req, res) => {
  try {
    const [singers, stats] = await Promise.all([
      Singer.scope("withSecrets").findAll({
        order: [["name", "ASC"]],
        raw: true
      }),
      BhajanSubmission.findAll({
        attributes: [
          "singer_name",
          [Sequelize.fn("COUNT", Sequelize.col("id")), "total_sung"],
          [Sequelize.fn("MAX", Sequelize.col("session_date")), "last_sung"]
        ],
        group: ["singer_name"],
        raw: true
      })
    ]);

    const statsMap = new Map();
    stats.forEach((st) => {
      if (st.singer_name) {
        statsMap.set(st.singer_name.trim().toLowerCase(), {
          total_sung: parseInt(st.total_sung, 10) || 0,
          last_sung: st.last_sung
        });
      }
    });

    const existingNames = new Set(singers.map((s) => s.name.trim().toLowerCase()));
    const unrecordedSingers = [];

    stats.forEach((st) => {
      const lower = (st.singer_name || "").trim().toLowerCase();
      if (lower && !existingNames.has(lower)) {
        unrecordedSingers.push({
          id: null,
          name: st.singer_name.trim(),
          gender: null,
          pin: null,
          is_unrecorded: true,
          total_sung: parseInt(st.total_sung, 10) || 0,
          last_sung: st.last_sung
        });
      }
    });

    const today = getLocalDateStr();
    const allSingers = [
      ...singers.map((s) => {
        const lower = (s.name || "").trim().toLowerCase();
        const st = statsMap.get(lower) || { total_sung: 0, last_sung: null };
        return {
          ...s,
          is_inactive: isInactive(s),
          away_dates: awayAhead(s, today),
          has_pin: Boolean(s.pin),
          pin: undefined,
          setup_code_hash: undefined,
          trusted_device_hash: undefined,
          total_sung: st.total_sung,
          last_sung: st.last_sung,
          lastSungHuman: st.last_sung ? timeSince(st.last_sung) : "Never",
          formattedDate: st.last_sung ? formatDateHuman(st.last_sung) : "No sessions"
        };
      }),
      ...unrecordedSingers.map((s) => ({
        ...s,
        has_pin: false,
        lastSungHuman: s.last_sung ? timeSince(s.last_sung) : "Never",
        formattedDate: s.last_sung ? formatDateHuman(s.last_sung) : "No sessions"
      }))
    ];

    allSingers.sort((a, b) => a.name.localeCompare(b.name));

    const totalSingers = allSingers.length;
    const maleCount = allSingers.filter((s) => (s.gender || "").toLowerCase() === "male").length;
    const femaleCount = allSingers.filter(
      (s) => (s.gender || "").toLowerCase() === "female"
    ).length;
    const missingGenderCount = allSingers.filter((s) => !s.gender).length;
    const pinProtectedCount = singers.filter((s) => Boolean(s.pin)).length;
    const noPinCount = singers.length - pinProtectedCount;
    const activeSingersCount = allSingers.filter((s) => s.total_sung > 0).length;
    // Not singing these days (release plan S8a).
    const inactiveCount = singers.filter(isInactive).length;
    const awayCount = allSingers.filter((s) => s.away_dates && s.away_dates.length).length;

    res.render("singers", {
      singers: allSingers,
      metrics: {
        total: totalSingers,
        male: maleCount,
        female: femaleCount,
        missingGender: missingGenderCount,
        pinProtected: pinProtectedCount,
        noPin: noPinCount,
        active: activeSingersCount,
        inactive: inactiveCount,
        away: awayCount
      },
      pageTitle: "Singers Directory",
      initialSearch: String(req.query.search || "").trim().slice(0, 80),
      isAdminPage: true,
      page: "singers",
      pinResetSuccess: req.query.pin_reset === "success",
      pinSetSuccess: req.query.pin_set === "success",
      setupCodeNotice: takeSetupCodeNotice(req, res),
      csvImportedMessage: req.query.csv_imported || null,
      mergedMessage: req.query.merged ? String(req.query.merged).slice(0, 240) : null,
      deletedMessage: req.query.deleted ? String(req.query.deleted).slice(0, 240) : null,
      errorMessage: req.query.error || null
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] showSingers error:`, error);
    serverFailed(req, res, error, "load the singers");
  }
};

exports.showSingerDictionary = (req, res) => {
  res.redirect(301, "/admin/singers");
};

// The roster by name without regard to capitals or spaces (release plan S3.4: "asha patel" was added beside
// "Asha Patel", and her bhajans split between the two).
async function rosterByName() {
  const all = await Singer.findAll();
  return new Map(all.map((singer) => [normalizeName(singer.name), singer]));
}

exports.addSinger = async (req, res) => {
  try {
    const { name } = req.body;
    const gender = cleanGender(req.body.gender);
    if (name && name.trim()) {
      const typed = name.trim().replace(/\s+/g, " ");
      const singer = (await rosterByName()).get(normalizeName(typed)) || (await Singer.create({ name: typed, gender }));
      if (!singer.gender && gender) await singer.update({ gender });
      invalidateSingerCache();
    }
    res.redirect("/admin/singers");
  } catch (error) {
    console.error(`[Req ${req.id || ""}] addSinger error:`, error);
    serverFailed(req, res, error, "add the singer");
  }
};

// A rename also renames the singer in their past and planned bhajans (as lead or partner) and
// in the session recordings' bhajan list, all in one step. Only the directory entry used to
// change, which cut the singer off from their history.
exports.editSinger = async (req, res) => {
  try {
    const { name, gender } = req.body;
    const newName = String(name || "").trim();
    if (!newName) return res.redirect("/admin/singers");
    // The sheet's "Not singing these days" (release plan S8a); a form without the switch leaves it as it is.
    const setActive = req.body.has_active ? !(req.body.inactive === "1" || req.body.inactive === "on") : null;

    const id = Number(req.params.id);
    const outcome = await sequelize.transaction(async (transaction) => {
      const singer = await Singer.findByPk(id, { transaction });
      if (!singer) return { error: "Singer not found." };
      const oldName = singer.name;
      const before = { name: oldName, voice: singer.gender || "", active: !isInactive(singer) };

      if (normalizeName(oldName) !== normalizeName(newName)) {
        const clash = await Singer.findOne({
          where: { [Op.and]: [{ id: { [Op.ne]: id } }, sameNameIn("name", newName)] },
          transaction
        });
        if (clash) {
          return {
            error: `"${clash.name}" is already in the Singers Directory. Choose another name, or delete one of the two entries.`
          };
        }
      }

      await singer.update({ name: newName, gender: cleanGender(gender), ...(setActive === null ? {} : { is_active: setActive }) }, { transaction });
      if (oldName !== newName) {
        await BhajanSubmission.update(
          { singer_name: newName },
          { where: sameNameIn("singer_name", oldName), transaction }
        );
        await BhajanSubmission.update(
          { partner_name: newName },
          { where: sameNameIn("partner_name", oldName), transaction }
        );
        await SessionAudioTimestamp.update(
          { singer_name: newName },
          { where: sameNameIn("singer_name", oldName), transaction }
        );
      }
      const after = { name: newName, voice: singer.gender || "", active: setActive === null ? before.active : setActive };
      return { before, after };
    });

    if (outcome.error) {
      return res.redirect(`/admin/singers?error=${encodeURIComponent(outcome.error)}`);
    }
    invalidateSingerCache();
    // What changed, for the audit log (release plan S8).
    const { before, after } = outcome;
    const changes = [];
    if (before.name !== after.name) changes.push(`name: ${before.name} → ${after.name}`);
    if (before.voice !== after.voice) changes.push(`voice: ${before.voice || "not set"} → ${after.voice || "not set"}`);
    if (before.active !== after.active) changes.push(after.active ? "singing again" : "not singing these days");
    if (changes.length) await recordAudit(req, "SINGER_EDIT", `singer ${id} (${after.name})`, changes.join("; "));
    res.redirect("/admin/singers");
  } catch (error) {
    console.error(`[Req ${req.id || ""}] editSinger error:`, error);
    serverFailed(req, res, error, "save the singer");
  }
};

// Merging two singers (release plan S8c; services/singerMerge.js): the one kept gets the other's history, songbook,
// phones and tickets, and the other name leaves the list. Super admins only, as deleting a singer is.
exports.mergeSinger = async (req, res) => {
  try {
    const { mergeSingers } = require("../services/singerMerge");
    const body = req.body || {};
    const result = await mergeSingers({ fromId: body.from_id, fromName: body.from_name, intoId: body.into_id });
    if (result.error) return res.redirect(`/admin/singers?error=${encodeURIComponent(result.error)}`);
    invalidateSingerCache();
    const m = result.moved;
    await recordAudit(
      req,
      "SINGER_MERGE",
      `${result.fromId ? `singer ${result.fromId}` : "a name sung"} (${result.from}) into singer ${result.intoId} (${result.into})`,
      `${m.entries} bhajans sung, ${m.partnered} as the partner, ${m.markers} recording markers, ${m.songbook} songbook bhajans, ${m.phones} phones`
    );
    res.redirect(`/admin/singers?merged=${encodeURIComponent(`“${result.from}” is now part of “${result.into}”.`)}`);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] mergeSinger error:`, error);
    serverFailed(req, res, error, "merge the singers");
  }
};

// The singer's songbook entries go first: they point at the singer, and the database refused
// to delete a singer who had any. Past bhajans keep the name and stay in the history.
// Deleting a singer removes what the app keeps about them (release plan S9, services/singerRemoval.js); with
// "anonymise" their name in the lineups and the recordings' markers becomes "A former singer".
exports.deleteSinger = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const anonymise = ["1", "on", "true"].includes(String((req.body && req.body.anonymise) || ""));
    const { removeSinger } = require("../services/singerRemoval");
    const result = await removeSinger({ id, anonymise });
    invalidateSingerCache();
    if (!result) return res.redirect("/admin/singers");
    const { removed, renamed } = result;
    const counts = [
      `${removed.bookmarks} saved bhajans`,
      `${removed.phones} phones`,
      `${removed.visits} visits`,
      `${removed.reports} reports`,
      `${removed.notifications} notifications`
    ];
    if (anonymise) counts.push(`${renamed.entries + renamed.partnered} lineup entries and ${renamed.markers} recording markers now "A former singer"`);
    await recordAudit(req, "SINGER_DELETE", `singer ${id} (${result.name})`, counts.join("; "));
    const message = anonymise
      ? `“${result.name}” and what the app kept about them are deleted; the lineups and recordings now say “A former singer”.`
      : `“${result.name}” and what the app kept about them are deleted; their bhajans stay in the lineups under their name.`;
    res.redirect(`/admin/singers?deleted=${encodeURIComponent(message)}`);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] deleteSinger error:`, error);
    serverFailed(req, res, error, "delete the singer");
  }
};

// ── Singer PINs (audit P2.6) ────────────────────────────────────────────────────────────────
// A singer creates their first PIN with a one-time setup code from a coordinator. The code is shown
// once to the admin (never put in a URL, which the activity log keeps) and stored only as a hash.
function wantsJson(req) {
  return Boolean(req.xhr || (req.headers.accept && req.headers.accept.includes("application/json")));
}

// Setup codes for every singer with no PIN at once, on a page to print and hand out (release plan S3.10: after the
// upgrade a singer cannot make a first PIN without one, and most had none). Super admins only, like one code. A
// singer whose code is still valid keeps it unless "replace" is asked for: a code given out keeps working. The
// codes are shown on this one page, never stored but as hashes.
exports.issueSetupCodesForAll = async (req, res) => {
  try {
    const replace = req.body && (req.body.replace === "1" || req.body.replace === "on");
    const now = Date.now();
    const singers = await Singer.scope("withSecrets").findAll({ where: { pin: null }, order: [["name", "ASC"]] });
    const issued = [];
    let kept = 0;
    for (const singer of singers) {
      const stillValid = singer.setup_code_hash && singer.setup_code_expires_at && new Date(singer.setup_code_expires_at).getTime() > now;
      if (stillValid && !replace) {
        kept++;
        continue;
      }
      const code = await issueSetupCode(singer);
      issued.push({ name: singer.name, code: code.code, expiresAt: code.expiresAt });
    }
    await recordAudit(req, "SINGER_SETUP_CODES", `${issued.length} singers`, replace ? "codes for every singer with no PIN (valid ones replaced)" : "codes for every singer with no PIN and no valid code");
    res.set("Cache-Control", "no-store");
    res.render("admin-setup-codes", {
      issued,
      kept,
      replace,
      pageTitle: "Setup codes",
      isAdminPage: true,
      page: "singers"
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] issueSetupCodesForAll error:`, error);
    serverFailed(req, res, error, "make the setup codes");
  }
};

// (A pause that someone caused by guessing codes ends, so the singer can use the new code at once.)
async function issueSetupCode(singer) {
  const issued = PinRules.newSetupCode();
  await singer.update({
    setup_code_hash: issued.hash,
    setup_code_expires_at: issued.expiresAt,
    failed_attempts: 0,
    pin_failed_at: null,
    locked_until: null
  });
  return issued;
}

function showSetupCodeOnce(req, res, singer, issued) {
  req.session.setupCodeNotice = { name: singer.name, code: issued.code, expiresAt: issued.expiresAt.toISOString() };
  req.session.save(() => res.redirect("/admin/singers"));
}

// Super admins (routes/singer.js), for a singer who has no PIN yet.
exports.issueSingerSetupCode = async (req, res) => {
  try {
    const singer = await Singer.scope("withSecrets").findByPk(req.params.id);
    if (!singer) {
      return wantsJson(req) ? res.status(404).json({ error: "Singer not found" }) : res.redirect("/admin/singers?error=Singer+not+found");
    }
    if (singer.pin) {
      const msg = "This singer already has a PIN. A super admin can reset it, which gives a new setup code.";
      return wantsJson(req) ? res.status(400).json({ error: msg }) : res.redirect(`/admin/singers?error=${encodeURIComponent(msg)}`);
    }
    const issued = await issueSetupCode(singer);
    await recordAudit(req, "SINGER_SETUP_CODE", `singer ${singer.id} (${singer.name})`, "one-time code for a first PIN");
    if (wantsJson(req)) {
      return res.json({ success: true, name: singer.name, code: issued.code, expiresAt: issued.expiresAt });
    }
    return showSetupCodeOnce(req, res, singer, issued);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] issueSingerSetupCode error:`, error);
    return wantsJson(req) ? res.status(500).json({ error: "Failed to create a setup code." }) : res.redirect("/admin/singers?error=Failed+to+create+a+setup+code");
  }
};

// Any admin: lifts a pause that wrong guesses caused (someone can keep a name paused on purpose). The
// PIN itself does not change.
exports.unlockSinger = async (req, res) => {
  try {
    const singer = await Singer.findByPk(req.params.id);
    if (!singer) {
      return wantsJson(req) ? res.status(404).json({ error: "Singer not found" }) : res.redirect("/admin/singers?error=Singer+not+found");
    }
    await singer.update({ failed_attempts: 0, pin_failed_at: null, locked_until: null });
    await recordAudit(req, "SINGER_UNPAUSE", `singer ${singer.id} (${singer.name})`, "sign-in pause lifted");
    return wantsJson(req) ? res.json({ success: true }) : res.redirect("/admin/singers");
  } catch (error) {
    console.error(`[Req ${req.id || ""}] unlockSinger error:`, error);
    return wantsJson(req) ? res.status(500).json({ error: "Failed to lift the pause." }) : res.redirect("/admin/singers?error=Failed+to+lift+the+pause");
  }
};

// Super admins: the PIN stops working at once, the singer's devices are signed out, and the admin
// gets a setup code for the singer's new PIN. (A reset used to leave the name open to anyone.)
exports.resetSingerPin = async (req, res) => {
  try {
    const { id } = req.params;
    const singer = await Singer.scope("withSecrets").findByPk(id);
    if (!singer) {
      if (wantsJson(req)) {
        return res.status(404).json({ error: "Singer not found" });
      }
      return res.redirect("/admin/singers?error=Singer+not+found");
    }
    await singer.update({
      pin: null,
      pin_set_at: null,
      pin_version: (Number(singer.pin_version) || 0) + 1,
      failed_attempts: 0,
      pin_failed_at: null,
      locked_until: null,
      trusted_device_hash: null
    });
    const issued = await issueSetupCode(singer);
    invalidateSingerCache();
    await recordAudit(req, "SINGER_PIN_RESET", `singer ${singer.id} (${singer.name})`, "PIN cleared, sessions ended, setup code given");
    if (wantsJson(req)) {
      return res.json({ success: true, message: `PIN reset for ${singer.name}`, code: issued.code, expiresAt: issued.expiresAt });
    }
    return showSetupCodeOnce(req, res, singer, issued);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] resetSingerPin error:`, error);
    if (wantsJson(req)) {
      return res.status(500).json({ error: "Failed to reset PIN." });
    }
    res.redirect("/admin/singers?error=Failed+to+reset+PIN");
  }
};

// Super admins only (setting someone's PIN lets you act as them). Signs out the singer's devices.
exports.setSingerPin = async (req, res) => {
  try {
    const { id } = req.params;
    const { pin } = req.body;
    const cleanPin = (pin || "").toString().trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: "PIN must be exactly 4 numeric digits." });
      }
      return res.redirect("/admin/singers?error=PIN+must+be+exactly+4+numeric+digits");
    }
    if (PinRules.isWeakPin(cleanPin)) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: PinRules.WEAK_PIN_MESSAGE });
      }
      return res.redirect(`/admin/singers?error=${encodeURIComponent(PinRules.WEAK_PIN_MESSAGE)}`);
    }
    const singer = await Singer.scope("withSecrets").findByPk(id);
    if (!singer) {
      if (wantsJson(req)) {
        return res.status(404).json({ error: "Singer not found" });
      }
      return res.redirect("/admin/singers?error=Singer+not+found");
    }
    const hashed = await bcrypt.hash(cleanPin, 10);
    await singer.update({
      pin: hashed,
      pin_set_at: new Date(),
      pin_version: (Number(singer.pin_version) || 0) + 1,
      setup_code_hash: null,
      setup_code_expires_at: null,
      failed_attempts: 0,
      pin_failed_at: null,
      locked_until: null,
      trusted_device_hash: null
    });
    invalidateSingerCache();
    await recordAudit(req, "SINGER_PIN_SET", `singer ${singer.id} (${singer.name})`, "PIN set by an admin, sessions ended");
    if (wantsJson(req)) {
      return res.json({ success: true, message: `PIN saved successfully for ${singer.name}` });
    }
    res.redirect("/admin/singers?pin_set=success");
  } catch (error) {
    console.error(`[Req ${req.id || ""}] setSingerPin error:`, error);
    if (wantsJson(req)) {
      return res.status(500).json({ error: "Failed to set PIN." });
    }
    res.redirect("/admin/singers?error=Failed+to+set+PIN");
  }
};

// A cell that starts like a formula is kept as text: = + - @, and a tab or carriage return, which
// spreadsheets also read as the start of one (audit P2.17). Line breaks of any kind become spaces.
function sanitizeCsvCell(val) {
  let str = String(val === null || val === undefined ? "" : val).replace(/\r\n|\r|\n/g, " ");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}
exports.__sanitizeCsvCell = sanitizeCsvCell;

// Gender is one of the choices, or not set (audit P2.17: any text used to be stored and shown).
function cleanGender(value) {
  const g = String(value || "").trim().toLowerCase();
  return { male: "Male", m: "Male", female: "Female", f: "Female", other: "Other" }[g] || null;
}

exports.exportSingersCsv = async (req, res) => {
  try {
    const [singers, stats] = await Promise.all([
      Singer.scope("withSecrets").findAll({ order: [["name", "ASC"]], raw: true }),
      BhajanSubmission.findAll({
        attributes: [
          "singer_name",
          [Sequelize.fn("COUNT", Sequelize.col("id")), "total_sung"],
          [Sequelize.fn("MAX", Sequelize.col("session_date")), "last_sung"]
        ],
        group: ["singer_name"],
        raw: true
      })
    ]);
    const statsMap = new Map();
    stats.forEach((st) => {
      if (st.singer_name) {
        statsMap.set(st.singer_name.trim().toLowerCase(), {
          total_sung: parseInt(st.total_sung, 10) || 0,
          last_sung: st.last_sung || ""
        });
      }
    });

    const lines = ["Name,Gender,Preferred Scale,PIN Status,Total Sung,Last Sung"];
    singers.forEach((s) => {
      const st = statsMap.get((s.name || "").trim().toLowerCase()) || { total_sung: 0, last_sung: "" };
      lines.push(
        [
          sanitizeCsvCell(s.name),
          sanitizeCsvCell(s.gender || ""),
          sanitizeCsvCell(s.preferred_scale || ""),
          sanitizeCsvCell(s.pin ? "Protected" : "Not Set"),
          sanitizeCsvCell(st.total_sung),
          sanitizeCsvCell(st.last_sung)
        ].join(",")
      );
    });

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="singers-directory.csv"');
    res.send(lines.join("\r\n"));
  } catch (error) {
    console.error(`[Req ${req.id || ""}] exportSingersCsv error:`, error);
    serverFailed(req, res, error, "export the singers");
  }
};

exports.quickUpdateGender = async (req, res) => {
  try {
    const id = parseInt(req.body.id, 10);
    const genderRaw = String(req.body.gender || "").trim();
    const validGender = ["Male", "Female", "Other"].find(
      (g) => g.toLowerCase() === genderRaw.toLowerCase()
    );
    if (!id || !validGender) {
      return res.status(400).json({ error: "Valid singer id and gender required." });
    }
    const singer = await Singer.findByPk(id);
    if (!singer) {
      return res.status(404).json({ error: "Singer not found." });
    }
    await singer.update({ gender: validGender });
    invalidateSingerCache();
    res.json({ success: true, id, gender: validGender });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] quickUpdateGender error:`, error);
    res.status(500).json({ error: "Failed to update singer gender." });
  }
};

exports.importSingersCsv = async (req, res) => {
  try {
    const rawCsv = String(req.body.csv_text || "").trim();
    if (!rawCsv) {
      return res.redirect("/admin/singers?error=Please+paste+CSV+rows+to+import");
    }

    const lines = rawCsv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let created = 0;
    let updated = 0;
    const VALID_GENDERS = new Map([
      ["male", "Male"],
      ["m", "Male"],
      ["female", "Female"],
      ["f", "Female"],
      ["other", "Other"]
    ]);

    const roster = await rosterByName();
    for (let i = 0; i < Math.min(lines.length, 300); i++) {
      const line = lines[i];
      if (i === 0 && /^name\s*,/i.test(line)) continue;
      const parts = line.split(",").map((p) => p.replace(/^"|"$/g, "").trim());
      const name = (parts[0] || "").slice(0, 120);
      if (!name) continue;
      const genderMapped = VALID_GENDERS.get((parts[1] || "").toLowerCase()) || null;
      const preferredScale = (parts[2] || "").slice(0, 50) || null;

      const existing = roster.get(normalizeName(name));
      if (existing) {
        const updates = {};
        if (!existing.gender && genderMapped) updates.gender = genderMapped;
        if (!existing.preferred_scale && preferredScale) updates.preferred_scale = preferredScale;
        if (Object.keys(updates).length > 0) {
          await existing.update(updates);
          updated++;
        }
      } else {
        const added = await Singer.create({
          name: name.replace(/\s+/g, " "),
          gender: genderMapped,
          preferred_scale: preferredScale
        });
        roster.set(normalizeName(name), added); // the same name twice in the file is added once
        created++;
      }
    }

    invalidateSingerCache();
    res.redirect(`/admin/singers?csv_imported=${encodeURIComponent(`${created} added, ${updated} updated`)}`);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] importSingersCsv error:`, error);
    res.redirect("/admin/singers?error=CSV+import+failed");
  }
};
