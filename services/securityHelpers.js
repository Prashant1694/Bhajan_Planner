/**
 * A redirect target that stays on this site, or `fallback`. Only a path ("/..."): no "//", no backslash
 * and no control character or space anywhere (browsers drop a tab or new line, so "/\t/evil.example"
 * became "//evil.example": audit P2.16), and it must still resolve to this site.
 */
const REDIRECT_ORIGIN = "https://bhajan-planner.invalid";

function safeRedirect(url, fallback = "/") {
  if (typeof url !== "string") return fallback;
  const trimmed = url.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.length > 2048) return fallback;
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code <= 32 || code === 127 || ch === "\\") return fallback;
  }
  let parsed;
  try {
    parsed = new URL(trimmed, REDIRECT_ORIGIN);
  } catch {
    return fallback;
  }
  if (parsed.origin !== REDIRECT_ORIGIN) return fallback;
  return parsed.pathname + parsed.search + parsed.hash;
}

/**
 * Escapes unsafe HTML characters to prevent XSS.
 */
function escapeHtml(unsafe) {
  if (unsafe === null || unsafe === undefined) return "";
  return String(unsafe)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Decodes HTML entities (including multi-encoded entities) back to plain text.
 */
function decodeHtmlEntities(str) {
  if (str === null || str === undefined) return "";
  let result = String(str);
  for (let i = 0; i < 5; i++) {
    const next = result
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    if (next === result) break;
    result = next;
  }
  return result;
}

/**
 * Safely stringifies JSON for embedding in inline <script> tags,
 * escaping '<' as '\u003c' to prevent script breakout attacks.
 */
function safeJsonStringify(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c");
}

/**
 * Validates password policy:
 * - At least 10 characters
 * - Not equal to username (case-insensitive)
 */
function validatePasswordPolicy(password, username = "") {
  const cleanPass = String(password || "").trim();
  const cleanUser = String(username || "")
    .trim()
    .toLowerCase();

  if (cleanPass.length < 10) {
    return {
      isValid: false,
      message: "Password must be at least 10 characters long."
    };
  }

  if (cleanUser && cleanPass.toLowerCase() === cleanUser) {
    return {
      isValid: false,
      message: "Password cannot be identical to the username."
    };
  }

  return { isValid: true };
}

/**
 * Valid 60-character bcrypt hash (cost 10, like singer PINs) for constant-time comparisons when accounts are missing
 */
const DUMMY_BCRYPT_HASH = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
// The same for admin sign-in: admin passwords are hashed at cost 12, so an unknown username must cost as
// much as a wrong password (audit P2.15).
const DUMMY_ADMIN_BCRYPT_HASH = "$2b$12$eK0V5sLEoBmxS9oxfZqksuG8Gpg0TKVXPJvXNCaX7p/MxO/WRmZCa";

module.exports = {
  safeRedirect,
  escapeHtml,
  decodeHtmlEntities,
  safeJsonStringify,
  validatePasswordPolicy,
  DUMMY_BCRYPT_HASH,
  DUMMY_ADMIN_BCRYPT_HASH
};
