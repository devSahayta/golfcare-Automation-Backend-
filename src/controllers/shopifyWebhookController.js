// controllers/shopifyWebhookController.js
//
// Prisma-based, matched to the real schema:
//   - Product.shopifyProductId / Variant.shopifyVariantId / Order.shopifyOrderId
//     are all Strings, unique — Shopify's numeric ids are cast to String.
//   - Upserts on those unique fields are naturally idempotent: a re-delivered
//     webhook just re-writes the same row, so there's no separate webhook-
//     event log table needed (there isn't one in the schema).
//   - Shopify stock is mirrored onto Variant.inventoryQuantity /
//     Product.totalInventory (services/productInventorySync.js) for the
//     Products page. That is separate from availability, which stays an
//     explicitly-confirmed concept (AvailabilityState: SUPPLIER_CONFIRMED /
//     MANUAL_OWNER / AGENT_INFERRED) — stock numbers never write it.
//
// IMPORTANT — serverless constraint: every handler awaits ALL its database
// work BEFORE calling res.send(). On Vercel, a function can be frozen or
// killed the instant a response is sent, so any code after res.send() is
// not guaranteed to finish — it can leave a Prisma connection open and
// never released, which then starves a completely unrelated later request.
// (This is exactly what caused the connection-pool-timeout errors showing
// up under /api/users instead of the webhook route itself.) Respond-fast-
// then-process-in-background is a pattern for always-on servers only;
// don't reintroduce it here.

const { prisma } = require("../lib/prisma");
const {
  fetchCurrentProduct,
  variantInventoryFields,
  recomputeProductInventory,
  applyInventoryLevel,
} = require("../services/productInventorySync");
const {
  maybeSendMembershipInvite,
} = require("../services/membershipInviteService");
const {
  computeFloorPrice,
} = require("../services/pricingEngine/computeEnvelope");
const {
  loadPricingConfig,
} = require("../services/pricingEngine/pricingConfigLoader");

function computePriceRange(variants) {
  const prices = (variants || [])
    .map((v) => parseFloat(v.price))
    .filter((p) => !Number.isNaN(p));
  if (prices.length === 0) return { priceMin: 0, priceMax: 0 };
  return { priceMin: Math.min(...prices), priceMax: Math.max(...prices) };
}

// Normalizes a raw phone string from Shopify into the same bare-digits,
// country-code-prefixed format already used for waPhone everywhere else in
// the system (confirmed from a real Customer row: "916382592767" — digits
// only, "91" + 10-digit number, no "+", no spaces/dashes). Shopify can hand
// back "+91 63825 92767", "+916382592767", a bare 10-digit local number, or
// occasionally a leading-0 STD-style number, depending on how the customer
// entered it at checkout — all four collapse to the same normalized form.
//
// Deliberately conservative: if the digit count doesn't match a recognizable
// Indian mobile number, this returns null rather than guessing — creating a
// Customer row with a wrong waPhone would silently break future WhatsApp
// sends to them (wrong recipient, or simply undeliverable) and would never
// self-correct, since nothing else in the system re-derives waPhone later.
function normalizePhone(raw) {
  if (!raw) {
    console.log(
      `[shopify webhook] normalizePhone called with no value (null/undefined/empty) — nothing to normalize.`,
    );
    return null;
  }
  const digits = String(raw).replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  if (digits.length === 11 && digits.startsWith("0"))
    return `91${digits.slice(1)}`;
  console.log(
    `[shopify webhook] phone "${raw}" didn't normalize to a recognizable Indian number — skipping.`,
  );
  return null;
}

// Module 6 — category-based defaults for isConsumable/replenishDays/
// upsellPath, applied ONLY on genuine creation (never in the update
// block below — a human may deliberately change these away from the
// default later, via a bulk script or eventually a dashboard, and an
// update must never stomp that). Mirrors the one-time bulk
// classification applied to the existing catalog on 2026-09-26 — same
// categories, same target products — so a product that syncs in
// tomorrow (via a real Shopify products/create webhook, or via Module
// 5.2's supplier-onboarding approval flow, which calls this same
// function) gets treated identically to one classified in that pass,
// with no separate manual step needed.
const CONSUMABLE_REPLENISH_DAYS = {
  Balls: 50,
  "Golf Balls": 50,
  "High Visibility Balls": 50,
  Tees: 30,
  Gloves: 105,
};
const CLUB_UPSELL_TYPES = new Set([
  "Drivers",
  "Fairway Woods",
  "Hybrids",
  "Irons",
  "Iron Sets",
  "Individual Irons",
  "Utility Irons",
  "Wedges",
  "Putters",
  "Package Sets",
  "Individual Club",
  "Junior Individual Club",
  "Chippers",
]);
const UPSELL_BALL_TARGET_ID = "3cb474b6-79c2-4976-b0f2-b577f07eabfd"; // Srixon Distance Golf Balls (Pack of 12)
const UPSELL_GLOVE_TARGET_ID = "f4b8646d-8787-4aad-9227-69f8dc6771d3"; // Viper Golf Men's Tour Pro Cabretta Glove

function classifyNewProduct(productType) {
  const replenishDays = CONSUMABLE_REPLENISH_DAYS[productType];
  if (replenishDays) {
    return { isConsumable: true, replenishDays };
  }
  if (CLUB_UPSELL_TYPES.has(productType)) {
    return { upsellPath: [UPSELL_BALL_TARGET_ID, UPSELL_GLOVE_TARGET_ID] };
  }
  return {};
}

/* ─── products/create, products/update ──────────────────────────────────── */

async function handleProductUpsert(req, res) {
  // Save Shopify's current state, not the webhook's snapshot (late / out-of-
  // order deliveries, and 2026-07 payloads carry no stock) — see
  // productInventorySync.fetchCurrentProduct. If that read fails, fall back
  // to the payload; variantInventoryFields then leaves stock as it was.
  let product = req.body;
  try {
    const current = await fetchCurrentProduct(req.body.id);
    if (!current) {
      // Deleted in Shopify since this webhook was sent — products/delete
      // removes (or already removed) the local row; don't bring it back.
      console.log(`[shopify webhook] product ${req.body.id} no longer in Shopify — skipping upsert`);
      return res.status(200).send("ok");
    }
    product = current;
  } catch (err) {
    console.error(`[shopify webhook] couldn't read product ${req.body.id} from Shopify, using the payload:`, err.response?.status || err.message);
  }

  try {
    const { priceMin, priceMax } = computePriceRange(product.variants);

    const savedProduct = await prisma.product.upsert({
      where: { shopifyProductId: String(product.id) },
      create: {
        shopifyProductId: String(product.id),
        handle: product.handle,
        title: product.title,
        vendor: product.vendor || null,
        productType: product.product_type || null,
        tags: product.tags
          ? product.tags
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : [],
        descriptionHtml: product.body_html || null,
        imageUrls: (product.images || []).map((img) => img.src),
        priceMin,
        priceMax,
        status: product.status,
        syncedAt: new Date(),
        ...(product.created_at ? { shopifyCreatedAt: new Date(product.created_at) } : {}),
        ...classifyNewProduct(product.product_type || null),
      },
      update: {
        handle: product.handle,
        title: product.title,
        vendor: product.vendor || null,
        productType: product.product_type || null,
        tags: product.tags
          ? product.tags
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : [],
        descriptionHtml: product.body_html || null,
        imageUrls: (product.images || []).map((img) => img.src),
        priceMin,
        priceMax,
        status: product.status,
        syncedAt: new Date(),
        ...(product.created_at ? { shopifyCreatedAt: new Date(product.created_at) } : {}),
      },
    });

    for (const v of product.variants || []) {
      await prisma.variant.upsert({
        where: { shopifyVariantId: String(v.id) },
        create: {
          shopifyVariantId: String(v.id),
          productId: savedProduct.id,
          sku: v.sku || null,
          title: v.title || "Default",
          price: v.price ? parseFloat(v.price) : 0,
          compareAtPrice: v.compare_at_price
            ? parseFloat(v.compare_at_price)
            : null,
          optionValues: {
            option1: v.option1 || null,
            option2: v.option2 || null,
            option3: v.option3 || null,
          },
          ...variantInventoryFields(v),
        },
        update: {
          sku: v.sku || null,
          title: v.title || "Default",
          price: v.price ? parseFloat(v.price) : 0,
          compareAtPrice: v.compare_at_price
            ? parseFloat(v.compare_at_price)
            : null,
          optionValues: {
            option1: v.option1 || null,
            option2: v.option2 || null,
            option3: v.option3 || null,
          },
          ...variantInventoryFields(v),
        },
      });
    }
    await recomputeProductInventory(savedProduct.id);

    res.status(200).send("ok");
  } catch (err) {
    console.error("handleProductUpsert error:", err);
    res.status(500).send("error");
  }
}

/* ─── products/delete ────────────────────────────────────────────────────── */

// Was previously a soft delete (status -> "archived", row kept forever).
// Changed to a real delete: a leftover archived row with no live Shopify
// counterpart is exactly what caused a real bug (module 5.2's "does this
// product already exist" check found an archived phantom row and tried
// to write availability to a Shopify variant that was 404 — confirmed by
// tracing a real write-back failure back to a leftover archived row from
// an earlier deleted test product). Nothing else in the schema references
// Product/Variant by foreign key outside of what's deleted below — Order
// stores lineItems as a Json snapshot, not a live reference, so historical
// orders are unaffected by a product being removed.
//
// Deleted explicitly, in FK-safe order, rather than relying on automatic
// cascade: SupplierProduct.variantId -> Variant has no onDelete: Cascade
// (unlike SupplierProduct.productId, AvailabilityState's two FKs, and
// Variant.productId, which all do) — letting Postgres's cascade resolve
// on its own risks a foreign key violation on that one relation.
async function handleProductDelete(req, res) {
  const { id: shopifyProductId } = req.body;

  try {
    const product = await prisma.product.findUnique({
      where: { shopifyProductId: String(shopifyProductId) },
      select: { id: true, title: true },
    });
    if (!product) {
      res.status(200).send("ok"); // never synced, or already removed — nothing to do
      return;
    }

    await prisma.availabilityLog.deleteMany({
      where: { AvailabilityState: { productId: product.id } },
    });
    await prisma.availabilityState.deleteMany({
      where: { productId: product.id },
    });
    await prisma.supplierProduct.deleteMany({
      where: { productId: product.id },
    });
    await prisma.variant.deleteMany({ where: { productId: product.id } });
    await prisma.product.delete({ where: { id: product.id } });

    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        action: "product_deleted_on_shopify",
        entityType: "Product",
        entityId: product.id,
        beforeState: {
          title: product.title,
          shopifyProductId: String(shopifyProductId),
        },
        source: "shopify_webhook",
      },
    });

    res.status(200).send("ok");
  } catch (err) {
    console.error("handleProductDelete error:", err);
    res.status(500).send("error");
  }
}

/* ─── inventory_levels/update ───────────────────────────────────────────── */
// Mirrors the new stock onto the matching variant(s) and the product total.
// The store has one location, so "available" is the item's whole stock.
async function handleInventoryLevelUpdate(req, res) {
  const { inventory_item_id, available } = req.body;
  try {
    const { updated } = await applyInventoryLevel({ inventory_item_id, available });
    if (!updated) {
      console.log(`[shopify webhook] inventory_levels/update — no local variant for inventory_item_id=${inventory_item_id} (available=${available})`);
    }
    res.status(200).send("ok");
  } catch (err) {
    console.error("handleInventoryLevelUpdate error:", err);
    res.status(500).send("error");
  }
}

/* ─── shared: resolve-or-create a Customer from a Shopify "customer" blob ── */
//
// Used by both handleOrderUpsert (fallback) and handleCustomerUpsert
// (primary path). Centralized so both handlers agree on exactly what
// counts as "the same customer" and how a brand-new one gets created —
// previously handleCustomerUpsert had its own copy of this logic and
// simply never created anything on a miss (see handleCustomerUpsert's
// comment below for why that was a real bug for website-only customers).
//
// Returns the Customer's internal id, or null if there's no usable phone
// to key off (waPhone is required + unique on the schema, so a Customer
// row can never be created without one).
async function resolveOrCreateCustomerFromShopify({
  shopifyCustomerId,
  phoneRaw,
  firstName,
  lastName,
  email,
}) {
  // 1. Already linked by shopifyCustomerId — nothing to do.
  if (shopifyCustomerId) {
    const byShopifyId = await prisma.customer.findUnique({
      where: { shopifyCustomerId: String(shopifyCustomerId) },
      select: { id: true },
    });
    if (byShopifyId) return byShopifyId.id;
  }

  const phone = normalizePhone(phoneRaw);
  if (!phone) return null;

  // 2. An existing Customer (e.g. onboarded via the WhatsApp agent) with
  //    this phone but no shopifyCustomerId yet — link it.
  const byPhone = await prisma.customer.findUnique({
    where: { waPhone: phone },
    select: { id: true, shopifyCustomerId: true },
  });
  if (byPhone) {
    if (shopifyCustomerId && !byPhone.shopifyCustomerId) {
      await prisma.customer.update({
        where: { id: byPhone.id },
        data: {
          shopifyCustomerId: String(shopifyCustomerId),
          updatedAt: new Date(),
        },
      });
    }
    return byPhone.id;
  }

  // 3. No match anywhere — this is a genuinely new, website-only customer.
  //    Create them so they're visible in the Customers table and reachable
  //    by the sales agent for follow-up, same as a WhatsApp-onboarded one.
  try {
    const created = await prisma.customer.create({
      data: {
        shopifyCustomerId: shopifyCustomerId ? String(shopifyCustomerId) : null,
        waPhone: phone,
        firstName: firstName || null,
        lastName: lastName || null,
        email: email || null,
      },
    });
    console.log(
      `[shopify webhook] created new Customer ${created.id} from Shopify data (phone ${phone}).`,
    );
    return created.id;
  } catch (err) {
    // Unique constraint race — another webhook for the same customer
    // (e.g. customers/create and orders/create arriving back-to-back)
    // created the row a moment ago. Look it up instead of failing.
    if (err.code === "P2002") {
      const retried = await prisma.customer.findUnique({
        where: { waPhone: phone },
        select: { id: true },
      });
      return retried?.id || null;
    }
    throw err;
  }
}

/* ─── Member Pricing Engine Phase 4 — order margin safety net ──────────── */
//
// Runs once per genuinely new order (see handleOrderUpsert's
// `saved.__isNewOrder` gate below — guaranteed to fire for exactly one
// invocation per order, same lock-backed guarantee the membership-invite
// dispatch already relies on). Never blocks anything — the order is
// already placed and paid by the time this webhook fires — it only
// recomputes the real floor for each line item from our own cost data
// and flags (via AuditLog) anything that landed below it: a stacked
// discount, a reused/leaked code, a bug, anything. Tejas sees it, the
// customer's order is untouched.
//
// Deliberately NOT inside the $transaction/advisory-lock block above —
// this is read-only plus one AuditLog write, nothing that needs to be
// atomic with the order upsert itself, so it runs after commit, same
// reasoning as why maybeSendMembershipInvite runs after commit too.
async function runOrderMarginCheck(order) {
  try {
    const lineItems = order.lineItems || [];
    const shopifyVariantIds = lineItems
      .map((li) => (li.variant_id != null ? String(li.variant_id) : null))
      .filter(Boolean);
    if (!shopifyVariantIds.length) return;

    const [variants, primarySupplierProducts] = await Promise.all([
      prisma.variant.findMany({
        where: { shopifyVariantId: { in: shopifyVariantIds } },
      }),
      prisma.supplierProduct.findMany({
        where: { isPrimary: true },
      }),
    ]);
    const variantByShopifyId = new Map(
      variants.map((v) => [v.shopifyVariantId, v]),
    );
    const costByVariantId = new Map(
      primarySupplierProducts
        .filter((sp) => sp.variantId)
        .map((sp) => [sp.variantId, sp.costPrice]),
    );

    const config = await loadPricingConfig();
    const violations = [];

    for (const li of lineItems) {
      const variant = variantByShopifyId.get(String(li.variant_id));
      if (!variant) continue; // not a product we track pricing for (or a draft/custom line item)
      const costPrice = costByVariantId.get(variant.id);
      if (costPrice == null) continue; // no cost on file — nothing to check against

      const listPrice = Number(li.price);
      const qty = Number(li.quantity) || 1;
      if (!(listPrice > 0)) continue;

      // Shopify line items carry their OWN price (pre-discount) plus
      // whatever discount actually landed on that line —
      // discount_allocations is the real, authoritative amount actually
      // taken off, regardless of which discount code(s) produced it.
      const discountTotal = (li.discount_allocations || []).reduce(
        (sum, d) => sum + Number(d.amount || 0),
        0,
      );
      const actualUnitPrice = listPrice - discountTotal / qty;

      const floor = computeFloorPrice({
        costPrice: Number(costPrice),
        listPrice,
        config,
      });

      // Small epsilon — this is a safety-net alert, not a blocking
      // check, so a fraction-of-a-rupee rounding difference between
      // Shopify's own discount math and ours shouldn't fire a false
      // alarm for Tejas to chase.
      if (actualUnitPrice < floor - 0.5) {
        violations.push({
          variantId: variant.id,
          shopifyVariantId: variant.shopifyVariantId,
          title: li.title || variant.title,
          listPrice,
          actualUnitPrice: Math.round(actualUnitPrice * 100) / 100,
          floor,
        });
      }
    }

    if (violations.length) {
      await prisma.auditLog.create({
        data: {
          actorType: "SYSTEM",
          action: "order_below_floor_price",
          entityType: "Order",
          entityId: order.id,
          afterState: {
            orderNumber: order.orderNumber,
            discountCodes: order.discountCodes || [],
            violations,
          },
          source: "shopify_webhook",
        },
      });
      console.error(
        `[shopify webhook] order ${order.orderNumber} has ${violations.length} line item(s) priced below floor — see AuditLog (order_below_floor_price).`,
      );
    }
  } catch (err) {
    // Never let the margin check itself break webhook processing —
    // this is a safety net, not a required step.
    console.error("runOrderMarginCheck error:", err);
  }
}

/* ─── orders/create, orders/updated ─────────────────────────────────────── */

// All DB work is awaited BEFORE res.send() (serverless constraint).
async function handleOrderUpsert(req, res) {
  const order = req.body;

  // Unconditional entry log — fires every time this handler runs, regardless
  // of what happens downstream, so a "nothing happened" test case is always
  // visible in the logs rather than looking identical to "handler never ran."
  console.log(
    `[shopify webhook] orders webhook received — shopifyOrderId=${order.id}, name=${order.name}, customer.id=${order.customer?.id ?? "none"}, phone candidates: customer.phone=${order.customer?.phone ?? "none"}, customer.default_address.phone=${order.customer?.default_address?.phone ?? "none"}, order.phone=${order.phone ?? "none"}, billing_address.phone=${order.billing_address?.phone ?? "none"}, shipping_address.phone=${order.shipping_address?.phone ?? "none"}`,
  );

  try {
    // Resolve the Customer from Shopify's own numeric id first (fast path,
    // works once customers/create has run for this buyer at some point).
    //
    // Fallback: Shopify does NOT guarantee orders/create arrives after
    // customers/create for the same checkout, and a guest checkout can
    // omit the customer webhook entirely — so if the id lookup misses,
    // resolve-or-create from the order's own embedded customer/contact
    // data instead. This is what makes order sync self-sufficient for a
    // pure website buyer: the order is never left permanently orphaned
    // just because another webhook didn't fire first (or at all).
    const customerId = await resolveOrCreateCustomerFromShopify({
      shopifyCustomerId: order.customer?.id || null,
      phoneRaw:
        order.customer?.phone ||
        order.customer?.default_address?.phone ||
        order.phone ||
        order.billing_address?.phone ||
        order.shipping_address?.phone ||
        null,
      firstName: order.customer?.first_name || null,
      lastName: order.customer?.last_name || null,
      email: order.customer?.email || order.email || null,
    });

    // Shopify commonly fires orders/create and orders/updated for the SAME
    // order within ~1-2s of each other, as two separate, concurrent
    // serverless invocations. Everything below decides "is this order
    // genuinely new?" by reading first (findUnique) and upserting after —
    // a classic check-then-act race: both invocations can run their read
    // before either has committed its write, so both see `existing = null`
    // and both take the "new order" branch, double-applying the audit log,
    // the Customer stats rollup, AND the membership invite send. Confirmed
    // live on 2026-10-31 (two membership-invite WhatsApp messages for one
    // order; also at risk of silently double-counting orderCount/
    // lifetimeValue on every order, not just this feature).
    //
    // Fix: take a Postgres advisory lock keyed on this shopifyOrderId
    // before reading anything. A second concurrent invocation for the same
    // order blocks on this line until the first one's transaction commits
    // (the lock is transaction-scoped — pg_advisory_xact_lock — so it
    // releases automatically, no explicit unlock needed), at which point
    // its own findUnique correctly sees the row the first invocation just
    // wrote. Two invocations for two DIFFERENT orders never block each
    // other — hashtext(shopifyOrderId) only collides key-for-key.
    const saved = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${String(order.id)}))`;

      // Read the previous state so we can tell create from update, and log
      // only real changes (Shopify re-delivers webhooks).
      const existing = await tx.order.findUnique({
        where: { shopifyOrderId: String(order.id) },
        select: { id: true, financialStatus: true, fulfillmentStatus: true },
      });

      const saved = await tx.order.upsert({
        where: { shopifyOrderId: String(order.id) },
        create: {
          shopifyOrderId: String(order.id),
          customerId,
          orderNumber: String(order.name || order.order_number || order.id),
          totalPrice: parseFloat(order.total_price || 0),
          currency: order.currency || "INR",
          financialStatus: order.financial_status || "unknown",
          fulfillmentStatus: order.fulfillment_status || null,
          lineItems: order.line_items || [],
          discountCodes: (order.discount_codes || []).map((d) => d.code),
          placedAt: order.created_at ? new Date(order.created_at) : new Date(),
        },
        update: {
          customerId,
          financialStatus: order.financial_status || "unknown",
          fulfillmentStatus: order.fulfillment_status || null,
          lineItems: order.line_items || [],
          discountCodes: (order.discount_codes || []).map((d) => d.code),
        },
      });

      if (!existing) {
        // Member Pricing Engine Phase 4 — margin check runs once per
        // genuinely new order, same gate as the membership-invite dispatch
        // below. Stashed here (unconditional on customerId, unlike the
        // invite) and actually run AFTER the transaction commits — see
        // runOrderMarginCheck's own comment for why.
        saved.__isNewOrder = true;

        await tx.auditLog.create({
          data: {
            actorType: "SYSTEM",
            action: "order_created",
            entityType: "Order",
            entityId: saved.id,
            afterState: {
              orderNumber: saved.orderNumber,
              financialStatus: saved.financialStatus,
              fulfillmentStatus: saved.fulfillmentStatus,
              totalPrice: saved.totalPrice,
            },
            source: "shopify_webhook",
          },
        });

        // Roll this genuinely-new order into the linked Customer's aggregate
        // stats. Gated on `!existing` (first time THIS shopifyOrderId is
        // seen) so a webhook redelivery — orders/create retried, or
        // orders/updated arriving for the same order — never double-counts.
        // Read-then-write rather than Prisma's atomic `increment` for
        // lifetimeValue/orderCount because avgOrderValue and lastOrderAt are
        // derived from the post-update values, not simple increments.
        // Safe from the race now — see the advisory lock above.
        if (saved.customerId) {
          const customer = await tx.customer.findUnique({
            where: { id: saved.customerId },
            select: {
              orderCount: true,
              lifetimeValue: true,
              lastOrderAt: true,
            },
          });
          if (customer) {
            const newOrderCount = customer.orderCount + 1;
            const newLifetimeValue =
              Number(customer.lifetimeValue) + Number(saved.totalPrice);
            const newAvgOrderValue =
              newOrderCount > 0 ? newLifetimeValue / newOrderCount : 0;
            const newLastOrderAt =
              !customer.lastOrderAt || saved.placedAt > customer.lastOrderAt
                ? saved.placedAt
                : customer.lastOrderAt;

            const updatedCustomer = await tx.customer.update({
              where: { id: saved.customerId },
              data: {
                orderCount: newOrderCount,
                lifetimeValue: newLifetimeValue,
                avgOrderValue: newAvgOrderValue,
                lastOrderAt: newLastOrderAt,
                updatedAt: new Date(),
              },
            });

            // NEW — real-time membership invite. A genuinely new order (this
            // whole block is inside the `!existing` branch, which the
            // advisory lock above now guarantees only ONE concurrent
            // invocation ever enters per order) from a customer who isn't a
            // member yet is exactly the moment to ask: fresh off an order,
            // free program, no catch. Stashed on `saved` and sent AFTER this
            // transaction commits (see below the $transaction call) — a
            // network call has no business holding the DB lock open.
            saved.__updatedCustomerForInvite = updatedCustomer;
          }
        }
      } else if (
        existing.financialStatus !== saved.financialStatus ||
        existing.fulfillmentStatus !== saved.fulfillmentStatus
      ) {
        await tx.auditLog.create({
          data: {
            actorType: "SYSTEM",
            action: "order_status_changed",
            entityType: "Order",
            entityId: saved.id,
            beforeState: {
              financialStatus: existing.financialStatus,
              fulfillmentStatus: existing.fulfillmentStatus,
            },
            afterState: {
              financialStatus: saved.financialStatus,
              fulfillmentStatus: saved.fulfillmentStatus,
            },
            source: "shopify_webhook",
          },
        });
      }

      return saved;
    });

    // Fires only for the invocation that actually won the lock race and
    // found a genuinely new order (see __isNewOrder above) — outside the
    // transaction since this does its own DB reads plus an AuditLog write
    // and shouldn't hold the advisory lock open while it runs. Uses
    // `order.line_items` (the raw webhook payload) rather than
    // `saved.lineItems` purely for clarity; they're the same data.
    if (saved.__isNewOrder) {
      await runOrderMarginCheck({
        ...saved,
        lineItems: order.line_items || [],
      });
    }

    // Fires only for the invocation that actually won the lock race and
    // found a genuinely new order with a resolved Customer (see
    // __updatedCustomerForInvite above) — outside the transaction since
    // sendTemplate is a real network call and shouldn't hold the DB
    // transaction/lock open while it runs.
    if (saved.__updatedCustomerForInvite) {
      await maybeSendMembershipInvite(saved.__updatedCustomerForInvite);
    }

    // deliveredAt = first observed fulfilled; set once only.
    if (order.fulfillment_status === "fulfilled") {
      await prisma.order.updateMany({
        where: { shopifyOrderId: String(order.id), deliveredAt: null },
        data: { deliveredAt: new Date() },
      });
    }

    res.status(200).send("ok");
  } catch (err) {
    console.error("handleOrderUpsert error:", err);
    res.status(500).send("error");
  }
}

/* ─── customers/create, customers/update ────────────────────────────────── */

// Previously: on a miss (no existing Customer with a matching
// shopifyCustomerId OR phone), this handler just logged
// "not creating one from Shopify data" and returned 200 — meaning a
// customer who buys directly on the website and has never contacted you
// over WhatsApp was silently never added to the Customers table at all,
// and so was invisible to the sales agent for any follow-up. Now routed
// through the same resolve-or-create helper handleOrderUpsert's fallback
// uses, so this case actually creates the row.
async function handleCustomerUpsert(req, res) {
  const customer = req.body;

  console.log(
    `[shopify webhook] customers webhook received — shopifyCustomerId=${customer.id}, phone=${customer.phone ?? "none"}, default_address.phone=${customer.default_address?.phone ?? "none"}`,
  );

  try {
    const customerId = await resolveOrCreateCustomerFromShopify({
      shopifyCustomerId: customer.id,
      phoneRaw: customer.phone || customer.default_address?.phone || null,
      firstName: customer.first_name || null,
      lastName: customer.last_name || null,
      email: customer.email || null,
    });

    if (!customerId) {
      console.log(
        `[shopify webhook] customer ${customer.id} has no usable phone — can't create or match a Customer record, skipping.`,
      );
      res.status(200).send("ok");
      return;
    }

    // Keep email fresh on repeat customers/update deliveries even when no
    // create/link branch above ran (e.g. already matched by shopifyCustomerId).
    if (customer.email) {
      await prisma.customer.update({
        where: { id: customerId },
        data: { email: customer.email, updatedAt: new Date() },
      });
    }

    res.status(200).send("ok");
  } catch (err) {
    console.error("handleCustomerUpsert error:", err);
    res.status(500).send("error");
  }
}

module.exports = {
  handleProductUpsert,
  handleProductDelete,
  handleInventoryLevelUpdate,
  handleOrderUpsert,
  handleCustomerUpsert,
  // Exported in addition to the 5 route handlers above purely so the
  // margin-check logic can be unit-tested directly (see
  // scripts/testOrderMarginCheck.js) without needing to fabricate a full
  // HMAC-signed webhook request. routes/shopifyWebhookRoutes.js only
  // destructures the 5 handler names it actually wires up, so this
  // doesn't change anything about how the routes work.
  runOrderMarginCheck,
};
