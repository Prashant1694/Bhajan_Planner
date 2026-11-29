#!/usr/bin/env node
// The session import now lives in services/sessionImportService.js and runs from the admin page
// (Admin → Import Sessions): it shows a preview, takes a backup and writes each session in its
// own transaction. This script only previews a text file and never writes:
//
//   node scripts/import_sessions.js plan.txt [--format=dmy|mdy]
//
// It used to run the whole database start-up from the web request (marking live streams as
// ended, starting a second scheduler and backup timer) and delete each date's bhajans before
// reading them.
const service = require("../services/sessionImportService");

module.exports = {
  parseSessionText: service.parseSessionText,
  previewSessionImport: service.previewSessionImport,
  parseDateString: service.parseDateString,
  normalizeDeity: service.normalizeDeity,
  DEITY_KEYWORDS: service.DEITY_KEYWORDS
};

if (require.main === module) {
  const fs = require("fs");
  const file = process.argv[2];
  const formatArg = process.argv.find((arg) => arg.startsWith("--format="));
  if (!file) {
    console.error("Usage: node scripts/import_sessions.js plan.txt [--format=dmy|mdy]");
    process.exit(2);
  }
  const parsed = service.parseSessionText(fs.readFileSync(file, "utf8"), {
    dateFormat: formatArg ? formatArg.split("=")[1] : "auto"
  });
  for (const session of parsed.sessions) {
    console.log(`\n${session.dateLabel || session.dateText || "(no date)"}: ${session.status}`);
    session.problems.forEach((p) => console.log(`  ! ${p}`));
    session.warnings.forEach((w) => console.log(`  ~ ${w}`));
    session.bhajans.forEach((b) =>
      console.log(
        `  ${b.list_order}. [${b.deity}] ${b.title} | ${b.singer_name}${b.partner_name ? ` & ${b.partner_name}` : ""} | ${b.scale} | ${b.speed}`
      )
    );
  }
}
