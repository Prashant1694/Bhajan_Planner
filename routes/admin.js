const express = require("express");
const router = express.Router();

const adminController = require("../controllers/adminController");
const activityController = require("../controllers/activityController");
const designController = require("../controllers/designController");
const adminSearchController = require("../controllers/adminSearchController");
const { backupDownloadLimit } = require("../middleware/security");
const {
  requireLogin,
  requireApiLogin,
  requireSuperAdmin,
  requireApiSuperAdmin
} = require("../middleware/auth");

router.get("/admin", requireLogin, adminController.dashboard);
// The top bar's search: singers, bhajans and sessions (redesign R4.1).
router.get("/admin/search", requireLogin, adminSearchController.search);
router.get("/admin/missing-bhajans", requireLogin, adminController.showMissingBhajans);
router.get("/admin/activity-logs", requireLogin, activityController.showActivityLogs);
router.get("/api/admin/activity-feed", requireLogin, activityController.getActivityFeedJson);
router.post("/admin/activity-logs/purge", requireSuperAdmin, activityController.purgeOldLogs);
router.get("/admin/audit-log", requireSuperAdmin, activityController.showAuditLog);
router.get("/admin/date/:date", requireLogin, adminController.sessionView);
// Every session's bhajans as a spreadsheet (release plan S8f).
router.get("/admin/sessions/history.xlsx", requireLogin, adminController.exportHistory);
// Cancel or move a session, put it back, and who plays (release plan S8d, S8e).
router.post("/admin/date/:date/cancel", requireLogin, adminController.cancelSession);
router.post("/admin/date/:date/restore", requireLogin, adminController.restoreSession);
router.post("/admin/date/:date/accompanists", requireLogin, adminController.saveAccompanists);
// "Remind them": the console's "Not marked yet" (release plan S8a).
router.post("/admin/date/:date/remind", requireLogin, adminController.remindNotMarked);
router.get("/admin/edit/:id", requireLogin, adminController.editSubmissionForm);
router.post("/admin/edit/:id", requireLogin, adminController.updateSubmission);
router.post("/admin/delete/:id", requireLogin, adminController.deleteSubmission);
router.post("/admin/restore-entry", requireLogin, adminController.restoreSubmission);
router.get("/admin/rules", requireLogin, adminController.showRules);
router.post("/admin/rules/recently-sung", requireLogin, adminController.saveRecentlySung);
router.post("/admin/update-rules", requireLogin, adminController.updateRules);
router.post("/admin/permission", requireApiLogin, adminController.updatePermission);
router.post("/api/admin/toggle-lock", requireApiLogin, adminController.toggleLock);
router.post("/api/admin/reorder", requireApiLogin, adminController.reorderBhajans);
// Importing can replace past sessions' bhajans, so it is for super admins only.
router.get("/admin/import-sessions", requireSuperAdmin, adminController.showImportSessions);
router.post("/admin/import-sessions", requireSuperAdmin, adminController.processImportSessions);
router.post("/admin/copy-session", requireLogin, adminController.copySession);
router.get(
  "/admin/danger-reset-history",
  requireSuperAdmin,
  adminController.showDangerResetHistory
);
router.post(
  "/admin/danger-reset-history",
  requireSuperAdmin,
  adminController.dangerResetHistory
);
// The Sandhya style guide (redesign R0.4).
router.get("/admin/design", requireSuperAdmin, designController.showDesign);
// The page asks for the password again; the POST answers with the file (audit P2.11).
router.get("/admin/download-backup", requireSuperAdmin, adminController.showDownloadBackup);
router.post("/admin/download-backup", requireSuperAdmin, backupDownloadLimit, adminController.downloadBackup);

// Session Audio & Cloudflare R2 Management
const sessionAudioController = require("../controllers/sessionAudioController");
router.get("/admin/api/sessions/:date/audio", requireLogin, sessionAudioController.getSessionAudioData);
router.post("/admin/api/sessions/:date/audio", requireLogin, sessionAudioController.saveSessionAudio);
router.post("/admin/api/sessions/:date/audio/timestamps", requireLogin, sessionAudioController.saveAudioTimestamps);
// Removing a published recording is for super admins (replacing one is checked in the handler: audit P2.8).
router.delete("/admin/api/sessions/:date/audio", requireApiSuperAdmin, sessionAudioController.deleteSessionAudio);
router.get("/admin/api/cloudflare/audio-files", requireLogin, sessionAudioController.getCloudflareAudioFiles);

// The Languages page (multilingual module L6): every admin corrects the app's phrases in the three languages. The
// Excel file comes in memory, one file of at most 5 MB.
const multer = require("multer");
const languagesController = require("../controllers/languagesController");
const phrasesFile = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
router.get("/admin/languages", requireLogin, languagesController.showPage);
router.get("/admin/languages/download", requireLogin, languagesController.download);
router.get("/api/admin/languages", requireApiLogin, languagesController.list);
router.post("/api/admin/languages/save", requireApiLogin, languagesController.save);
router.post("/api/admin/languages/reset", requireApiLogin, languagesController.reset);
router.post("/api/admin/languages/upload", requireApiLogin, phrasesFile.single("file"), languagesController.upload);
router.post("/api/admin/languages/apply", requireApiLogin, languagesController.apply);

module.exports = router;
