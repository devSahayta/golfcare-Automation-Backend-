// services/productDeletion.js
//
// Removing a product from Golf Care OS's database — shared by the
// products/delete webhook (deleted in Shopify) and the Products page's
// "Delete product" (staff delete it here, which deletes it in Shopify too).
//
// Deleted explicitly, in foreign-key-safe order, rather than relying on
// cascades: SupplierProduct.variantId and SupplierImageSubmission.productId
// have no onDelete: Cascade, so letting Postgres resolve it would fail with
// a foreign key violation for any product that has them. What does cascade
// on its own: AvailabilityState (+ its logs), Variant, and Offers on those
// variants; other products that were superseded by this one get
// supersededById set to null. Orders keep their line items as a JSON
// snapshot, so historical orders are unaffected.

const { prisma } = require("../lib/prisma");

// Real Shopify product ids are numeric. Anything else is a row that was
// never in Shopify (test data inserted straight into the database) — delete
// it locally only; Shopify would just reject the id.
function isShopifyId(shopifyProductId) {
  return /^\d+$/.test(String(shopifyProductId || ""));
}

// What deleting this product takes with it — for the dashboard's warning.
async function getDeletionImpact(productId) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: {
      id: true,
      title: true,
      status: true,
      shopifyProductId: true,
      totalInventory: true,
      _count: { select: { Variant: true, SupplierProduct: true, SupplierImageSubmission: true } },
    },
  });
  if (!product) return null;
  const [offers, suppliers, pendingDraft] = await Promise.all([
    prisma.offer.count({ where: { Variant: { productId } } }),
    prisma.supplierProduct.findMany({
      where: { productId },
      select: { Supplier: { select: { name: true, isPlaceholder: true } } },
      distinct: ["supplierId"],
    }),
    prisma.productDraft.findFirst({
      where: { approvalStatus: "PENDING", shopifyDraftProductId: product.shopifyProductId },
      select: { id: true },
    }),
  ]);
  return {
    id: product.id,
    title: product.title,
    status: product.status,
    totalInventory: product.totalInventory,
    variantCount: product._count.Variant,
    supplierLinkCount: product._count.SupplierProduct,
    supplierNames: suppliers.map((s) => s.Supplier?.name).filter(Boolean),
    imageSubmissionCount: product._count.SupplierImageSubmission,
    offerCount: offers,
    pendingImportDraft: Boolean(pendingDraft),
    notInShopify: !isShopifyId(product.shopifyProductId),
  };
}

// Removes the product and everything hanging off it from our database.
// Returns false if it wasn't there (never synced, or already removed).
async function deleteLocalProduct(productId) {
  const exists = await prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
  if (!exists) return false;
  await prisma.$transaction([
    prisma.availabilityLog.deleteMany({ where: { AvailabilityState: { productId } } }),
    prisma.availabilityState.deleteMany({ where: { productId } }),
    prisma.supplierImageSubmission.deleteMany({ where: { productId } }),
    prisma.supplierProduct.deleteMany({ where: { productId } }),
    prisma.variant.deleteMany({ where: { productId } }),
    prisma.product.delete({ where: { id: productId } }),
  ]);
  return true;
}

module.exports = { getDeletionImpact, deleteLocalProduct, isShopifyId };
