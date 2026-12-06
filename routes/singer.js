const express = require("express");
const router = express.Router();
const singerController = require("../controllers/singerController");
const { requireLogin, requireApiLogin, requireSuperAdmin } = require("../middleware/auth");

router.get("/admin/singers", requireLogin, singerController.showSingers);
router.get("/admin/singers/export.csv", requireLogin, singerController.exportSingersCsv);
router.get("/admin/singer-dictionary", requireLogin, singerController.showSingerDictionary);
router.get("/singers", (req, res) => {
  if (req.session && req.session.admin) {
    return res.redirect("/admin/singers");
  }
  return res.redirect("/singer/hub");
});
router.get("/singer-dictionary", (req, res) => {
  if (req.session && req.session.admin) {
    return res.redirect("/admin/singers");
  }
  return res.redirect("/singer/hub");
});

router.post("/api/admin/add-singer", requireApiLogin, singerController.addSinger);
router.post("/api/admin/edit-singer/:id", requireApiLogin, singerController.editSinger);
// Deleting a singer reaches every page that shows them: super admins only (audit P2.8).
router.post("/api/admin/delete-singer/:id", requireSuperAdmin, singerController.deleteSinger);
// Merging two singers deletes one of them: super admins only too (release plan S8c).
router.post("/api/admin/singers/merge", requireSuperAdmin, singerController.mergeSinger);
// A first PIN needs a one-time setup code. Whoever holds the code can claim the name, the same power as setting a
// PIN, so like resetting or setting a PIN it comes from super admins only (audit P2.6 / P2.8; decided 2026-11-30).
router.post("/api/admin/singer-setup-code/:id", requireSuperAdmin, singerController.issueSingerSetupCode);
// The same for every singer with no PIN at once, as a page to print (release plan S3.10).
router.post("/admin/singers/setup-codes", requireSuperAdmin, singerController.issueSetupCodesForAll);
router.post("/api/admin/reset-singer-pin/:id", requireSuperAdmin, singerController.resetSingerPin);
router.post("/api/admin/set-singer-pin/:id", requireSuperAdmin, singerController.setSingerPin);
// Lifting a sign-in pause changes no PIN: any admin (audit P2.6 review).
router.post("/api/admin/singer-unlock/:id", requireApiLogin, singerController.unlockSinger);
router.post("/api/admin/singers/quick-gender", requireApiLogin, singerController.quickUpdateGender);
router.post("/api/admin/singers/import-csv", requireApiLogin, singerController.importSingersCsv);

module.exports = router;
