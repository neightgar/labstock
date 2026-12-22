const prisma = require("../utils/prisma");
const { normalizeFilename } = require("../utils/upload");
const {
  readWorkspaceWhere,
  editWorkspaceWhere,
  resolveCreateWorkspaceId,
  assertEditAccess,
} = require("../utils/workspaceAccess");
const { buildOrderBy } = require("../utils/listSort");

const INCLUDE = {
  creator: { select: { displayName: true } },
  workspace: { select: { id: true, nameRu: true, nameEn: true } },
};

const STATUSES = ["ACTIVE", "RECEIVED"];

// ── Workspace helpers ─────────────────────────────────────

const SORT_FIELDS = {
  nameRu: "nameRu",
  nameEn: "nameEn",
  status: "status",
  quantity: "quantity",
  unit: "unit",
  manufacturer: "manufacturer",
  supplier: "supplier",
  catalogNumber: "catalogNumber",
  supplierCatalogNumber: "supplierCatalogNumber",
  invoiceNumber: "invoiceNumber",
  deliveryDate: "deliveryDate",
  notifyOnOverdue: "notifyOnOverdue",
  createdAt: "createdAt",
  creator: (dir) => ({ creator: { displayName: dir } }),
  workspace: (dir) => ({ workspace: { nameRu: dir } }),
};

function wsWhere(user) {
  return readWorkspaceWhere(user);
}

function resolveWorkspaceId(data, user) {
  return resolveCreateWorkspaceId(data, user);
}

function assertAccess(item, user) {
  return assertEditAccess(item, user);
}

// ── create ────────────────────────────────────────────────

/** Use the linked item's accounting unit when the order unit was omitted. */
async function resolveUnit(data) {
  const explicit = typeof data.unit === "string" ? data.unit.trim() : "";
  if (explicit) return explicit;
  if (!data.entityId) return "";

  if (data.entityType === "reagent") {
    const item = await prisma.reagent.findUnique({
      where: { id: data.entityId },
      select: { unit: true },
    });
    return item?.unit || "";
  }
  if (data.entityType === "consumable") {
    const item = await prisma.consumable.findUnique({
      where: { id: data.entityId },
      select: { unit: true },
    });
    return item?.unit || "";
  }
  return "";
}

async function create(data, userId, user = null) {
  const unit = await resolveUnit(data);
  return prisma.orderItem.create({
    data: {
      ...data,
      unit,
      status: "ACTIVE",
      createdBy: userId,
      workspaceId: resolveWorkspaceId(data, user),
    },
    include: INCLUDE,
  });
}

// ── findAll ───────────────────────────────────────────────
// search matches: name (RU/EN), manufacturer, supplier, both catalog numbers,
// invoice number and the CAS number of the linked reagent.

async function findAll({ page = 1, limit = 50, search = "", status = "", sort = "", dir = "" } = {}, user = null) {
  const where = { ...wsWhere(user) };

  if (STATUSES.includes(status)) where.status = status;

  const q = String(search || "").trim();
  if (q) {
    where.OR = [
      { nameRu: { contains: q } },
      { nameEn: { contains: q } },
      { manufacturer: { contains: q } },
      { supplier: { contains: q } },
      { catalogNumber: { contains: q } },
      { supplierCatalogNumber: { contains: q } },
      { invoiceNumber: { contains: q } },
    ];

    // CAS is stored on the reagent card, so match order items pointing at it
    const reagents = await prisma.reagent.findMany({
      where: { casNumber: { contains: q } },
      select: { id: true },
      take: 200,
    });
    if (reagents.length > 0) {
      where.OR.push({ entityType: "reagent", entityId: { in: reagents.map((r) => r.id) } });
    }
  }

  const [total, items] = await Promise.all([
    prisma.orderItem.count({ where }),
    prisma.orderItem.findMany({
      where,
      include: INCLUDE,
      orderBy: buildOrderBy(sort, dir, SORT_FIELDS) || { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);

  return { items, total, page, pages: Math.ceil(total / limit) || 1 };
}

// ── status changes ────────────────────────────────────────

/** Mark order items as received — the record stays in the database. */
async function markReceived(ids, user = null) {
  return prisma.orderItem.updateMany({
    where: { id: { in: ids }, ...editWorkspaceWhere(user) },
    data: { status: "RECEIVED" },
  });
}

// ── deleteMany (permanent) ────────────────────────────────

async function deleteMany(ids, user = null) {
  return prisma.orderItem.deleteMany({
    where: { id: { in: ids }, ...editWorkspaceWhere(user) },
  });
}

// ── findAccessible ────────────────────────────────────────
// Order items from ids that the current user is allowed to touch.

async function findAccessible(ids, user = null) {
  if (!ids || ids.length === 0) return [];
  return prisma.orderItem.findMany({
    where: { id: { in: ids }, ...editWorkspaceWhere(user) },
    select: { id: true },
  });
}

// ── findByIds ─────────────────────────────────────────────

async function findByIds(ids) {
  return prisma.orderItem.findMany({
    where: { id: { in: ids } },
    include: INCLUDE,
    orderBy: { createdAt: "asc" },
  });
}

// ── count (dashboard: only active orders) ─────────────────

async function count(user = null) {
  return prisma.orderItem.count({ where: { status: "ACTIVE", ...wsWhere(user) } });
}

// ── findById ──────────────────────────────────────────────

async function findById(id, user = null) {
  return prisma.orderItem.findUnique({ where: { id }, include: INCLUDE });
}

// ── update ────────────────────────────────────────────────

async function update(id, data, user = null) {
  const item = await findById(id, user);
  assertAccess(item, user);
  return prisma.orderItem.update({ where: { id }, data, include: INCLUDE });
}

// ── attachments (invoice PDFs) ────────────────────────────

/** Attachments grouped by order id: { [orderId]: Attachment[] } */
async function getAttachmentsMap(orderIds) {
  if (!orderIds || orderIds.length === 0) return {};

  const rows = await prisma.attachment.findMany({
    where: { entityType: "order_item", entityId: { in: orderIds } },
    orderBy: { uploadedAt: "asc" },
  });

  const map = {};
  for (const row of rows) {
    if (!map[row.entityId]) map[row.entityId] = [];
    map[row.entityId].push({ ...row, filename: normalizeFilename(row.filename) });
  }
  return map;
}

/** Attachments of a single order (newest first). */
async function getAttachments(orderId) {
  const rows = await prisma.attachment.findMany({
    where: { entityType: "order_item", entityId: orderId },
    orderBy: { uploadedAt: "desc" },
  });
  return rows.map((row) => ({ ...row, filename: normalizeFilename(row.filename) }));
}

/**
 * Case-insensitive lookup by the original file name.
 * Several orders may reference one physical PDF: the same invoice file is
 * stored once and only linked from each order that attaches it.
 */
async function findAttachmentByFilename(filename) {
  const target = normalizeFilename(filename);
  const rows = await prisma.$queryRawUnsafe(
    "SELECT id, filename, filepath, mime_type FROM attachments WHERE lower(filename) = lower(?) LIMIT 1",
    target
  );
  let row = rows[0];

  // Older rows may still contain latin1-decoded Cyrillic names — match them too
  if (!row) {
    const all = await prisma.attachment.findMany({
      select: { id: true, filename: true, filepath: true, mimeType: true },
    });
    row = all.find((item) => normalizeFilename(item.filename).toLowerCase() === target.toLowerCase()) || null;
  }
  if (!row) return null;

  return {
    id: Number(row.id),
    filename: normalizeFilename(row.filename),
    filepath: row.filepath,
    mimeType: row.mimeType || row.mime_type,
  };
}

module.exports = {
  STATUSES,
  create, findAll, markReceived, deleteMany, findAccessible,
  findByIds, findById, update, count,
  getAttachments, getAttachmentsMap, findAttachmentByFilename,
};
