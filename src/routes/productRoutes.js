// src/routes/productRoutes.js

const { Router } = require("express");
const multer = require("multer");
const { requireStaffAuth } = require("../middleware/kindeAuth");
const {
  listProducts,
  getProductById,
  getProductShopifyDetail,
  setProductsStatus,
  getProductDeleteCheck,
  deleteProduct,
} = require("../controllers/productController");
const {
  createStatusRun,
  getCurrentStatusRun,
  cancelStatusRun,
  dismissStatusRun,
} = require("../controllers/productStatusRunController");
const {
  updateDescription,
  addImage,
  updateImage,
  deleteImage,
} = require("../controllers/productContentController");

const router = Router();

// Product images go to Shopify as a base64 attachment. 4 MB keeps the whole
// request under Vercel's 4.5 MB body limit — the dashboard shrinks bigger
// photos before sending them.
const MAX_IMAGE_MB = 4;
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE_MB * 1024 * 1024, files: 1 } });
function handleImageUpload(req, res, next) {
  imageUpload.single("file")(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === "LIMIT_FILE_SIZE" ? `Image must be ${MAX_IMAGE_MB}MB or smaller` : "Invalid upload";
      return res.status(400).json({ error: message });
    }
    if (err) return next(err);
    next();
  });
}

// GET /api/products?search=&status=&tierLevel=&added=&supplier=&sort=&limit=&offset=
router.get("/", listProducts);
// POST /api/products/status { productIds, status: "draft"|"active" } — up to 25 per call
router.post("/status", requireStaffAuth, setProductsStatus);
// Bulk status runs (done by the scheduler) — see productStatusRunController.js
router.post("/status-runs", requireStaffAuth, createStatusRun);
router.get("/status-runs/current", requireStaffAuth, getCurrentStatusRun);
router.post("/status-runs/:id/cancel", requireStaffAuth, cancelStatusRun);
router.post("/status-runs/:id/dismiss", requireStaffAuth, dismissStatusRun);
// Edit description / images — Shopify first, then locally (productContentController.js)
router.put("/:id/description", requireStaffAuth, updateDescription);
router.post("/:id/images", requireStaffAuth, handleImageUpload, addImage);
router.put("/:id/images/:imageId", requireStaffAuth, updateImage);
router.delete("/:id/images/:imageId", requireStaffAuth, deleteImage);
// GET /api/products/:id/shopify — live images, description, stock and cost from Shopify
router.get("/:id/shopify", requireStaffAuth, getProductShopifyDetail);
// Delete — Shopify first, then here (warning data from /delete-check first)
router.get("/:id/delete-check", requireStaffAuth, getProductDeleteCheck);
router.delete("/:id", requireStaffAuth, deleteProduct);
router.get("/:id", getProductById);

module.exports = router;
