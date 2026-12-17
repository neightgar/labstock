const prisma = require("../utils/prisma");
const { normalizeFilename } = require("../utils/upload");

const INCLUDE = {
  creator: { select: { displayName: true } },
  workspace: { select: { id: true, nameRu: true, nameEn: true } },
};

const STATUSES = ["ACTIVE", "RECEIVED"];

// ── Workspace helpers ─────────────────────────────────────

function wsWhere(user) {
  if (!user) return {};
  if (user.role === "admin") {
    return user.activeWorkspaceId ? { workspaceId: user.activeWorkspaceId } : {};
  }
  return { workspaceId: user.activeWorkspaceId ?? -1 };
}

function resolveWorkspaceId(data, user) {
  if (!user || user.role === "admin") return data.workspaceId ?? 1;
  return user.activeWorkspaceId ?? 1;
}

/** Throw 403 when a regular user touches another workspace's order. */
function assertAccess(item, user) {
  if (!item) return;
  if (!user || user.role === "admin") return;
  if (item.workspaceId !== user.activeWorkspaceId) {
    const err = new Error("Access denied");
    err.status = 403;
    throw err;
  }
}

// ── create ────────────────────────────────────────────────

async function create(data, userId, user = null) {
  return prisma.orderItem.create({
    data: {
      ...data,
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

async function findAll({ page = 1, limit = 50, search = "", status = "" } = {}, user = null) {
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
      orderBy: { createdAt: "desc" },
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
    where: { id: { in: ids }, ...wsWhere(user) },
    data: { status: "RECEIVED" },
  });
}

// ── deleteMany (permanent) ────────────────────────────────

async function deleteMany(ids, user = null) {
  return prisma.orderItem.deleteMany({
    where: { id: { in: ids }, ...wsWhere(user) },
  });
}

// ── findAccessible ────────────────────────────────────────
// Order items from ids that the current user is allowed to touch.

async function findAccessible(ids, user = null) {
  if (!ids || ids.length === 0) return [];
  return prisma.orderItem.findMany({
    where: { id: { in: ids }, ...wsWhere(user) },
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
  const item = await prisma.orderItem.findUnique({ where: { id }, include: INCLUDE });
  assertAccess(item, user);
  return item;
}

// ── update ────────────────────────────────────────────────

async function update(id, data, user = null) {
  await findById(id, user); // access check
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
