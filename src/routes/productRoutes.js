// src/routes/productRoutes.js

const { Router } = require("express");
const { requireStaffAuth } = require("../middleware/kindeAuth");
const {
  listProducts,
  getProductById,
  getProductShopifyDetail,
  setProductsStatus,
} = require("../controllers/productController");
const {
  createStatusRun,
  getCurrentStatusRun,
  cancelStatusRun,
  dismissStatusRun,
} = require("../controllers/productStatusRunController");

const router = Router();

// GET /api/products?search=&status=&tierLevel=&added=&supplier=&sort=&limit=&offset=
router.get("/", listProducts);
// POST /api/products/status { productIds, status: "draft"|"active" } — up to 25 per call
router.post("/status", requireStaffAuth, setProductsStatus);
// Bulk status runs (done by the scheduler) — see productStatusRunController.js
router.post("/status-runs", requireStaffAuth, createStatusRun);
router.get("/status-runs/current", requireStaffAuth, getCurrentStatusRun);
router.post("/status-runs/:id/cancel", requireStaffAuth, cancelStatusRun);
router.post("/status-runs/:id/dismiss", requireStaffAuth, dismissStatusRun);
// GET /api/products/:id/shopify — live images, description, stock and cost from Shopify
router.get("/:id/shopify", requireStaffAuth, getProductShopifyDetail);
router.get("/:id", getProductById);

module.exports = router;
