// services/productInventorySync.js
//
// Local copy of Shopify stock, for the Products page (stock column, in /
// out of stock filter). Shopify stays the source of truth; this is kept in
// step by:
//   - products/create|update webhooks  (variant inventory_quantity)
//   - inventory_levels/update webhook   (one item's "available" — the store
//     has a single location, so that IS the item's stock)
//   - the scheduler's nightly reconciliation (importAllProducts)
// A variant whose stock Shopify doesn't track has inventoryTracked=false and
// inventoryQuantity=null. Product.totalInventory is the sum over tracked
// variants, null when none are tracked.

const { prisma } = require("../lib/prisma");

// Fields for a Variant row from a Shopify REST variant object. The webhooks
// are on a newer API version than our REST calls; if a payload doesn't
// carry the stock fields at all, leave the stored values alone instead of
// wiping them (inventory_levels/update and the nightly sync still fill them).
function variantInventoryFields(v) {
  if (!("inventory_quantity" in v) || !("inventory_management" in v)) {
    return v.inventory_item_id ? { inventoryItemId: String(v.inventory_item_id) } : {};
  }
  const tracked = Boolean(v.inventory_management);
  return {
    inventoryItemId: v.inventory_item_id ? String(v.inventory_item_id) : null,
    inventoryTracked: tracked,
    inventoryQuantity: tracked && Number.isFinite(Number(v.inventory_quantity)) ? Number(v.inventory_quantity) : null,
  };
}

async function recomputeProductInventory(productId) {
  const variants = await prisma.variant.findMany({
    where: { productId },
    select: { inventoryTracked: true, inventoryQuantity: true },
  });
  const tracked = variants.filter((v) => v.inventoryTracked && v.inventoryQuantity !== null);
  const totalInventory = tracked.length ? tracked.reduce((a, v) => a + v.inventoryQuantity, 0) : null;
  await prisma.product.update({ where: { id: productId }, data: { totalInventory } });
  return totalInventory;
}

// inventory_levels/update: { inventory_item_id, location_id, available }
async function applyInventoryLevel({ inventory_item_id, available }) {
  if (!inventory_item_id) return { updated: 0 };
  const variants = await prisma.variant.findMany({
    where: { inventoryItemId: String(inventory_item_id) },
    select: { id: true, productId: true },
  });
  if (variants.length === 0) return { updated: 0 };
  const qty = available === null || available === undefined ? null : Number(available);
  for (const v of variants) {
    await prisma.variant.update({
      where: { id: v.id },
      data: { inventoryQuantity: qty, inventoryTracked: qty !== null },
    });
  }
  for (const productId of new Set(variants.map((v) => v.productId))) await recomputeProductInventory(productId);
  return { updated: variants.length };
}

module.exports = { variantInventoryFields, recomputeProductInventory, applyInventoryLevel };
