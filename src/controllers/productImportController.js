// controllers/productImportController.js
//
// Staff dashboard endpoints for product onboarding: the pending
// ProductDraft approval queue (both the one-by-one create_product_draft
// flow and bulk catalog imports land in the same table) and the
// bulk-import batch progress/cost/timing view (ProductImportBatch/Item).
//
// Approve/reject go through the SAME services/productDraftService.js the
// emailed-link flow (controllers/productDraftController.js) uses, so the
// two paths can't drift apart — same split as Module 6's campaign
// approval (campaignController.js / campaignTemplateService.js /
// dynamicTemplateController.js).
//
// Deliberately a separate route mount (/api/product-imports) from the
// public token flow (/api/product-drafts/:token) rather than sharing a
// router — avoids any path-collision risk between a real approval token
// and a literal staff-route segment, and matches the same
// public-vs-dashboard route split Module 6 already established.

const { prisma } = require("../lib/prisma");
const { approveAndPublish, reject } = require("../services/productDraftService");
const { extractTextFromDocument } = require("../services/documentExtractor");
const { uploadImportDocument } = require("../services/supabaseStorageService");

const BULK_AGENT_NAME = "SUPPLIER_BULK_IMPORT";

function parsePaging(query) {
  const page = Math.max(parseInt(query.page) || 1, 1);
  const limit = Math.min(Math.max(parseInt(query.limit) || 25, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
}

function normalizeDraft(d) {
  const p = d.rawPayload || {};
  return {
    id: d.id,
    title: p.title || null,
    price: p.price ?? null,
    brand: p.brand || null,
    sku: p.sku || null,
    category: p.category || null,
    specs: p.specs || null,
    imageUrl: p.imageUrl || null,
    variantOptionName: p.variantOptionName || null,
    variants: Array.isArray(p.variants) ? p.variants : null,
    sourceType: d.sourceType,
    sourceNotes: p.sourceNotes || null,
    marginPercent: p.marginPercent ?? null,
    gstPercent: p.gstPercent ?? null,
    costPrice: p.costPrice ?? null,
    approvalStatus: d.approvalStatus,
    approvedVia: d.approvedVia,
    decidedBy: d.decidedBy,
    decidedAt: d.decidedAt,
    shopifyDraftProductId: d.shopifyDraftProductId,
    createdAt: d.createdAt,
    supplier: d.Supplier ? { id: d.Supplier.id, name: d.Supplier.name } : null,
  };
}

const DRAFT_INCLUDE = { Supplier: { select: { id: true, name: true } } };

// imageUrl/specs live inside rawPayload (a JSON blob), not real columns, so
// they can't be pushed into a Prisma `where` the way approvalStatus/
// supplierId can — see the imageFilter branch below.
function hasImage(payload) {
  return Boolean(payload?.imageUrl);
}
function hasDescription(payload) {
  return Boolean(payload?.specs && String(payload.specs).trim());
}
const IMAGE_FILTERS = {
  both: (p) => hasImage(p) && hasDescription(p),
  image_only: (p) => hasImage(p) && !hasDescription(p),
  description_only: (p) => !hasImage(p) && hasDescription(p),
  none: (p) => !hasImage(p) && !hasDescription(p),
};

// GET /api/product-imports/drafts?status=&supplierId=&page=&limit=&imageFilter=
async function listDrafts(req, res) {
  try {
    const { page, limit, skip } = parsePaging(req.query);
    const where = {};
    if (req.query.status) where.approvalStatus = req.query.status;
    if (req.query.supplierId) where.supplierId = req.query.supplierId;

    const filterFn = IMAGE_FILTERS[req.query.imageFilter];
    if (filterFn) {
      // Can't skip/take at the DB level when the filter lives in JSON —
      // fetch every row matching the real-column filters, filter in JS,
      // then paginate the filtered set. Fine at pending-queue scale; this
      // path is only hit when imageFilter is actually passed (the "All
      // drafts" tab's plain status filter still goes through the fast
      // DB-paginated branch below, unchanged).
      const allRows = await prisma.productDraft.findMany({
        where,
        orderBy: { createdAt: "desc" },
        include: DRAFT_INCLUDE,
      });
      const filtered = allRows.filter((d) => filterFn(d.rawPayload || {}));
      const total = filtered.length;
      return res.json({
        data: filtered.slice(skip, skip + limit).map(normalizeDraft),
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    }

    const [rows, total] = await Promise.all([
      prisma.productDraft.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        include: DRAFT_INCLUDE,
      }),
      prisma.productDraft.count({ where }),
    ]);

    res.json({
      data: rows.map(normalizeDraft),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    console.error("listDrafts error:", err.message);
    res.status(500).json({ error: "Failed to load product drafts" });
  }
}

// GET /api/product-imports/drafts/:id
async function getDraft(req, res) {
  try {
    const d = await prisma.productDraft.findUnique({ where: { id: req.params.id }, include: DRAFT_INCLUDE });
    if (!d) return res.status(404).json({ error: "Draft not found" });
    res.json({ data: normalizeDraft(d) });
  } catch (err) {
    console.error("getDraft error:", err.message);
    res.status(500).json({ error: "Failed to load draft" });
  }
}

function sendServiceError(res, err, fallbackMessage) {
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(fallbackMessage, err.message);
  return res.status(500).json({ error: fallbackMessage });
}

// POST /api/product-imports/drafts/:id/approve
async function approveDraftById(req, res) {
  try {
    await approveAndPublish(req.params.id, { approvedVia: "DASHBOARD", decidedBy: req.staffUser.email });
    const d = await prisma.productDraft.findUnique({ where: { id: req.params.id }, include: DRAFT_INCLUDE });
    res.json({ data: normalizeDraft(d) });
  } catch (err) {
    sendServiceError(res, err, "Failed to approve draft");
  }
}

// POST /api/product-imports/drafts/:id/reject
async function rejectDraftById(req, res) {
  try {
    await reject(req.params.id, { approvedVia: "DASHBOARD", decidedBy: req.staffUser.email });
    const d = await prisma.productDraft.findUnique({ where: { id: req.params.id }, include: DRAFT_INCLUDE });
    res.json({ data: normalizeDraft(d) });
  } catch (err) {
    sendServiceError(res, err, "Failed to reject draft");
  }
}

function normalizeBatch(b) {
  return {
    id: b.id,
    status: b.status,
    totalItems: b.totalItems,
    processedItems: b.processedItems,
    draftedCount: b.draftedCount,
    linkedCount: b.linkedCount,
    failedCount: b.failedCount,
    needsRateCount: b.needsRateCount,
    rateRules: b.rateRules,
    defaultBrand: b.defaultBrand || null,
    // A WhatsApp-started batch always has its conversation; a dashboard
    // upload (createBatchFromUpload) never does.
    source: b.conversationId ? "WHATSAPP" : "DASHBOARD",
    extractionError: b.extractionError,
    createdAt: b.createdAt,
    completedAt: b.completedAt,
    durationMs: b.completedAt ? new Date(b.completedAt) - new Date(b.createdAt) : null,
    supplier: b.Supplier ? { id: b.Supplier.id, name: b.Supplier.name } : null,
  };
}

// Real AI cost for a set of batches — AgentUsage rows tied to each
// batch's own id, agentName SUPPLIER_BULK_IMPORT (both the one-shot
// document-parsing call and the per-item research calls land there —
// see productImportDrain.js, scheduler repo). Keyed by productImportBatchId,
// NOT conversationId — conversationId is the supplier's one ongoing
// WhatsApp thread, shared across every batch they ever send, so grouping
// by it would sum ALL of a supplier's batches onto each one of their rows.
async function costByBatchIds(batchIds) {
  if (batchIds.length === 0) return {};
  const usage = await prisma.agentUsage.groupBy({
    by: ["productImportBatchId"],
    where: { productImportBatchId: { in: batchIds }, agentName: BULK_AGENT_NAME },
    _sum: { costUsd: true, costInr: true },
  });
  return Object.fromEntries(
    usage.map((u) => [
      u.productImportBatchId,
      { costUsd: Number(u._sum.costUsd || 0), costInr: Number(u._sum.costInr || 0) },
    ]),
  );
}

// GET /api/product-imports/batches?status=&supplierId=&page=&limit=
async function listBatches(req, res) {
  try {
    const { page, limit, skip } = parsePaging(req.query);
    const where = {};
    if (req.query.status) where.status = req.query.status;
    if (req.query.supplierId) where.supplierId = req.query.supplierId;

    const [rows, total] = await Promise.all([
      prisma.productImportBatch.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        include: { Supplier: { select: { id: true, name: true } } },
      }),
      prisma.productImportBatch.count({ where }),
    ]);

    const costByBatch = await costByBatchIds(rows.map((b) => b.id));
    const data = rows.map((b) => ({
      ...normalizeBatch(b),
      cost: costByBatch[b.id] || { costUsd: 0, costInr: 0 },
    }));

    res.json({ data, page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) {
    console.error("listBatches error:", err.message);
    res.status(500).json({ error: "Failed to load import batches" });
  }
}

// GET /api/product-imports/batches/:id
async function getBatch(req, res) {
  try {
    const b = await prisma.productImportBatch.findUnique({
      where: { id: req.params.id },
      include: { Supplier: { select: { id: true, name: true } } },
    });
    if (!b) return res.status(404).json({ error: "Batch not found" });

    const items = await prisma.productImportItem.findMany({
      where: { batchId: b.id },
      orderBy: { createdAt: "asc" },
    });

    const usage = await prisma.agentUsage.aggregate({
      where: { productImportBatchId: b.id, agentName: BULK_AGENT_NAME },
      _sum: { costUsd: true, costInr: true, inputTokens: true, outputTokens: true },
      _count: { _all: true },
    });

    res.json({
      data: {
        ...normalizeBatch(b),
        cost: usage
          ? {
              costUsd: Number(usage._sum.costUsd || 0),
              costInr: Number(usage._sum.costInr || 0),
              inputTokens: usage._sum.inputTokens || 0,
              outputTokens: usage._sum.outputTokens || 0,
              calls: usage._count._all,
            }
          : { costUsd: 0, costInr: 0, inputTokens: 0, outputTokens: 0, calls: 0 },
        items: items.map((i) => ({
          id: i.id,
          title: i.title,
          sku: i.sku,
          brand: i.brand,
          category: i.category,
          mrp: i.mrp === null ? null : Number(i.mrp),
          marginPercent: i.marginPercent === null ? null : Number(i.marginPercent),
          gstPercent: i.gstPercent === null ? null : Number(i.gstPercent),
          variantOptionName: i.variantOptionName,
          variantCount: Array.isArray(i.variantOptions) ? i.variantOptions.length : 1,
          status: i.status,
          resultProductDraftId: i.resultProductDraftId,
          resultMatchedProductId: i.resultMatchedProductId,
          errorMessage: i.errorMessage,
          createdAt: i.createdAt,
          processedAt: i.processedAt,
        })),
      },
    });
  } catch (err) {
    console.error("getBatch error:", err.message);
    res.status(500).json({ error: "Failed to load batch" });
  }
}

// POST /api/product-imports/batches/:id/retry-failed
// Puts a batch's FAILED items back in the queue (e.g. after the Anthropic
// credit ran out mid-import). The scheduler's drain loop only picks up
// PENDING items of PROCESSING batches, so the batch goes back to
// PROCESSING and its processed/failed counters drop by the number
// requeued — when those items finish, the normal completion path marks it
// DONE again (and sends the digest email again).
// Safe to repeat: a failed item never got a draft (the item is only
// marked DRAFTED after its Shopify draft is saved), and items that failed
// AFTER creating a Shopify product are still caught by the drain's
// pending-draft / catalog match before anything new is created.
async function retryFailedItems(req, res) {
  try {
    const batch = await prisma.productImportBatch.findUnique({ where: { id: req.params.id } });
    if (!batch) return res.status(404).json({ error: "Batch not found" });
    if (batch.status === "PENDING_EXTRACTION") {
      return res.status(409).json({ error: "This batch hasn't been read yet, nothing to retry." });
    }

    const requeued = await prisma.$transaction(async (tx) => {
      const { count } = await tx.productImportItem.updateMany({
        where: { batchId: batch.id, status: "FAILED" },
        data: { status: "PENDING", errorMessage: null, processedAt: null },
      });
      if (count === 0) return 0;
      const fresh = await tx.productImportBatch.findUnique({ where: { id: batch.id } });
      await tx.productImportBatch.update({
        where: { id: batch.id },
        data: {
          status: "PROCESSING",
          completedAt: null,
          processedItems: Math.max(0, fresh.processedItems - count),
          failedCount: Math.max(0, fresh.failedCount - count),
        },
      });
      return count;
    });

    if (requeued === 0) return res.status(409).json({ error: "No failed items to retry." });

    await prisma.auditLog.create({
      data: {
        actorType: "STAFF",
        actorId: req.staffUser?.id || null,
        action: "PRODUCT_IMPORT_FAILED_RETRIED",
        entityType: "ProductImportBatch",
        entityId: batch.id,
        afterState: { requeued, by: req.staffUser?.email || null },
        source: "dashboard",
      },
    }).catch((err) => console.error("retry failed audit log failed:", err.message));

    res.json({ data: { requeued } });
  } catch (err) {
    console.error("retryFailedItems error:", err);
    res.status(500).json({ error: "Couldn't retry the failed items. Try again." });
  }
}

// GET /api/product-imports/summary — overview stat cards.
async function getSummary(req, res) {
  try {
    const [pendingDrafts, batchesInProgress, batchTotals, usage] = await Promise.all([
      prisma.productDraft.count({ where: { approvalStatus: "PENDING" } }),
      prisma.productImportBatch.count({ where: { status: { in: ["PENDING_EXTRACTION", "PROCESSING"] } } }),
      prisma.productImportBatch.aggregate({
        _sum: { draftedCount: true, linkedCount: true, needsRateCount: true, needsBrandReviewCount: true, failedCount: true },
      }),
      prisma.agentUsage.aggregate({
        where: { agentName: BULK_AGENT_NAME },
        _sum: { costUsd: true, costInr: true },
      }),
    ]);

    res.json({
      pendingDrafts,
      batchesInProgress,
      totalDrafted: batchTotals._sum.draftedCount || 0,
      totalLinked: batchTotals._sum.linkedCount || 0,
      totalNeedsRate: batchTotals._sum.needsRateCount || 0,
      totalNeedsBrandReview: batchTotals._sum.needsBrandReviewCount || 0,
      totalFailed: batchTotals._sum.failedCount || 0,
      totalCostUsd: Number(usage._sum.costUsd || 0),
      totalCostInr: Number(usage._sum.costInr || 0),
    });
  } catch (err) {
    console.error("getSummary error:", err.message);
    res.status(500).json({ error: "Failed to load summary" });
  }
}

// --- Staff-started bulk import (dashboard upload) ---
//
// Same pipeline as the WhatsApp agent's start_bulk_product_import
// (supplierAgentTools.js): this only creates the ProductImportBatch; the
// scheduler's productImportDrain.js does extraction, catalog matching,
// research and drafting exactly as for a WhatsApp batch. Differences:
// staff set the margin/GST rules here (they're Golf Care's decision, not
// the supplier's), conversationId stays null (no chat — the scheduler
// skips the supplier's WhatsApp completion message for these), and the
// file is stored in Supabase so the scheduler can re-read it in full.

const IMPORTABLE_FORMATS = new Set(["pdf", "xlsx", "docx"]);
const EXTRACT_FAIL_MESSAGES = {
  pdf_has_no_extractable_text: "This PDF has no readable text (it looks like a scan or photos). Ask the supplier for the Excel or a text PDF.",
  spreadsheet_appears_empty: "The spreadsheet's first sheet is empty.",
  docx_appears_empty: "The Word document is empty.",
};

function parseJsonField(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function cleanPercent(v, max) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
}

// Returns { rules } or { error }. Rules use the exact shape the scheduler's
// resolveRate() reads: [{brand, category, marginPercent, gstPercent}].
function validateRateRules(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: "Add at least one margin/GST rate." };
  }
  const rules = [];
  const seen = new Set();
  for (const r of raw) {
    const brand = typeof r?.brand === "string" && r.brand.trim() ? r.brand.trim() : null;
    const category = typeof r?.category === "string" && r.category.trim() ? r.category.trim() : null;
    const marginPercent = cleanPercent(r?.marginPercent, 95);
    const gstPercent = cleanPercent(r?.gstPercent, 28);
    const label = [brand, category].filter(Boolean).join(" / ") || "the default rate";
    if (marginPercent === null) return { error: `Margin for ${label} must be a number from 0 to 95.` };
    if (gstPercent === null) return { error: `GST for ${label} must be a number from 0 to 28.` };
    const key = `${(brand || "").toLowerCase()}|${(category || "").toLowerCase()}`;
    if (seen.has(key)) return { error: `There are two rates for ${label}. Keep one.` };
    seen.add(key);
    rules.push({ brand, category, marginPercent, gstPercent });
  }
  return { rules };
}

// POST /api/product-imports/batches — multipart: file, supplierId,
// rates (JSON array), defaultBrand (optional).
async function createBatchFromUpload(req, res) {
  try {
    const { supplierId } = req.body;
    if (!req.file) return res.status(400).json({ error: "Attach the supplier's catalog or price list." });
    if (!supplierId) return res.status(400).json({ error: "Choose a supplier." });

    const supplier = await prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier || !supplier.isActive) return res.status(404).json({ error: "Supplier not found or inactive." });
    if (!supplier.brands || supplier.brands.length === 0) {
      return res.status(400).json({
        error: `${supplier.name} has no brands assigned yet. Every imported product is checked against the supplier's brands, so assign them on the Suppliers page first.`,
      });
    }

    const rates = parseJsonField(req.body.rates, null);
    if (rates === undefined) return res.status(400).json({ error: "Rates couldn't be read." });
    const { rules, error: rateError } = validateRateRules(rates);
    if (rateError) return res.status(400).json({ error: rateError });

    const defaultBrand = typeof req.body.defaultBrand === "string" && req.body.defaultBrand.trim()
      ? req.body.defaultBrand.trim()
      : null;
    if (defaultBrand && !supplier.brands.includes(defaultBrand)) {
      return res.status(400).json({ error: `${defaultBrand} isn't one of ${supplier.name}'s brands.` });
    }

    const extracted = await extractTextFromDocument(req.file.buffer);
    if (!extracted.ok) {
      return res.status(400).json({
        error: EXTRACT_FAIL_MESSAGES[extracted.reason] || "This file couldn't be read. Upload a PDF, Excel (.xlsx) or Word (.docx) file.",
      });
    }
    if (!IMPORTABLE_FORMATS.has(extracted.format)) {
      return res.status(400).json({
        error: extracted.format === "pptx"
          ? "PowerPoint files can't be bulk-imported yet. Save it as a PDF and upload that."
          : "Upload a PDF, Excel (.xlsx) or Word (.docx) file. For a CSV, open it in Excel and save as .xlsx.",
      });
    }

    // Same in-flight guard as the WhatsApp path: the same document for the
    // same supplier while its earlier batch is still running would just
    // double the work and cost. A finished batch never blocks — re-imports
    // only add what's missing (the drain skips live and pending products).
    const inFlight = await prisma.productImportBatch.findFirst({
      where: { supplierId, rawDocumentText: extracted.text, status: { not: "DONE" } },
      orderBy: { createdAt: "desc" },
    });
    if (inFlight) {
      return res.status(409).json({
        error: "This same file is already being imported for this supplier. Wait for that import to finish.",
        batchId: inFlight.id,
      });
    }

    const sourceMediaUrl = await uploadImportDocument(req.file.buffer, supplierId, extracted.format);
    const batch = await prisma.productImportBatch.create({
      data: {
        supplierId,
        conversationId: null,
        rateRules: rules,
        defaultBrand,
        rawDocumentText: extracted.text,
        sourceMediaUrl,
        status: "PENDING_EXTRACTION",
      },
      include: { Supplier: { select: { id: true, name: true } } },
    });

    await prisma.auditLog.create({
      data: {
        actorType: "STAFF",
        actorId: req.staffUser?.id || null,
        action: "BULK_IMPORT_STARTED",
        entityType: "ProductImportBatch",
        entityId: batch.id,
        afterState: {
          supplierId,
          supplierName: supplier.name,
          fileName: req.file.originalname,
          format: extracted.format,
          rateRules: rules,
          defaultBrand,
        },
        source: "product_imports_dashboard",
      },
    });

    res.status(201).json({ data: { ...normalizeBatch(batch), cost: { costUsd: 0, costInr: 0 } } });
  } catch (err) {
    console.error("createBatchFromUpload error:", err);
    res.status(500).json({ error: "Couldn't start the import. Try again." });
  }
}

/* ─── Bulk approval (runs in the scheduler) ─────────────────────────────── */
//
// Approving hundreds of drafts takes far longer than a Vercel request is
// allowed to run, and used to be a loop in the browser tab that stopped
// the moment the tab closed. Now the backend only records WHICH drafts to
// approve (a ProductBulkApproval row) and the scheduler's
// jobs/productBulkApprovalDrain.js works through them, writing progress
// back to that row — so the dashboard can show it after a reload, or on
// another device.

const ACTIVE_BULK_STATUSES = ["QUEUED", "RUNNING"];
const MAX_SELECTED_IDS = 5000;

function normalizeBulkApproval(j) {
  return {
    id: j.id,
    status: j.status,
    scope: j.scope,
    imageFilter: j.imageFilter,
    requestedBy: j.requestedBy,
    totalCount: j.totalCount,
    processedCount: j.processedCount,
    approvedCount: j.approvedCount,
    skippedCount: j.skippedCount,
    failedCount: j.failedCount,
    failures: Array.isArray(j.failures) ? j.failures : [],
    cancelRequested: j.cancelRequested,
    lastError: j.lastError,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    createdAt: j.createdAt,
  };
}

// POST /api/product-imports/bulk-approvals
// body: { scope: "ALL", imageFilter? } | { scope: "SELECTED", draftIds: [...] }
async function createBulkApproval(req, res) {
  try {
    const { scope, imageFilter, draftIds } = req.body || {};
    if (!["ALL", "SELECTED"].includes(scope)) {
      return res.status(400).json({ error: 'scope must be "ALL" or "SELECTED"' });
    }
    if (imageFilter && !IMAGE_FILTERS[imageFilter]) {
      return res.status(400).json({ error: "Unknown imageFilter" });
    }
    if (scope === "SELECTED" && (!Array.isArray(draftIds) || draftIds.length === 0)) {
      return res.status(400).json({ error: "draftIds is required for SELECTED" });
    }
    if (scope === "SELECTED" && draftIds.length > MAX_SELECTED_IDS) {
      return res.status(400).json({ error: `At most ${MAX_SELECTED_IDS} drafts per run` });
    }

    const active = await prisma.productBulkApproval.findFirst({
      where: { status: { in: ACTIVE_BULK_STATUSES } },
    });
    if (active) {
      return res.status(409).json({
        error: "A bulk approval is already running. Wait for it to finish or cancel it first.",
        data: normalizeBulkApproval(active),
      });
    }

    // Snapshot the targets now, oldest first: "approve all" means the
    // drafts pending at the moment staff clicked, not ones that arrive later.
    const where = { approvalStatus: "PENDING" };
    if (scope === "SELECTED") where.id = { in: [...new Set(draftIds.map(String))] };
    const rows = await prisma.productDraft.findMany({
      where,
      orderBy: { createdAt: "asc" },
      select: { id: true, rawPayload: true },
    });
    const filterFn = scope === "ALL" ? IMAGE_FILTERS[imageFilter] : null;
    const ids = rows.filter((d) => !filterFn || filterFn(d.rawPayload || {})).map((d) => d.id);
    if (ids.length === 0) {
      return res.status(400).json({ error: "No pending drafts to approve." });
    }

    const job = await prisma.productBulkApproval.create({
      data: {
        scope,
        imageFilter: scope === "ALL" ? imageFilter || null : null,
        requestedBy: req.staffUser.email,
        draftIds: ids,
        totalCount: ids.length,
      },
    });
    await prisma.auditLog.create({
      data: {
        actorType: "STAFF",
        action: "PRODUCT_BULK_APPROVAL_STARTED",
        entityType: "ProductBulkApproval",
        entityId: job.id,
        afterState: { scope, imageFilter: job.imageFilter, totalCount: ids.length },
        source: "dashboard",
      },
    }).catch((err) => console.error("bulk approval audit log failed:", err.message));

    res.status(201).json({ data: normalizeBulkApproval(job) });
  } catch (err) {
    console.error("createBulkApproval error:", err);
    res.status(500).json({ error: "Couldn't start the bulk approval. Try again." });
  }
}

// GET /api/product-imports/bulk-approvals/current
// The run still going, else the latest finished one nobody has dismissed
// yet (so its summary survives a reload). data: null when there's neither.
async function getCurrentBulkApproval(req, res) {
  try {
    const job =
      (await prisma.productBulkApproval.findFirst({
        where: { status: { in: ACTIVE_BULK_STATUSES } },
        orderBy: { createdAt: "desc" },
      })) ||
      (await prisma.productBulkApproval.findFirst({
        where: { dismissedAt: null },
        orderBy: { createdAt: "desc" },
      }));
    res.json({ data: job ? normalizeBulkApproval(job) : null });
  } catch (err) {
    console.error("getCurrentBulkApproval error:", err.message);
    res.status(500).json({ error: "Failed to load bulk approval" });
  }
}

// POST /api/product-imports/bulk-approvals/:id/cancel
// Stops after the draft currently being published; already-approved ones stay live.
async function cancelBulkApproval(req, res) {
  try {
    const job = await prisma.productBulkApproval.findUnique({ where: { id: req.params.id } });
    if (!job) return res.status(404).json({ error: "not_found" });
    if (!ACTIVE_BULK_STATUSES.includes(job.status)) {
      return res.status(409).json({ error: "This run has already finished." });
    }
    // A QUEUED run hasn't touched anything yet — cancel it outright.
    const updated =
      job.status === "QUEUED"
        ? await prisma.productBulkApproval.update({
            where: { id: job.id },
            data: { status: "CANCELLED", cancelRequested: true, finishedAt: new Date() },
          })
        : await prisma.productBulkApproval.update({ where: { id: job.id }, data: { cancelRequested: true } });
    res.json({ data: normalizeBulkApproval(updated) });
  } catch (err) {
    console.error("cancelBulkApproval error:", err.message);
    res.status(500).json({ error: "Couldn't cancel. Try again." });
  }
}

// POST /api/product-imports/bulk-approvals/:id/dismiss — hide a finished run's summary
async function dismissBulkApproval(req, res) {
  try {
    const job = await prisma.productBulkApproval.findUnique({ where: { id: req.params.id } });
    if (!job) return res.status(404).json({ error: "not_found" });
    if (ACTIVE_BULK_STATUSES.includes(job.status)) {
      return res.status(409).json({ error: "This run is still going." });
    }
    await prisma.productBulkApproval.update({ where: { id: job.id }, data: { dismissedAt: new Date() } });
    res.json({ data: null });
  } catch (err) {
    console.error("dismissBulkApproval error:", err.message);
    res.status(500).json({ error: "Couldn't dismiss. Try again." });
  }
}

module.exports = {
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
};
