// controllers/productController.js
//
// Module 8 — Products/Availability screen. This is the catalog-browse
// side; the existing availabilityController.js already covers the
// availability-first view (needs-recheck queue, manual override) — this
// is deliberately separate rather than overloading that one.

const axios = require("axios");
const { prisma } = require("../lib/prisma");
const { env } = require("../config/env");
const { getValidAccessToken } = require("../services/shopifyAuth");
const { getDeletionImpact, deleteLocalProduct, isShopifyId } = require("../services/productDeletion");

const SHOPIFY_API_VERSION = "2024-10";
const DAY_MS = 24 * 60 * 60 * 1000;
// POST /status is for small hand-picked selections (instant, one request).
// Anything bigger, and every "all matching" change, is a ProductStatusRun
// done by the scheduler — see productStatusRunController.js.
const MAX_STATUS_CHUNK = 25;

// Shared by the list and the "every product matching these filters" bulk action.
//   added=30|60|120          -> added to Shopify within the last N days
//   added=older120|older60.. -> added more than N days ago
//   supplier=<supplierId>    -> linked to that supplier
//   supplier=none_real       -> no real supplier: linked to nobody, or only to placeholder suppliers
//   content=no_image | no_description | both (has image AND description) | none (neither)
//   stock=in_stock (Shopify total > 0) | out_of_stock (tracked, total <= 0) | not_tracked
const NO_DESCRIPTION = { OR: [{ descriptionHtml: null }, { descriptionHtml: "" }] };
const HAS_DESCRIPTION = { AND: [{ descriptionHtml: { not: null } }, { descriptionHtml: { not: "" } }] };
function buildProductWhere(q) {
  const where = {};
  const and = [];
  if (q.search) {
    const words = String(q.search).trim().split(/\s+/).filter(Boolean);
    for (const w of words) {
      and.push({
        OR: [
          { title: { contains: w, mode: "insensitive" } },
          { vendor: { contains: w, mode: "insensitive" } },
          { productType: { contains: w, mode: "insensitive" } },
        ],
      });
    }
  }
  if (q.status) where.status = q.status;
  if (q.tierLevel) where.tierLevel = q.tierLevel;
  if (q.added) {
    const m = String(q.added).match(/^(older)?(\d{1,4})$/);
    if (m) {
      const cutoff = new Date(Date.now() - Number(m[2]) * DAY_MS);
      where.shopifyCreatedAt = m[1] ? { lt: cutoff } : { gte: cutoff };
    }
  }
  if (q.content === "no_image") and.push({ imageUrls: { isEmpty: true } });
  else if (q.content === "no_description") and.push(NO_DESCRIPTION);
  else if (q.content === "both") and.push({ imageUrls: { isEmpty: false } }, HAS_DESCRIPTION);
  else if (q.content === "none") and.push({ imageUrls: { isEmpty: true } }, NO_DESCRIPTION);
  if (q.stock === "in_stock") where.totalInventory = { gt: 0 };
  else if (q.stock === "out_of_stock") where.totalInventory = { lte: 0 };
  else if (q.stock === "not_tracked") where.totalInventory = null;
  if (q.supplier === "none_real") {
    and.push({ NOT: { SupplierProduct: { some: { Supplier: { isPlaceholder: false } } } } });
  } else if (q.supplier) {
    and.push({ SupplierProduct: { some: { supplierId: String(q.supplier) } } });
  }
  if (and.length) where.AND = and;
  return where;
}

// GET /api/products?search=&status=&tierLevel=&added=&supplier=&sort=&limit=&offset=
async function listProducts(req, res) {
  const { limit, offset } = req.query;

  try {
    const where = buildProductWhere(req.query);
    const orderBy =
      req.query.sort === "added_desc"
        ? [{ shopifyCreatedAt: { sort: "desc", nulls: "last" } }]
        : req.query.sort === "added_asc"
          ? [{ shopifyCreatedAt: { sort: "asc", nulls: "last" } }]
          : req.query.sort === "stock_desc"
            ? [{ totalInventory: { sort: "desc", nulls: "last" } }, { title: "asc" }]
            : req.query.sort === "stock_asc"
              ? [{ totalInventory: { sort: "asc", nulls: "last" } }, { title: "asc" }]
              : { syncedAt: "desc" };

    const take = Math.min(Number(limit) || 50, 200);
    const skip = Number(offset) || 0;

    const [items, total] = await Promise.all([
      prisma.product.findMany({
        where,
        take,
        skip,
        orderBy,
        select: {
          id: true,
          title: true,
          handle: true,
          vendor: true,
          productType: true,
          priceMin: true,
          priceMax: true,
          status: true,
          tierLevel: true,
          imageUrls: true,
          shopifyCreatedAt: true,
          totalInventory: true,
          descriptionHtml: true,
          _count: { select: { Variant: true } },
          SupplierProduct: { select: { Supplier: { select: { id: true, name: true, isPlaceholder: true } } } },
        },
      }),
      prisma.product.count({ where }),
    ]);

    // one entry per supplier, not per linked variant
    const rows = items.map(({ SupplierProduct, descriptionHtml, ...p }) => {
      const suppliers = new Map();
      for (const sp of SupplierProduct) suppliers.set(sp.Supplier.id, sp.Supplier);
      return { ...p, hasDescription: Boolean(descriptionHtml), suppliers: [...suppliers.values()] };
    });

    res.json({ items: rows, total, limit: take, offset: skip });
  } catch (err) {
    console.error("listProducts error:", err);
    res.status(500).json({ error: "Failed to list products" });
  }
}

async function getProductById(req, res) {
  const { id } = req.params;

  try {
    const product = await prisma.product.findUnique({
      where: { id },
      include: {
        Variant: {
          include: { AvailabilityState: true },
        },
      },
    });

    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }

    res.json({ product });
  } catch (err) {
    console.error("getProductById error:", err);
    res.status(500).json({ error: "Failed to fetch product" });
  }
}

// GET /api/products/:id/shopify — the product as it is in Shopify right now:
// images, description, stock per variant and cost (Shopify's inventory item
// cost, which the import pipeline sets). Staff-only: includes cost prices.
// A product "without variants" is one Default Title variant in Shopify, so
// its stock is that variant's.
async function getProductShopifyDetail(req, res) {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      select: { id: true, shopifyProductId: true, SupplierProduct: { select: { variantId: true, costPrice: true, Supplier: { select: { name: true, isPlaceholder: true } } } } },
    });
    if (!product) return res.status(404).json({ error: "Product not found" });

    const client = axios.create({
      baseURL: `https://${env.shopify.shopDomain}/admin/api/${SHOPIFY_API_VERSION}`,
      headers: { "X-Shopify-Access-Token": await getValidAccessToken() },
      timeout: 15000,
    });
    let p;
    try {
      p = (await client.get(`/products/${product.shopifyProductId}.json`)).data.product;
    } catch (err) {
      if (err.response?.status === 404) return res.status(404).json({ error: "This product no longer exists in Shopify." });
      throw err;
    }

    const costByItem = {};
    const itemIds = p.variants.map((v) => v.inventory_item_id).filter(Boolean);
    for (let i = 0; i < itemIds.length; i += 100) {
      const r = await client.get("/inventory_items.json", { params: { ids: itemIds.slice(i, i + 100).join(","), limit: 100 } });
      for (const it of r.data.inventory_items || []) costByItem[it.id] = { cost: it.cost === null ? null : Number(it.cost), tracked: it.tracked };
    }

    const localVariants = await prisma.variant.findMany({ where: { productId: product.id }, select: { id: true, shopifyVariantId: true } });
    const localIdByShopify = new Map(localVariants.map((v) => [v.shopifyVariantId, v.id]));
    const supplierCostByVariant = new Map();
    for (const sp of product.SupplierProduct) if (sp.variantId && sp.costPrice !== null && !sp.Supplier.isPlaceholder) supplierCostByVariant.set(sp.variantId, { cost: Number(sp.costPrice), supplier: sp.Supplier.name });

    const variants = p.variants.map((v) => {
      const inv = costByItem[v.inventory_item_id] || {};
      const local = supplierCostByVariant.get(localIdByShopify.get(String(v.id)));
      return {
        id: String(v.id),
        title: v.title,
        sku: v.sku || null,
        price: Number(v.price),
        inventoryQuantity: v.inventory_management ? v.inventory_quantity : null, // null = Shopify doesn't track stock
        inventoryPolicy: v.inventory_policy,
        cost: inv.cost ?? null,
        supplierCost: local?.cost ?? null,
        supplierName: local?.supplier ?? null,
      };
    });
    const tracked = variants.filter((v) => v.inventoryQuantity !== null);

    res.json({
      data: {
        status: p.status,
        descriptionHtml: p.body_html || "",
        images: (p.images || []).sort((a, b) => a.position - b.position).map((i) => ({ id: String(i.id), src: i.src, alt: i.alt || "", position: i.position, variantIds: (i.variant_ids || []).map(String) })),
        hasVariants: !(p.variants.length === 1 && p.variants[0].title === "Default Title"),
        variants,
        totalInventory: tracked.length ? tracked.reduce((a, v) => a + (v.inventoryQuantity || 0), 0) : null,
        adminUrl: `https://${env.shopify.shopDomain}/admin/products/${p.id}`,
      },
    });
  } catch (err) {
    console.error("getProductShopifyDetail error:", err.response?.data || err.message);
    res.status(502).json({ error: "Couldn't load this product from Shopify." });
  }
}

// POST /api/products/status  { productIds: [...≤25], status: "draft" | "active" }
// Sets the status in Shopify first, then locally (the products/update
// webhook would sync it too, but the dashboard shouldn't wait for it).
// Products that are still a pending import draft are never activated
// here — that has to go through the approval queue, which also links
// the supplier.
async function setProductsStatus(req, res) {
  const { productIds, status } = req.body || {};
  if (!["draft", "active"].includes(status)) return res.status(400).json({ error: "status must be draft or active" });
  if (!Array.isArray(productIds) || productIds.length === 0) return res.status(400).json({ error: "productIds required" });
  if (productIds.length > MAX_STATUS_CHUNK) return res.status(400).json({ error: `At most ${MAX_STATUS_CHUNK} products per request` });

  try {
    const products = await prisma.product.findMany({
      where: { id: { in: productIds.map(String) } },
      select: { id: true, shopifyProductId: true, title: true, status: true },
    });
    const pendingDrafts = status === "active"
      ? new Set((await prisma.productDraft.findMany({
          where: { approvalStatus: "PENDING", shopifyDraftProductId: { in: products.map((p) => p.shopifyProductId) } },
          select: { shopifyDraftProductId: true },
        })).map((d) => d.shopifyDraftProductId))
      : new Set();

    const client = axios.create({
      baseURL: `https://${env.shopify.shopDomain}/admin/api/${SHOPIFY_API_VERSION}`,
      headers: { "X-Shopify-Access-Token": await getValidAccessToken() },
      timeout: 15000,
    });

    const results = [];
    for (const p of products) {
      if (p.status === status) { results.push({ id: p.id, result: "unchanged" }); continue; }
      if (pendingDrafts.has(p.shopifyProductId)) { results.push({ id: p.id, result: "skipped", reason: "Waiting in the approval queue" }); continue; }
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            await client.put(`/products/${p.shopifyProductId}.json`, { product: { id: Number(p.shopifyProductId), status } });
            break;
          } catch (err) {
            if (err.response?.status === 429 && attempt < 3) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
            throw err;
          }
        }
        await prisma.product.update({ where: { id: p.id }, data: { status } });
        results.push({ id: p.id, result: "changed" });
      } catch (err) {
        const msg = err.response?.status === 404 ? "Not found in Shopify" : err.response?.data?.errors ? JSON.stringify(err.response.data.errors).slice(0, 200) : err.message;
        results.push({ id: p.id, result: "failed", reason: msg });
      }
    }
    for (const id of productIds) if (!products.some((p) => p.id === id)) results.push({ id, result: "failed", reason: "Product not found" });

    const changed = results.filter((r) => r.result === "changed").map((r) => r.id);
    if (changed.length) {
      await prisma.auditLog.create({
        data: {
          actorType: "STAFF",
          actorId: req.staffUser?.id || null,
          action: status === "draft" ? "PRODUCTS_SET_DRAFT" : "PRODUCTS_SET_ACTIVE",
          entityType: "Product",
          entityId: changed.length === 1 ? changed[0] : `${changed.length} products`,
          afterState: { status, productIds: changed, by: req.staffUser?.email || null },
          source: "dashboard",
        },
      }).catch((err) => console.error("product status audit log failed:", err.message));
    }

    res.json({ results });
  } catch (err) {
    console.error("setProductsStatus error:", err);
    res.status(500).json({ error: "Couldn't change the product status. Try again." });
  }
}

// GET /api/products/:id/delete-check — what deleting it would take with it,
// for the dashboard's warning before staff confirm.
async function getProductDeleteCheck(req, res) {
  try {
    const impact = await getDeletionImpact(String(req.params.id));
    if (!impact) return res.status(404).json({ error: "Product not found" });
    res.json({ data: impact });
  } catch (err) {
    console.error("getProductDeleteCheck error:", err);
    res.status(500).json({ error: "Couldn't check the product. Try again." });
  }
}

// DELETE /api/products/:id  { confirm: "DELETE" }
// Permanently deletes the product in Shopify, then here (supplier links,
// availability, variants, offers on them, supplier image submissions). If
// it was still waiting in the import approval queue, that draft is marked
// rejected. Nothing local changes unless Shopify's delete succeeded (or the
// product was already gone from Shopify).
async function deleteProduct(req, res) {
  if (req.body?.confirm !== "DELETE") return res.status(400).json({ error: 'Send { confirm: "DELETE" } to delete a product' });
  const id = String(req.params.id);
  try {
    const product = await prisma.product.findUnique({
      where: { id },
      select: { id: true, title: true, vendor: true, status: true, shopifyProductId: true },
    });
    if (!product) return res.status(404).json({ error: "Product not found" });
    const impact = await getDeletionImpact(id);

    // Leftover test rows (no real Shopify id) were never in Shopify — local only.
    let alreadyGone = !isShopifyId(product.shopifyProductId);
    const client = axios.create({
      baseURL: `https://${env.shopify.shopDomain}/admin/api/${SHOPIFY_API_VERSION}`,
      headers: { "X-Shopify-Access-Token": await getValidAccessToken() },
      timeout: 20000,
    });
    for (let attempt = 1; !alreadyGone; attempt++) {
      try {
        await client.delete(`/products/${product.shopifyProductId}.json`);
        break;
      } catch (err) {
        if (err.response?.status === 404) { alreadyGone = true; break; }
        if (err.response?.status === 429 && attempt < 4) { await new Promise((r) => setTimeout(r, 1500 * attempt)); continue; }
        throw err;
      }
    }

    if (impact.pendingImportDraft) {
      await prisma.productDraft.updateMany({
        where: { approvalStatus: "PENDING", shopifyDraftProductId: product.shopifyProductId },
        data: { approvalStatus: "REJECTED", approvedVia: "DASHBOARD", decidedBy: req.staffUser?.email || null, decidedAt: new Date() },
      });
    }
    await deleteLocalProduct(id);

    await prisma.auditLog.create({
      data: {
        actorType: "STAFF",
        actorId: req.staffUser?.id || null,
        action: "PRODUCT_DELETED",
        entityType: "Product",
        entityId: id,
        beforeState: { ...impact, vendor: product.vendor, shopifyProductId: product.shopifyProductId, alreadyGoneFromShopify: alreadyGone },
        afterState: { by: req.staffUser?.email || null },
        source: "dashboard",
      },
    }).catch((err) => console.error("product delete audit log failed:", err.message));

    res.json({ data: { deleted: true, alreadyGoneFromShopify: alreadyGone } });
  } catch (err) {
    console.error("deleteProduct error:", err.response?.data || err);
    const errors = err.response?.data?.errors;
    res.status(err.response ? 400 : 500).json({
      error: errors ? `Shopify: ${typeof errors === "string" ? errors : JSON.stringify(errors)}`.slice(0, 300) : "Couldn't delete the product. Nothing was changed. Try again.",
    });
  }
}

module.exports = { buildProductWhere, listProducts, getProductById, getProductShopifyDetail, setProductsStatus, getProductDeleteCheck, deleteProduct };
