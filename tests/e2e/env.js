// Settings for the end-to-end smoke test (tests/e2e/smoke.js). The server it starts is isolated:
// its own database and folder, a fake R2, no push or Google keys, and the repository's .env is
// never read (the server's working directory is this folder, which has no .env).
const fs = require("fs");
const os = require("os");
const path = require("path");

// E2E_REPO points the smoke test at another checkout (e.g. a worktree of an older commit).
const REPO = process.env.E2E_REPO || path.join(__dirname, "..", "..");
const RUN = process.env.E2E_RUN || path.join(os.tmpdir(), "bp-e2e");
// 5000 is the usual local app; the smoke server never uses it.
const PORT = Number(process.env.E2E_PORT || 5078);
const BASE = `http://localhost:${PORT}`;
const SUPER_ADMIN = { username: "e2e_admin", password: "E2E-Super-Pass-2026!" };
const SINGER_PIN = "1234";

function findChrome() {
  if (process.env.E2E_CHROME) return process.env.E2E_CHROME;
  const pf = process.env.PROGRAMFILES || "C:\\Program Files";
  const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || "";
  const candidates = {
    win32: [
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe")
    ],
    darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
    linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  }[process.platform] || [];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

// The server's environment: the caller's variables minus every secret and deployment setting.
function serverEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(CLOUDFLARE_|VAPID_|SUPER_ADMIN_|SESSION_SECRET|CSRF_SECRET|GOOGLE_|DB_PATH|PORT|NODE_ENV|NODE_OPTIONS|RAILWAY_|NODE_TEST_CONTEXT)/i.test(key)) continue;
    env[key] = value;
  }
  return Object.assign(env, {
    PORT: String(PORT),
    NODE_ENV: "development",
    TZ: "Asia/Kolkata",
    DB_PATH: path.join(RUN, "e2e.db"),
    SESSION_SECRET: "e2e-session-secret-0123456789abcdef0123456789",
    CSRF_SECRET: "e2e-csrf-secret-0123456789abcdef0123456789abcd",
    SUPER_ADMIN_USER: SUPER_ADMIN.username,
    SUPER_ADMIN_PASS: SUPER_ADMIN.password,
    SUPER_ADMIN_DISPLAY_NAME: "E2E Super Admin",
    CLOUDFLARE_R2_ACCOUNT_ID: "e2etest",
    CLOUDFLARE_R2_ACCESS_KEY_ID: "e2e-access-key",
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: "e2e-secret-key",
    CLOUDFLARE_R2_BUCKET_NAME: "e2e-bucket",
    CLOUDFLARE_R2_PUBLIC_URL: "https://pub-e2e.example",
    NODE_OPTIONS: ["fake-r2-preload.js", "request-log-preload.js"]
      .map((f) => `--require "${path.join(__dirname, f).split(path.sep).join("/")}"`)
      .join(" "),
    E2E_FAKE_R2_LOG_DIR: RUN
  });
}

// The checks open Home and act on it at once: they skip the installed app's launch screen (redesign R7.4), which the
// service worker shows before Home unless this cookie is set. (The smoke test checks the launch screen on its own.)
async function skipLaunchScreen(page) {
  await page.setCookie({ name: "bp_launch_off", value: "1", url: BASE });
}

module.exports = { REPO, RUN, PORT, BASE, SUPER_ADMIN, SINGER_PIN, findChrome, serverEnv, skipLaunchScreen };
