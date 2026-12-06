const express = require("express");
const router = express.Router();

const plannerController = require("../controllers/plannerController");
const myBhajansController = require("../controllers/myBhajansController");
const { bhajanSubmitLimit, planPdfLimit } = require("../middleware/security");

router.get("/submit-form", plannerController.showSubmitForm);
router.get("/session-link", plannerController.sessionLink);
router.post("/submit-form", bhajanSubmitLimit, plannerController.submitForm);
// A singer withdraws their own bhajan while marking is open (release plan S7b).
router.post("/api/my-bhajans/:id/withdraw", bhajanSubmitLimit, myBhajansController.withdraw);
// Public Live Program Plan & WhatsApp Share View
router.get("/plan-view", plannerController.planView);
router.get("/plan-view/session.ics", plannerController.exportSessionIcs);
router.get("/plan-view/pdf", planPdfLimit, plannerController.exportSessionPdf);
router.get("/plan/:session_date", plannerController.getPlan);

module.exports = router;
