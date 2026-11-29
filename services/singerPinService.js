/**
 * Singer PIN rules (audit P2.6): who may set a first PIN, how failed attempts slow down, and which PINs
 * are too easy to guess.
 *
 * - A name without a PIN can no longer be claimed by whoever picks it first: the first PIN needs a
 *   one-time setup code that a coordinator gives the singer (valid 7 days, stored only as a hash).
 * - Failed attempts pause the name with a growing pause (15 min, 30, 60 ... at most 4 h); failures older
 *   than a day are forgotten. Attempts on one name are checked one at a time (see withSingerLock), so a
 *   burst of parallel requests cannot slip past the count.
 * - The devices a singer signs in on (up to 3) get a random "trusted device" cookie of their own; such a
 *   device is not held up by a pause that guesses from elsewhere caused. A trusted device that gets the
 *   PIN wrong 3 times in a row loses that trust. (The visitor id, which admins see in the activity log,
 *   is not used for this.)
 * - When the whole site sees many failures (GLOBAL_FAILURE_BUDGET in 15 min), each name pauses after 2
 *   mistakes instead of 5. Nobody is locked out for others' failures: a correct PIN still works.
 * - Changing or resetting a PIN ends the sessions that used the old one (pin_version).
 */
const crypto = require("crypto");

const MAX_FAILURES = 5;
const UNDER_ATTACK_MAX_FAILURES = 2;
const BASE_LOCK_MS = 15 * 60 * 1000;
const MAX_LOCK_MS = 4 * 60 * 60 * 1000;
const FAILURE_MEMORY_MS = 24 * 60 * 60 * 1000;
const SETUP_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GLOBAL_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_FAILURE_BUDGET = 150;
const TRUST_COOKIE = "bp_trust";
const TRUST_COOKIE_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000; // browsers keep a cookie at most about 400 days
const TRUSTED_DEVICES_KEPT = 3;
const TRUSTED_DEVICE_MAX_FAILURES = 3;

// Common PINs (the most used 4-digit codes) and patterns anyone tries first.
const COMMON_PINS = new Set([
  "1234", "1111", "0000", "1212", "7777", "1004", "2000", "4444", "2222", "6969", "9999", "3333",
  "5555", "6666", "1122", "1313", "8888", "4321", "2001", "1010", "1230", "1357", "2468", "0123",
  "1221", "2580", "0852", "1001", "1999", "2020", "2021", "2022", "2023", "2024", "2025", "2026",
  "5683", "0007", "7007", "1000", "1100", "2012"
]);

function isWeakPin(pin) {
  const p = String(pin || "");
  if (!/^\d{4}$/.test(p)) return true;
  if (COMMON_PINS.has(p)) return true;
  if (/^(\d)\1{3}$/.test(p)) return true; // 0000, 1111, ...
  const d = p.split("").map(Number);
  const steps = [d[1] - d[0], d[2] - d[1], d[3] - d[2]];
  if (steps.every((s) => s === 1) || steps.every((s) => s === -1)) return true; // 3456, 8765
  if (d[0] === d[2] && d[1] === d[3]) return true; // 1212, 4545
  if (/^19\d\d$/.test(p)) return true; // years of birth
  return false;
}

const WEAK_PIN_MESSAGE =
  "Please choose a PIN that is harder to guess: not 1234, 0000, 1111, 1212, a year, or digits in a row.";

// Setup codes: 8 characters from an alphabet without look-alikes (no 0/O, 1/I/L), shown as XXXX-XXXX.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function generateSetupCode() {
  let code = "";
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function normalizeSetupCode(code) {
  return String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function hashSetupCode(code) {
  return crypto.createHash("sha256").update(`bp-setup:${normalizeSetupCode(code)}`).digest("hex");
}

/** { code, hash, expiresAt } for a new one-time code. */
function newSetupCode(now = Date.now()) {
  const code = generateSetupCode();
  return { code, hash: hashSetupCode(code), expiresAt: new Date(now + SETUP_CODE_TTL_MS) };
}

function setupCodeMatches(singer, code, now = Date.now()) {
  if (!singer || !singer.setup_code_hash || !singer.setup_code_expires_at) return false;
  if (new Date(singer.setup_code_expires_at).getTime() < now) return false;
  const given = Buffer.from(hashSetupCode(code), "hex");
  const stored = Buffer.from(String(singer.setup_code_hash), "hex");
  return given.length === stored.length && crypto.timingSafeEqual(given, stored);
}

// ---- trusted devices ---------------------------------------------------------------------------------
// The cookie holds a random token; the singer's row keeps only "hash:failures" for up to 3 devices.

function newTrustToken() {
  return crypto.randomBytes(32).toString("hex");
}

function validTrustToken(token) {
  return /^[a-f0-9]{64}$/.test(String(token || ""));
}

function trustHash(token) {
  return validTrustToken(token) ? crypto.createHash("sha256").update(`bp-trust:${token}`).digest("hex") : null;
}

function parseTrusted(stored) {
  return String(stored || "")
    .split(",")
    .map((item) => {
      const [hash, fails] = item.split(":");
      return { hash, fails: Number(fails) || 0 };
    })
    .filter((entry) => /^[a-f0-9]{64}$/.test(entry.hash || ""));
}

function serializeTrusted(list) {
  return list.length ? list.map((e) => `${e.hash}:${e.fails}`).join(",") : null;
}

function isTrustedDevice(singer, token) {
  const hash = trustHash(token);
  if (!hash || !singer) return false;
  return parseTrusted(singer.trusted_device_hash).some((e) => e.hash === hash && e.fails < TRUSTED_DEVICE_MAX_FAILURES);
}

/** The stored list after a successful sign-in from the device holding `token` (it becomes the newest). */
function trustedAfterSuccess(stored, token) {
  const hash = trustHash(token);
  const rest = parseTrusted(stored).filter((e) => e.hash !== hash);
  return serializeTrusted([{ hash, fails: 0 }, ...rest].slice(0, TRUSTED_DEVICES_KEPT));
}

/** The stored list after a failed attempt from the device holding `token` (3 in a row: no longer trusted). */
function trustedAfterFailure(stored, token) {
  const hash = trustHash(token);
  const list = parseTrusted(stored)
    .map((e) => (e.hash === hash ? { hash: e.hash, fails: e.fails + 1 } : e))
    .filter((e) => e.fails < TRUSTED_DEVICE_MAX_FAILURES);
  return serializeTrusted(list);
}

// ---- failures and pauses -----------------------------------------------------------------------------

/** Failures that still count (older ones are forgotten after a day). */
function recentFailures(singer, now = Date.now()) {
  const at = singer && singer.pin_failed_at ? new Date(singer.pin_failed_at).getTime() : 0;
  return at && now - at < FAILURE_MEMORY_MS ? Number(singer.failed_attempts) || 0 : 0;
}

function lockMsFor(failures, maxFailures = MAX_FAILURES) {
  if (failures < maxFailures) return 0;
  return Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** (failures - maxFailures));
}

/** The fields to save after one more failed attempt. */
function failureUpdate(singer, now = Date.now(), { underAttack = false } = {}) {
  const maxFailures = underAttack ? UNDER_ATTACK_MAX_FAILURES : MAX_FAILURES;
  const failures = recentFailures(singer, now) + 1;
  const lockMs = lockMsFor(failures, maxFailures);
  return {
    failed_attempts: failures,
    pin_failed_at: new Date(now),
    locked_until: lockMs ? new Date(now + lockMs) : null,
    lockMinutes: Math.ceil(lockMs / 60000),
    remaining: Math.max(0, maxFailures - failures)
  };
}

function lockedForMs(singer, now = Date.now()) {
  const until = singer && singer.locked_until ? new Date(singer.locked_until).getTime() : 0;
  return until > now ? until - now : 0;
}

// Site-wide failed attempts in the last 15 minutes (this process).
let windowStartedAt = 0;
let windowFailures = 0;

function noteGlobalFailure(now = Date.now()) {
  if (now - windowStartedAt > GLOBAL_WINDOW_MS) {
    windowStartedAt = now;
    windowFailures = 0;
  }
  windowFailures += 1;
}

function underAttack(now = Date.now()) {
  return now - windowStartedAt <= GLOBAL_WINDOW_MS && windowFailures >= GLOBAL_FAILURE_BUDGET;
}

function resetGlobalBudget() {
  windowStartedAt = 0;
  windowFailures = 0;
}

// ---- one attempt at a time per name ------------------------------------------------------------------
// The app runs as one process (SQLite), so a queue per singer id serialises the read, the PIN check and
// the write of each attempt: parallel requests used to read the same count and overwrite each other.
const singerQueues = new Map();

function withSingerLock(singerId, fn) {
  const key = String(singerId);
  const previous = singerQueues.get(key) || Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(
    () => {},
    () => {}
  );
  singerQueues.set(key, tail);
  tail.then(() => {
    if (singerQueues.get(key) === tail) singerQueues.delete(key);
  });
  return run;
}

module.exports = {
  MAX_FAILURES,
  UNDER_ATTACK_MAX_FAILURES,
  SETUP_CODE_TTL_MS,
  GLOBAL_FAILURE_BUDGET,
  TRUST_COOKIE,
  TRUST_COOKIE_MAX_AGE_MS,
  TRUSTED_DEVICE_MAX_FAILURES,
  WEAK_PIN_MESSAGE,
  isWeakPin,
  newSetupCode,
  normalizeSetupCode,
  hashSetupCode,
  setupCodeMatches,
  newTrustToken,
  validTrustToken,
  trustHash,
  isTrustedDevice,
  trustedAfterSuccess,
  trustedAfterFailure,
  recentFailures,
  lockMsFor,
  failureUpdate,
  lockedForMs,
  noteGlobalFailure,
  underAttack,
  resetGlobalBudget,
  withSingerLock
};
