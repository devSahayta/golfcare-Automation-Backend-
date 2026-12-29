// routes/productImportRoutes.js
const { Router } = require("express");
const multer = require("multer");
const { requireStaffAuth } = require("../middleware/kindeAuth");
const {
  createBatchFromUpload,
  listDrafts,
  getDraft,
  approveDraftById,
  rejectDraftById,
  listBatches,
  getBatch,
  retryFailedItems,
  getSummary,
  createBulkApproval,
  getCurrentBulkApproval,
  cancelBulkApproval,
  dismissBulkApproval,
} = require("../controllers/productImportController");

const router = Router();

// Memory storage — the buffer goes straight to Supabase Storage
// (uploadImportDocument). The file's real format is sniffed from its bytes
// in the controller, not trusted from the mimetype/extension here.
const MAX_IMPORT_FILE_MB = 25;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_FILE_MB * 1024 * 1024 },
});

// No global Express error handler in this app — turn multer errors into
// the same JSON shape every other response here uses.
function handleImportUpload(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === "LIMIT_FILE_SIZE" ? `File must be ${MAX_IMPORT_FILE_MB}MB or smaller` : "Invalid upload";
      return res.status(400).json({ error: message });
    }
    if (err) return next(err);
    next();
  });
}

// GET /api/product-imports/summary
router.get("/summary", requireStaffAuth, getSummary);

// GET /api/product-imports/drafts?status=&supplierId=&page=&limit=
router.get("/drafts", requireStaffAuth, listDrafts);

// GET /api/product-imports/drafts/:id
router.get("/drafts/:id", requireStaffAuth, getDraft);

// POST /api/product-imports/drafts/:id/approve
router.post("/drafts/:id/approve", requireStaffAuth, approveDraftById);

// POST /api/product-imports/drafts/:id/reject
router.post("/drafts/:id/reject", requireStaffAuth, rejectDraftById);

// Bulk approval — the backend only records the run; the scheduler does the
// publishing (see controllers/productImportController.js).
// POST /api/product-imports/bulk-approvals  { scope: "ALL", imageFilter? } | { scope: "SELECTED", draftIds }
router.post("/bulk-approvals", requireStaffAuth, createBulkApproval);
// GET /api/product-imports/bulk-approvals/current
router.get("/bulk-approvals/current", requireStaffAuth, getCurrentBulkApproval);
// POST /api/product-imports/bulk-approvals/:id/cancel
router.post("/bulk-approvals/:id/cancel", requireStaffAuth, cancelBulkApproval);
// POST /api/product-imports/bulk-approvals/:id/dismiss
router.post("/bulk-approvals/:id/dismiss", requireStaffAuth, dismissBulkApproval);

// POST /api/product-imports/batches — staff-started bulk import (multipart)
router.post("/batches", requireStaffAuth, handleImportUpload, createBatchFromUpload);

// GET /api/product-imports/batches?status=&supplierId=&page=&limit=
router.get("/batches", requireStaffAuth, listBatches);

// GET /api/product-imports/batches/:id
router.get("/batches/:id", requireStaffAuth, getBatch);

// POST /api/product-imports/batches/:id/retry-failed — requeue FAILED items
router.post("/batches/:id/retry-failed", requireStaffAuth, retryFailedItems);

module.exports = router;
