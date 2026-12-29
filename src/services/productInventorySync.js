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

const axios = require("axios");
const { prisma } = require("../lib/prisma");
const { env } = require("../config/env");
const { getValidAccessToken } = require("./shopifyAuth");

const SHOPIFY_API_VERSION = "2024-10";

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

// The webhooks are subscribed on 2026-07, whose products/create|update
// payloads carry no inventory_quantity / inventory_management. Without
// this, stock only landed if the inventory_levels/update webhook happened
// to arrive after the product row existed — and the bulk import sets stock
// seconds after creating a product, so that race was often lost. When a
// payload lacks the stock fields, read them from the 2024-10 REST API (which
// still returns them) and fill them into the payload's variants.
function payloadLacksStock(variants) {
  return (variants || []).some((v) => !("inventory_quantity" in v) || !("inventory_management" in v));
}

async function fillVariantStockFromShopify(shopifyProductId, variants) {
  if (!payloadLacksStock(variants)) return variants;
  const url = `https://${env.shopify.shopDomain}/admin/api/${SHOPIFY_API_VERSION}/products/${shopifyProductId}.json`;
  let data;
  for (let attempt = 1; ; attempt++) {
    try {
      ({ data } = await axios.get(url, {
        headers: { "X-Shopify-Access-Token": await getValidAccessToken() },
        params: { fields: "id,variants" },
        timeout: 10000,
      }));
      break;
    } catch (err) {
      if (err.response?.status === 429 && attempt < 4) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }
      throw err;
    }
  }
  const live = new Map((data.product?.variants || []).map((v) => [String(v.id), v]));
  return variants.map((v) => {
    const l = live.get(String(v.id));
    if (!l) return v;
    return {
      ...v,
      inventory_item_id: v.inventory_item_id ?? l.inventory_item_id,
      inventory_quantity: l.inventory_quantity,
      inventory_management: l.inventory_management,
    };
  });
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

module.exports = { fillVariantStockFromShopify, variantInventoryFields, recomputeProductInventory, applyInventoryLevel };
