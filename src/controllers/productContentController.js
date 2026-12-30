// controllers/productContentController.js
//
// Products page — staff edit a product's description and images from the
// product sidebar. Every change is made in Shopify first (Shopify is the
// source of truth), then mirrored onto the local Product row
// (descriptionHtml / imageUrls) so the list and its "no image / no
// description" filters update straight away instead of waiting for the
// products/update webhook (which syncs the same fields anyway).

const axios = require("axios");
const { prisma } = require("../lib/prisma");
const { env } = require("../config/env");
const { getValidAccessToken } = require("../services/shopifyAuth");

const SHOPIFY_API_VERSION = "2024-10";
const MAX_DESCRIPTION_CHARS = 60000;
// The real format, from the file's first bytes (not the browser's label).
function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.slice(0, 4).toString("ascii") === "GIF8") return "gif";
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

async function shopify() {
  return axios.create({
    baseURL: `https://${env.shopify.shopDomain}/admin/api/${SHOPIFY_API_VERSION}`,
    headers: { "X-Shopify-Access-Token": await getValidAccessToken() },
    timeout: 30000,
  });
}

// One Shopify call with a few retries on 429 (the bulk jobs share the limit).
async function call(client, method, url, data) {
  for (let attempt = 1; ; attempt++) {
    try {
      return (await client.request({ method, url, data })).data;
    } catch (err) {
      if (err.response?.status === 429 && attempt < 4) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        continue;
      }
      throw err;
    }
  }
}

function shopifyError(err, fallback) {
  const code = err.response?.status;
  if (code === 404) return { status: 404, error: "Not found in Shopify" };
  const errors = err.response?.data?.errors;
  if (errors) {
    const msg = typeof errors === "string" ? errors : Object.values(errors).flat().join("; ");
    return { status: 400, error: `Shopify: ${msg}`.slice(0, 300) };
  }
  return { status: 500, error: fallback };
}

async function loadProduct(id) {
  return prisma.product.findUnique({ where: { id: String(id) }, select: { id: true, title: true, shopifyProductId: true } });
}

function imagesOut(images) {
  return (images || [])
    .sort((a, b) => a.position - b.position)
    .map((i) => ({ id: String(i.id), src: i.src, alt: i.alt || "", position: i.position, variantIds: (i.variant_ids || []).map(String) }));
}

// Re-read the images from Shopify, mirror them locally, return them.
async function syncImages(client, product) {
  const data = await call(client, "get", `/products/${product.shopifyProductId}/images.json`);
  const images = imagesOut(data.images);
  await prisma.product.update({ where: { id: product.id }, data: { imageUrls: images.map((i) => i.src) } });
  return images;
}

function audit(req, product, action, afterState) {
  return prisma.auditLog.create({
    data: {
      actorType: "STAFF",
      actorId: req.staffUser?.id || null,
      action,
      entityType: "Product",
      entityId: product.id,
      afterState: { ...afterState, title: product.title, by: req.staffUser?.email || null },
      source: "dashboard",
    },
  }).catch((err) => console.error(`${action} audit log failed:`, err.message));
}

// Staff write this HTML in the dashboard editor and it goes to the live
// store — strip anything active (the editor never produces it; this is a
// backstop against pasted content).
function cleanDescription(html) {
  return String(html || "")
    .replace(/<\s*(script|style|iframe|object|embed|form|frame|frameset|meta|link|base)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*\/?\s*(script|style|iframe|object|embed|form|frame|frameset|meta|link|base)\b[^>]*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*("|')\s*(javascript|vbscript|data):[^"']*\2/gi, '$1="#"')
    .trim();
}

// PUT /api/products/:id/description  { descriptionHtml }
async function updateDescription(req, res) {
  const raw = req.body?.descriptionHtml;
  if (typeof raw !== "string") return res.status(400).json({ error: "descriptionHtml is required" });
  const descriptionHtml = cleanDescription(raw);
  if (descriptionHtml.length > MAX_DESCRIPTION_CHARS) {
    return res.status(400).json({ error: `The description is too long (at most ${MAX_DESCRIPTION_CHARS} characters of HTML).` });
  }
  try {
    const product = await loadProduct(req.params.id);
    if (!product) return res.status(404).json({ error: "Product not found" });
    const client = await shopify();
    const data = await call(client, "put", `/products/${product.shopifyProductId}.json`, {
      product: { id: Number(product.shopifyProductId), body_html: descriptionHtml },
    });
    const saved = data.product?.body_html ?? descriptionHtml;
    await prisma.product.update({ where: { id: product.id }, data: { descriptionHtml: saved || null } });
    await audit(req, product, "PRODUCT_DESCRIPTION_UPDATED", { length: saved.length });
    res.json({ data: { descriptionHtml: saved } });
  } catch (err) {
    console.error("updateDescription error:", err.response?.data || err.message);
    const e = shopifyError(err, "Couldn't save the description. Try again.");
    res.status(e.status).json({ error: e.error });
  }
}

// POST /api/products/:id/images  multipart: file, alt?
// Added at the end; staff can then make it the main image.
async function addImage(req, res) {
  const file = req.file;
  if (!file) return res.status(400).json({ error: "Choose an image file" });
  const ext = sniffImageType(file.buffer);
  if (!ext) return res.status(400).json({ error: "Use a JPG, PNG, WebP or GIF image" });
  try {
    const product = await loadProduct(req.params.id);
    if (!product) return res.status(404).json({ error: "Product not found" });
    const client = await shopify();
    const base = (file.originalname || "image").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9-_]+/g, "-").slice(0, 60) || "image";
    const alt = typeof req.body?.alt === "string" && req.body.alt.trim() ? req.body.alt.trim().slice(0, 255) : product.title;
    const data = await call(client, "post", `/products/${product.shopifyProductId}/images.json`, {
      image: { attachment: file.buffer.toString("base64"), filename: `${base}.${ext}`, alt },
    });
    const images = await syncImages(client, product);
    await audit(req, product, "PRODUCT_IMAGE_ADDED", { imageId: String(data.image?.id), src: data.image?.src });
    res.status(201).json({ data: { images, added: String(data.image?.id) } });
  } catch (err) {
    console.error("addImage error:", err.response?.data || err.message);
    const e = shopifyError(err, "Couldn't upload the image. Try again.");
    res.status(e.status).json({ error: e.error });
  }
}

// PUT /api/products/:id/images/:imageId  { position?, alt? }
// position 1 makes it the main image; Shopify shifts the others.
async function updateImage(req, res) {
  const { position, alt } = req.body || {};
  const update = {};
  if (position !== undefined) {
    if (!Number.isInteger(position) || position < 1) return res.status(400).json({ error: "position must be a whole number from 1" });
    update.position = position;
  }
  if (alt !== undefined) {
    if (typeof alt !== "string") return res.status(400).json({ error: "alt must be text" });
    update.alt = alt.trim().slice(0, 255);
  }
  if (!Object.keys(update).length) return res.status(400).json({ error: "Nothing to change" });
  try {
    const product = await loadProduct(req.params.id);
    if (!product) return res.status(404).json({ error: "Product not found" });
    const client = await shopify();
    await call(client, "put", `/products/${product.shopifyProductId}/images/${req.params.imageId}.json`, {
      image: { id: Number(req.params.imageId), ...update },
    });
    const images = await syncImages(client, product);
    await audit(req, product, "PRODUCT_IMAGE_UPDATED", { imageId: String(req.params.imageId), ...update });
    res.json({ data: { images } });
  } catch (err) {
    console.error("updateImage error:", err.response?.data || err.message);
    const e = shopifyError(err, "Couldn't change the image. Try again.");
    res.status(e.status).json({ error: e.error });
  }
}

// DELETE /api/products/:id/images/:imageId
async function deleteImage(req, res) {
  try {
    const product = await loadProduct(req.params.id);
    if (!product) return res.status(404).json({ error: "Product not found" });
    const client = await shopify();
    await call(client, "delete", `/products/${product.shopifyProductId}/images/${req.params.imageId}.json`);
    const images = await syncImages(client, product);
    await audit(req, product, "PRODUCT_IMAGE_DELETED", { imageId: String(req.params.imageId) });
    res.json({ data: { images } });
  } catch (err) {
    console.error("deleteImage error:", err.response?.data || err.message);
    const e = shopifyError(err, "Couldn't delete the image. Try again.");
    res.status(e.status).json({ error: e.error });
  }
}

module.exports = { updateDescription, addImage, updateImage, deleteImage, cleanDescription, sniffImageType };
