const pino = require("pino");

const isProduction = process.env.NODE_ENV === "production";

// Coloured, human-readable lines when asked for (LOG_PRETTY=1) or on a developer's own terminal;
// everywhere else one JSON line per entry: Railway shows their levels and fields, and tests and CI
// start no extra worker thread for the formatter. LOG_PRETTY=0 turns it off on a terminal too.
const pretty =
  process.env.LOG_PRETTY === "1" ||
  (process.env.LOG_PRETTY !== "0" &&
    !isProduction &&
    process.env.NODE_ENV !== "test" &&
    Boolean(process.stdout && process.stdout.isTTY));

// pino writes the message and stack only for an error under `err`; the app also logs them under
// these names, which used to come out as "{}" (audit P3.1). Values that are not errors pass through.
const errorSerializer = pino.stdSerializers.err;

const logger = pino({
  level: process.env.LOG_LEVEL || (isProduction ? "info" : "debug"),
  serializers: {
    err: errorSerializer,
    error: errorSerializer,
    dbErr: errorSerializer,
    reason: errorSerializer
  },
  redact: {
    paths: [
      "pin",
      "password",
      "new_password",
      "current_pin",
      "new_pin",
      "token",
      "auth_token",
      "password_hash",
      "google_sub",
      "credential",
      "req.headers.cookie",
      "req.headers.authorization",
      "*.pin",
      "*.password",
      "*.password_hash",
      "*.auth_token",
      "*.google_sub"
    ],
    censor: "[REDACTED]"
  },
  transport: pretty
    ? {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:standard",
          ignore: "pid,hostname"
        }
      }
    : undefined
});

// In production every console.* line of the app (about 200, most of them in catch blocks) becomes one
// JSON entry at its own level, with an error's stack inside it, instead of plain lines and stack traces
// split over many lines (audit P3.10). LOG_CONSOLE=plain keeps the plain lines.
if (isProduction && !pretty && process.env.LOG_CONSOLE !== "plain" && !console.__bpRoutedToLogger) {
  const util = require("util");
  const levels = { log: "info", info: "info", warn: "warn", error: "error", debug: "debug" };
  for (const [method, level] of Object.entries(levels)) {
    console[method] = (...args) => logger[level](util.format(...args));
  }
  Object.defineProperty(console, "__bpRoutedToLogger", { value: true });
}

module.exports = logger;
