// Which build of the app answers (audit P4.5). A phone keeps the app shell in memory for days; after a
// deploy it would run the old router against new pages and styles. Every answer carries X-App-Version,
// and the shell page the version it was built with: the router loads the whole app again when they differ.
// On Railway the commit; elsewhere this process's start (each local restart counts as a new build).
const APP_VERSION = String(process.env.RAILWAY_GIT_COMMIT_SHA || process.env.APP_VERSION || `dev-${Date.now()}`).slice(0, 64);

module.exports = { APP_VERSION };
