// controllers/productStatusRunController.js
//
// Products page — bulk "set as draft" / "set as active" that runs in the
// scheduler. Changing hundreds of products is one Shopify call each and
// takes far longer than a Vercel request may last; it used to be a loop in
// the browser tab that stopped when the tab closed. Now the backend only
// records WHICH products to change (a ProductStatusRun row) and the
// scheduler's jobs/productStatusRunDrain.js works through them, writing
// progress back to the row — so the dashboard shows it after a reload, on
// another device, and to other staff.
//
// Small hand-picked selections (≤25) still use POST /api/products/status
// directly, so they're instant.

const { prisma } = require("../lib/prisma");
const { buildProductWhere } = require("./productController");

const ACTIVE_STATUSES = ["QUEUED", "RUNNING"];
const TARGETS = ["draft", "active"];
const MAX_PRODUCTS_PER_RUN = 20000;
const MAX_SELECTED_IDS = 5000;
// The filters a MATCHING run accepts — the same ones the Products list uses.
const FILTER_KEYS = ["search", "status", "tierLevel", "added", "supplier", "content", "stock"];

function normalizeRun(r) {
  return {
    id: r.id,
    status: r.status,
    targetStatus: r.targetStatus,
    scope: r.scope,
    filters: r.filters,
    requestedBy: r.requestedBy,
    alreadyCount: r.alreadyCount,
    pendingDraftCount: r.pendingDraftCount,
    totalCount: r.totalCount,
    processedCount: r.processedCount,
    changedCount: r.changedCount,
    skippedCount: r.skippedCount,
    failedCount: r.failedCount,
    failures: Array.isArray(r.failures) ? r.failures : [],
    cancelRequested: r.cancelRequested,
    lastError: r.lastError,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    createdAt: r.createdAt,
  };
}

function pickFilters(raw) {
  const out = {};
  for (const k of FILTER_KEYS) {
    if (raw && raw[k] !== undefined && raw[k] !== null && raw[k] !== "") out[k] = String(raw[k]);
  }
  return out;
}

// POST /api/products/status-runs
// body: { targetStatus, scope: "MATCHING", filters: {...} }
//     | { targetStatus, scope: "SELECTED", productIds: [...] }
async function createStatusRun(req, res) {
  try {
    const { targetStatus, scope, filters, productIds } = req.body || {};
    if (!TARGETS.includes(targetStatus)) return res.status(400).json({ error: "targetStatus must be draft or active" });
    if (!["MATCHING", "SELECTED"].includes(scope)) return res.status(400).json({ error: 'scope must be "MATCHING" or "SELECTED"' });
    if (scope === "SELECTED" && (!Array.isArray(productIds) || productIds.length === 0)) {
      return res.status(400).json({ error: "productIds is required for SELECTED" });
    }
    if (scope === "SELECTED" && productIds.length > MAX_SELECTED_IDS) {
      return res.status(400).json({ error: `At most ${MAX_SELECTED_IDS} selected products per run` });
    }

    const active = await prisma.productStatusRun.findFirst({ where: { status: { in: ACTIVE_STATUSES } } });
    if (active) {
      return res.status(409).json({
        error: "A bulk status change is already running. Wait for it to finish or stop it first.",
        data: normalizeRun(active),
      });
    }

    // Snapshot the targets now: "all matching" means the products matching
    // at the moment staff clicked, not ones that start matching later.
    const savedFilters = scope === "MATCHING" ? pickFilters(filters) : null;
    const where = scope === "MATCHING"
      ? buildProductWhere(savedFilters)
      : { id: { in: [...new Set(productIds.map(String))] } };
    const matching = await prisma.product.findMany({
      where,
      select: { id: true, status: true, shopifyProductId: true },
      orderBy: { id: "asc" },
    });
    if (matching.length > MAX_PRODUCTS_PER_RUN) {
      return res.status(400).json({ error: `${matching.length} products match — narrow the filters (at most ${MAX_PRODUCTS_PER_RUN} per run).` });
    }

    const toChange = matching.filter((p) => p.status !== targetStatus);
    const alreadyCount = matching.length - toChange.length;
    // Products still waiting in the import approval queue are never
    // activated here — approving them also links the supplier.
    let pendingDraftCount = 0;
    let ids = toChange.map((p) => p.id);
    if (targetStatus === "active" && toChange.length) {
      const pending = new Set((await prisma.productDraft.findMany({
        where: { approvalStatus: "PENDING", shopifyDraftProductId: { in: toChange.map((p) => p.shopifyProductId) } },
        select: { shopifyDraftProductId: true },
      })).map((d) => d.shopifyDraftProductId));
      ids = toChange.filter((p) => !pending.has(p.shopifyProductId)).map((p) => p.id);
      pendingDraftCount = toChange.length - ids.length;
    }

    if (ids.length === 0) {
      const parts = [];
      if (alreadyCount) parts.push(`${alreadyCount} already ${targetStatus}`);
      if (pendingDraftCount) parts.push(`${pendingDraftCount} waiting in the approval queue`);
      return res.status(400).json({
        error: matching.length === 0 ? "No products match." : `Nothing to change: ${parts.join(", ")}.`,
      });
    }

    const run = await prisma.productStatusRun.create({
      data: {
        targetStatus,
        scope,
        filters: savedFilters,
        requestedBy: req.staffUser.email,
        productIds: ids,
        alreadyCount,
        pendingDraftCount,
        totalCount: ids.length,
      },
    });
    await prisma.auditLog.create({
      data: {
        actorType: "STAFF",
        actorId: req.staffUser?.id || null,
        action: "PRODUCT_STATUS_RUN_STARTED",
        entityType: "ProductStatusRun",
        entityId: run.id,
        afterState: { targetStatus, scope, filters: savedFilters, totalCount: ids.length, alreadyCount, pendingDraftCount, by: req.staffUser.email },
        source: "dashboard",
      },
    }).catch((err) => console.error("status run audit log failed:", err.message));

    res.status(201).json({ data: normalizeRun(run) });
  } catch (err) {
    console.error("createStatusRun error:", err);
    res.status(500).json({ error: "Couldn't start the status change. Try again." });
  }
}

// GET /api/products/status-runs/current
// The run still going, else the latest finished one nobody has closed yet
// (so its summary survives a reload). data: null when there's neither.
async function getCurrentStatusRun(req, res) {
  try {
    const run =
      (await prisma.productStatusRun.findFirst({ where: { status: { in: ACTIVE_STATUSES } }, orderBy: { createdAt: "desc" } })) ||
      (await prisma.productStatusRun.findFirst({ where: { dismissedAt: null }, orderBy: { createdAt: "desc" } }));
    res.json({ data: run ? normalizeRun(run) : null });
  } catch (err) {
    console.error("getCurrentStatusRun error:", err.message);
    res.status(500).json({ error: "Failed to load the status change" });
  }
}

// POST /api/products/status-runs/:id/cancel
// Stops after the product currently being changed; already-changed ones stay.
async function cancelStatusRun(req, res) {
  try {
    const run = await prisma.productStatusRun.findUnique({ where: { id: req.params.id } });
    if (!run) return res.status(404).json({ error: "not_found" });
    if (!ACTIVE_STATUSES.includes(run.status)) return res.status(409).json({ error: "This run has already finished." });
    // A QUEUED run hasn't touched anything yet — cancel it outright.
    const updated = run.status === "QUEUED"
      ? await prisma.productStatusRun.update({
          where: { id: run.id },
          data: { status: "CANCELLED", cancelRequested: true, finishedAt: new Date() },
        })
      : await prisma.productStatusRun.update({ where: { id: run.id }, data: { cancelRequested: true } });
    res.json({ data: normalizeRun(updated) });
  } catch (err) {
    console.error("cancelStatusRun error:", err.message);
    res.status(500).json({ error: "Couldn't stop it. Try again." });
  }
}

// POST /api/products/status-runs/:id/dismiss — hide a finished run's summary
async function dismissStatusRun(req, res) {
  try {
    const run = await prisma.productStatusRun.findUnique({ where: { id: req.params.id } });
    if (!run) return res.status(404).json({ error: "not_found" });
    if (ACTIVE_STATUSES.includes(run.status)) return res.status(409).json({ error: "This run is still going." });
    await prisma.productStatusRun.update({ where: { id: run.id }, data: { dismissedAt: new Date() } });
    res.json({ data: null });
  } catch (err) {
    console.error("dismissStatusRun error:", err.message);
    res.status(500).json({ error: "Couldn't close it. Try again." });
  }
}

module.exports = { createStatusRun, getCurrentStatusRun, cancelStatusRun, dismissStatusRun };
