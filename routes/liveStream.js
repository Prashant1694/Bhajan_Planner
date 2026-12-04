const express = require("express");
const router = express.Router();

const liveStreamController = require("../controllers/liveStreamController");
const { requireLogin, requireApiLogin } = require("../middleware/auth");
const { r2PresignLimit, r2UploadLimit } = require("../middleware/security");


// Admin Live Broadcast Studio & Controls
router.get("/admin/live-stream", requireLogin, liveStreamController.showStudio);
router.get("/api/admin/live-stream/bhajans", requireApiLogin, liveStreamController.getSessionBhajans);
router.post("/api/admin/live-stream/start", requireApiLogin, liveStreamController.startBroadcast);
router.post("/api/admin/live-stream/stop", requireApiLogin, liveStreamController.stopBroadcast);
router.post("/api/admin/live-stream/now-singing", requireApiLogin, liveStreamController.setNowSinging);
router.get("/api/admin/live-stream/presets", requireApiLogin, liveStreamController.listPresets);
router.post("/api/admin/live-stream/presets", requireApiLogin, liveStreamController.savePreset);
router.delete("/api/admin/live-stream/presets/:id", requireApiLogin, liveStreamController.deletePreset);

// Publish: the final edited MP3 goes straight from the admin's browser to Cloudflare R2, then is linked to its
// session with the bhajan markers
router.get("/api/admin/live-stream/r2/status", requireApiLogin, liveStreamController.getR2Status);
router.post("/api/admin/live-stream/r2/presign", requireApiLogin, r2PresignLimit, liveStreamController.r2PresignUpload);
router.post("/api/admin/live-stream/r2/upload-init", requireApiLogin, r2UploadLimit, liveStreamController.r2InitUpload);
router.post("/api/admin/live-stream/r2/upload-complete", requireApiLogin, r2UploadLimit, liveStreamController.r2CompleteUpload);
router.post("/api/admin/live-stream/r2/upload-abort", requireApiLogin, r2UploadLimit, liveStreamController.r2AbortUpload);
router.post("/api/admin/live-stream/r2/publish", requireApiLogin, r2UploadLimit, liveStreamController.r2PublishSession);

// Public / Devotee Listener Endpoints
router.get("/api/live-stream/status", liveStreamController.getStatus);
router.get("/api/live-stream/events", liveStreamController.subscribeEvents);
router.get("/api/live-stream/audio", liveStreamController.streamAudio);

module.exports = router;
