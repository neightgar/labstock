const { createRouter } = require("../utils/router");
const path = require("path");
const fs = require("fs");

const prisma = require("../utils/prisma");
const svc = require("../services/orderService");
const { removeAttachmentsForOrders, removeAttachment } = require("../services/orderAttachments");
const { exportToXlsx } = require("../services/orderExport");
const { logAudit } = require("../middleware/audit");
const { upload } = require("../utils/upload");
const { assertEditAccess } = require("../utils/workspaceAccess");

const router = createRouter();

// ── Helpers ───────────────────────────────────────────────

function wantsJson(req) {
  return (req.headers.accept || "").includes("application/json");
}

function normalizeIds(raw) {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

/** Where to go back after a form action — keeps the current search/filter. */
function backToOrders(req) {
  const target = req.body?.returnTo;
  if (typeof target === "string" && target.startsWith("/orders")) return target;
  return "/orders";
}

/** Append a feedback param (e.g. received=2) to an /orders URL. */
function addFeedback(url, param) {
  const [base, search] = url.split("?");
  const params = new URLSearchParams(search || "");
  const [key, value] = param.split("=");
  params.set(key, value);
  return `${base}?${params.toString()}`;
}

function isPdf(file) {
  const ext = path.extname(file.originalname || "").toLowerCase();
  return file.mimetype === "application/pdf" || ext === ".pdf";
}

// ── Payload builder ───────────────────────────────────────

function buildPayload(body) {
  const errors = [];
  const data = {};

  const nameRu = body.nameRu?.trim();
  if (!nameRu) errors.push("nameRu required");
  else data.nameRu = nameRu;

  data.nameEn = body.nameEn?.trim() || nameRu || "";

  const rawQty = String(body.quantity ?? "").trim();
  const qty = Number(rawQty);
  if (!/^\d+$/.test(rawQty) || !Number.isInteger(qty) || qty <= 0) {
    errors.push("quantity must be a positive integer");
  } else {
    data.quantity = qty;
  }

  // Optional: for orders created from an inventory item it is auto-filled in orderService.
  data.unit = body.unit?.trim() || "";

  data.manufacturer          = body.manufacturer?.trim()          || null;
  data.catalogNumber         = body.catalogNumber?.trim()         || null;
  data.supplier              = body.supplier?.trim()              || null;
  data.supplierCatalogNumber = body.supplierCatalogNumber?.trim() || null;
  data.invoiceNumber         = body.invoiceNumber?.trim()         || null;
  data.comment               = String(body.comment || "").trim().slice(0, 2000) || null;
  data.deliveryDate          = body.deliveryDate ? new Date(body.deliveryDate) : null;
  data.notifyOnOverdue       = body.notifyOnOverdue === "on" || body.notifyOnOverdue === true;
  data.entityType            = body.entityType?.trim()            || "manual";
  data.entityId              = body.entityId ? parseInt(body.entityId) : null;

  if (errors.length) return { error: errors.join("; ") };
  return { data };
}

// ── GET /orders ───────────────────────────────────────────
// Status filter: ACTIVE by default, "all" shows everything.
// Any other value falls back to the default so a stale link cannot hide data.

router.get("/", async (req, res) => {
  const page   = Math.max(1, parseInt(req.query.page) || 1);
  const search = (req.query.search || "").trim();
  const sort   = (req.query.sort || "").toString();
  const dir    = (req.query.dir || "").toString();

  const rawStatus = (req.query.status || "").toString().toUpperCase();
  const status = rawStatus === "ALL"
    ? ""
    : svc.STATUSES.includes(rawStatus) ? rawStatus : "ACTIVE";

  const { items, total, pages } = await svc.findAll({ page, search, status, sort, dir }, req.user);
  const attachmentsByOrder = await svc.getAttachmentsMap(items.map((i) => i.id));

  res.render("orders/index", {
    items,
    total,
    page,
    pages,
    status,
    query: req.query,
    attachmentsByOrder,
  });
});

// ── POST /orders  (from the order card) ───────────────────

router.post("/", async (req, res) => {
  const { error, data } = buildPayload(req.body);
  if (error) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, error });
    return res.redirect("/orders?error=" + encodeURIComponent(error));
  }

  const item = await svc.create(data, req.session.userId, req.user);
  await logAudit(req.session.userId, "order_item", item.id, "CREATE", data);

  if (wantsJson(req)) return res.json({ ok: true, item });
  res.redirect("/orders?added=1");
});

// ── POST /orders/manual  (manual add form) ────────────────

router.post("/manual", async (req, res) => {
  const { error, data } = buildPayload(req.body);
  if (error) return res.redirect("/orders?error=" + encodeURIComponent(error));

  const item = await svc.create(data, req.session.userId, req.user);
  await logAudit(req.session.userId, "order_item", item.id, "CREATE", data);
  res.redirect("/orders?added=1");
});

// ── POST /orders/received  (status → RECEIVED, record kept) ─

router.post("/received", async (req, res) => {
  const ids = normalizeIds(req.body.ids);
  if (ids.length === 0) return res.redirect(backToOrders(req));

  const result = await svc.markReceived(ids, req.user);
  await logAudit(req.session.userId, "order_item", 0, "RECEIVE_MANY", { ids, count: result.count });

  res.redirect(addFeedback(backToOrders(req), `received=${result.count}`));
});

// ── POST /orders/export ───────────────────────────────────

router.post("/export", async (req, res) => {
  const ids = normalizeIds(req.body.ids);
  if (ids.length === 0) return res.redirect("/orders");

  const items = await svc.findByIds(ids);
  const buf = await exportToXlsx(items);

  const date = new Date().toISOString().slice(0, 10);
  res
    .setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    .setHeader(
      "Content-Disposition",
      `attachment; filename="order_${date}.xlsx"`
    )
    .send(buf);
});

// ── POST /orders/delete  (permanent delete from the database) ─

router.post("/delete", async (req, res) => {
  const ids = normalizeIds(req.body.ids);
  if (ids.length === 0) return res.redirect(backToOrders(req));

  // Accessible items only — a regular user cannot delete another workspace
  const accessible = await svc.findAccessible(ids, req.user);
  const accessibleIds = accessible.map((i) => i.id);

  await removeAttachmentsForOrders(accessibleIds);
  const result = await svc.deleteMany(accessibleIds, req.user);
  await logAudit(req.session.userId, "order_item", 0, "DELETE_MANY", { ids: accessibleIds });

  res.redirect(addFeedback(backToOrders(req), `deleted=${result.count}`));
});

// ── GET /orders/:id  (JSON — order card data) ─────────────

router.get("/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id) return res.status(404).json({ ok: false, error: "Not found" });

  let item;
  try {
    item = await svc.findById(id, req.user);
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
  if (!item) return res.status(404).json({ ok: false, error: "Not found" });

  const attachments = await svc.getAttachments(id);
  res.json({ ok: true, item: { ...item, attachments } });
});

// ── PUT /orders/:id  (edit, or re-order a received item) ──

router.put("/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: "Invalid id" });

  let existing;
  try {
    existing = await svc.findById(id, req.user);
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
  if (!existing) return res.status(404).json({ ok: false, error: "Not found" });

  try {
    assertEditAccess(existing, req.user);
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }

  const { error, data } = buildPayload(req.body);
  if (error) return res.status(400).json({ ok: false, error });

  // A received order is a history record: "Заказать" creates a new active one
  if (existing.status === "RECEIVED") {
    const item = await svc.create(data, req.session.userId, req.user);
    await logAudit(req.session.userId, "order_item", item.id, "REORDER", { fromOrderId: id });
    return res.json({ ok: true, created: true, item });
  }

  const item = await svc.update(id, data, req.user);
  await logAudit(req.session.userId, "order_item", id, "UPDATE", data);

  return res.json({ ok: true, item });
});

// ── POST /orders/:id/attachments  (invoice PDF) ───────────

router.post("/:id/attachments", upload.single("file"), async (req, res) => {
  const id = parseInt(req.params.id);
  const back = backToOrders(req);

  let item;
  try {
    item = await svc.findById(id, req.user);
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
  if (!item) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(404).json({ ok: false, error: "Not found" });
  }
  try {
    assertEditAccess(item, req.user);
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
  if (!req.file) {
    return res.status(400).json({ ok: false, error: res.locals.t("orders.error.noFile") });
  }
  if (!isPdf(req.file)) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ ok: false, error: res.locals.t("orders.error.notPdf") });
  }

  // One invoice PDF may belong to several orders — store the file once and link it
  const existing = await svc.findAttachmentByFilename(req.file.originalname);
  let filepath = req.file.filename;
  let mimeType = req.file.mimetype;

  if (existing) {
    filepath = existing.filepath;
    mimeType = existing.mimeType;
    fs.unlink(req.file.path, () => {}); // duplicate upload — keep the stored copy
  }

  const attachment = await prisma.attachment.create({
    data: {
      filename:   req.file.originalname,
      filepath,
      mimeType,
      entityType: "order_item",
      entityId:   id,
      uploadedBy: req.user.id,
    },
  });
  await logAudit(req.user.id, "order_item", id, "ATTACH", { filename: attachment.filename });

  if (wantsJson(req)) return res.json({ ok: true, attachment });
  res.redirect(back);
});

// ── POST /orders/:id/attachments/:attId/delete ────────────

router.post("/:id/attachments/:attId/delete", async (req, res) => {
  const id    = parseInt(req.params.id);
  const attId = parseInt(req.params.attId);
  const back  = backToOrders(req);

  let item;
  try {
    item = await svc.findById(id, req.user);
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
  if (!item) return res.status(404).json({ ok: false, error: "Not found" });
  try {
    assertEditAccess(item, req.user);
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }

  const attachment = await prisma.attachment.findFirst({
    where: { id: attId, entityType: "order_item", entityId: id },
  });

  if (attachment) {
    await removeAttachment(attachment);
    await logAudit(req.user.id, "order_item", id, "DETACH", { filename: attachment.filename });
  }

  if (wantsJson(req)) return res.json({ ok: true });
  res.redirect(back);
});

module.exports = router;
