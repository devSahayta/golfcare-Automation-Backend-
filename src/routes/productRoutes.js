// src/routes/productRoutes.js

const { Router } = require("express");
const { requireStaffAuth } = require("../middleware/kindeAuth");
const {
  listProducts,
  getProductById,
  getProductShopifyDetail,
  listMatchingProductIds,
  setProductsStatus,
} = require("../controllers/productController");

const router = Router();

// GET /api/products?search=&status=&tierLevel=&added=&supplier=&sort=&limit=&offset=
router.get("/", listProducts);
// GET /api/products/ids?<same filters> — ids of every matching product (bulk actions)
router.get("/ids", requireStaffAuth, listMatchingProductIds);
// POST /api/products/status { productIds, status: "draft"|"active" } — up to 25 per call
router.post("/status", requireStaffAuth, setProductsStatus);
// GET /api/products/:id/shopify — live images, description, stock and cost from Shopify
router.get("/:id/shopify", requireStaffAuth, getProductShopifyDetail);
router.get("/:id", getProductById);

module.exports = router;
