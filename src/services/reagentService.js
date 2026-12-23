const prisma = require("../utils/prisma");
const {
  readWorkspaceWhere,
  resolveCreateWorkspaceId,
  assertEditAccess,
} = require("../utils/workspaceAccess");
const { buildOrderBy } = require("../utils/listSort");
const { inferTrackingMode, convertQuantity } = require("../utils/unitConverter");

const WS_SELECT = { select: { id: true, nameRu: true, nameEn: true } };
const TRACKING_MODES = new Set(["CONTENT", "PACKAGE"]);

function resolveTrackingMode(mode, unit) {
  const normalized = String(mode || "").trim().toUpperCase();
  if (TRACKING_MODES.has(normalized)) return normalized;
  return inferTrackingMode(unit);
}

/** Adds stock display fields based on tracking mode and package size. */
function decorateReagentStock(item) {
  if (!item) return item;
  const trackingMode = resolveTrackingMode(item.trackingMode, item.unit);
  const packageLabel = item.packageUnit || (trackingMode === "PACKAGE" ? item.unit : "");
  const packSize = Number(item.packSize);
  const packUnit = item.packUnit || "";
  let packageCount = null;
  let contentEquivalent = null;

  if (Number.isFinite(packSize) && packSize > 0 && packUnit) {
    if (trackingMode === "PACKAGE") {
      contentEquivalent = parseFloat((Number(item.quantity || 0) * packSize).toFixed(6));
    } else {
      const inPackUnit = convertQuantity(Number(item.quantity || 0), item.unit, packUnit);
      if (inPackUnit != null) packageCount = parseFloat((inPackUnit / packSize).toFixed(2));
    }
  }

  return {
    ...item,
    trackingMode,
    packageLabel,
    packageCount,
    contentEquivalent,
    contentUnit: packUnit || null,
  };
}

const BATCHES_INCLUDE = {
  orderBy: [{ expiryDate: "asc" }, { id: "asc" }],
};

const INCLUDE = {
  location: true,
  manufacturer: true,
  supplier: true,
  workspace: WS_SELECT,
  batches: BATCHES_INCLUDE,
};

const INCLUDE_FULL = {
  location: true,
  manufacturer: true,
  supplier: true,
  workspace: WS_SELECT,
  creator: { select: { displayName: true } },
  batches: BATCHES_INCLUDE,
};

// ── Batch helpers ─────────────────────────────────────────

function toDateOrNull(value) {
  if (value === "" || value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeBatchList(raw) {
  if (!Array.isArray(raw)) return [];
  const rows = [];
  for (const item of raw) {
    if (!item) continue;
    const rawQty = typeof item.quantity === "string" ? item.quantity.replace(",", ".") : item.quantity;
    const quantity = Number(rawQty);
    if (!Number.isFinite(quantity) || quantity < 0) continue;
    const expiryDate = toDateOrNull(item.expiryDate);
    const receivedDate = toDateOrNull(item.receivedDate);
    if (quantity === 0 && !expiryDate && !receivedDate) continue;
    rows.push({ quantity, expiryDate, receivedDate });
  }
  return rows;
}

function legacyBatches(data) {
  const hasQty = Object.prototype.hasOwnProperty.call(data, "quantity");
  const hasExpiry = Object.prototype.hasOwnProperty.call(data, "expiryDate");
  const hasReceived = Object.prototype.hasOwnProperty.call(data, "receivedDate");
  if (!hasQty && !hasExpiry && !hasReceived) return null;
  const quantity = Number(data.quantity);
  return [{
    quantity: Number.isFinite(quantity) ? Math.max(0, quantity) : 0,
    expiryDate: toDateOrNull(data.expiryDate),
    receivedDate: toDateOrNull(data.receivedDate),
  }];
}

/** Total quantity = sum of batches; expiry/received are summary values for legacy queries. */
function summarizeBatches(batches = []) {
  const rows = Array.isArray(batches) ? batches : [];
  const total = parseFloat(rows.reduce((sum, b) => sum + (Number(b.quantity) || 0), 0).toFixed(6));
  const active = rows.filter((b) => Number(b.quantity) > 0);
  const expiryTimes = active
    .map((b) => (b.expiryDate ? new Date(b.expiryDate).getTime() : NaN))
    .filter(Number.isFinite);
  const receivedTimes = active
    .map((b) => (b.receivedDate ? new Date(b.receivedDate).getTime() : NaN))
    .filter(Number.isFinite);
  return {
    quantity: total,
    expiryDate: expiryTimes.length ? new Date(Math.min(...expiryTimes)) : null,
    receivedDate: receivedTimes.length ? new Date(Math.max(...receivedTimes)) : null,
  };
}

// ── Workspace helpers ─────────────────────────────────────

const SORT_FIELDS = {
  nameRu: "nameRu",
  nameEn: "nameEn",
  casNumber: "casNumber",
  formula: "formula",
  quantity: "quantity",
  expiryDate: "expiryDate",
  receivedDate: "receivedDate",
  manufacturer: (dir) => ({ manufacturer: { name: dir } }),
  location: (dir) => ({ location: { nameRu: dir } }),
  workspace: (dir) => ({ workspace: { nameRu: dir } }),
};

function wsWhere(user) {
  return readWorkspaceWhere(user);
}

function assertAccess(item, user) {
  return assertEditAccess(item, user);
}

function resolveWorkspaceId(data, user) {
  return resolveCreateWorkspaceId(data, user);
}

function expiryFilter(where, expiry) {
  if (expiry === "expired") {
    where.batches = {
      some: { quantity: { gt: 0 }, expiryDate: { not: null, lt: new Date() } },
    };
  } else if (expiry === "soon") {
    const now = new Date();
    const limit7 = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    where.batches = {
      some: { quantity: { gt: 0 }, expiryDate: { not: null, gte: now, lte: limit7 } },
    };
  }
}

// ── findMany ──────────────────────────────────────────────

async function findMany({
  page = 1, limit = 30,
  search = "",
  locationId, manufacturerId, supplierId,
  expiry,
  sort = "", dir = "",
} = {}, user = null) {
  const where = { deletedAt: null, ...wsWhere(user) };

  if (search) {
    where.OR = [
      { nameRu: { contains: search } },
      { nameEn: { contains: search } },
      { casNumber: { contains: search } },
      { formula: { contains: search } },
    ];
  }
  if (locationId)     where.locationId     = parseInt(locationId);
  if (manufacturerId) where.manufacturerId = parseInt(manufacturerId);
  if (supplierId)     where.supplierId     = parseInt(supplierId);
  expiryFilter(where, expiry);

  const skip = (page - 1) * limit;
  const [total, items] = await Promise.all([
    prisma.reagent.count({ where }),
    prisma.reagent.findMany({
      where,
      include: INCLUDE,
      orderBy: buildOrderBy(sort, dir, SORT_FIELDS) || { nameRu: "asc" },
      skip,
      take: limit,
    }),
  ]);

  return {
    items: items.map(decorateReagentStock),
    total,
    page,
    pages: Math.ceil(total / limit) || 1,
  };
}

// ── findById ──────────────────────────────────────────────

async function findById(id, user = null) {
  const item = await prisma.reagent.findFirst({
    where: { id, deletedAt: null },
    include: INCLUDE_FULL,
  });
  return decorateReagentStock(item);
}

// ── create ────────────────────────────────────────────────

async function create(data, user = null) {
  const { batches: rawBatches, ...rest } = data || {};
  let batches;
  if (Array.isArray(rawBatches)) {
    batches = normalizeBatchList(rawBatches);
  } else {
    batches = legacyBatches(rest) || [];
  }

  const { quantity, expiryDate, receivedDate, ...fields } = rest;
  const summary = summarizeBatches(batches);
  const trackingMode = resolveTrackingMode(fields.trackingMode, fields.unit);

  const payload = {
    ...fields,
    trackingMode,
    packageUnit: trackingMode === "PACKAGE"
      ? fields.unit
      : (fields.packageUnit?.trim() || null),
    ...summary,
    workspaceId: resolveWorkspaceId(rest, user),
  };
  if (batches.length > 0) {
    payload.batches = { create: batches };
  }

  const created = await prisma.reagent.create({ data: payload, include: INCLUDE });
  return decorateReagentStock(created);
}

// ── update ────────────────────────────────────────────────

async function update(id, data, user = null) {
  const item = await findById(id, user);
  assertAccess(item, user);

  const { batches: rawBatches, ...rest } = data || {};
  const hasLegacyDates = ["quantity", "expiryDate", "receivedDate"]
    .some((key) => Object.prototype.hasOwnProperty.call(rest, key));

  let nextBatches = null;
  if (Array.isArray(rawBatches)) {
    nextBatches = normalizeBatchList(rawBatches);
  } else if (hasLegacyDates) {
    const existing = item.batches || [];
    if (existing.length <= 1) {
      const base = existing[0] || { quantity: 0, expiryDate: null, receivedDate: null };
      nextBatches = [{
        quantity: Object.prototype.hasOwnProperty.call(rest, "quantity")
          ? Number(rest.quantity) : base.quantity,
        expiryDate: Object.prototype.hasOwnProperty.call(rest, "expiryDate")
          ? toDateOrNull(rest.expiryDate) : base.expiryDate,
        receivedDate: Object.prototype.hasOwnProperty.call(rest, "receivedDate")
          ? toDateOrNull(rest.receivedDate) : base.receivedDate,
      }];
    } else {
      // Legacy scalar update on a multi-batch reagent: replace with one batch
      // keeping the supplied quantity/dates (or the current total when omitted).
      nextBatches = [{
        quantity: Object.prototype.hasOwnProperty.call(rest, "quantity")
          ? Number(rest.quantity) : summarizeBatches(existing).quantity,
        expiryDate: Object.prototype.hasOwnProperty.call(rest, "expiryDate")
          ? toDateOrNull(rest.expiryDate) : null,
        receivedDate: Object.prototype.hasOwnProperty.call(rest, "receivedDate")
          ? toDateOrNull(rest.receivedDate) : null,
      }];
    }
  }

  const { quantity, expiryDate, receivedDate, ...fields } = rest;
  const summary = nextBatches
    ? summarizeBatches(nextBatches)
    : summarizeBatches(item.batches || []);

  const updates = { ...fields };
  if (Object.prototype.hasOwnProperty.call(rest, "packageUnit")) {
    updates.packageUnit = rest.packageUnit?.trim() || null;
  }
  if (Object.prototype.hasOwnProperty.call(rest, "trackingMode") ||
      Object.prototype.hasOwnProperty.call(rest, "unit")) {
    const nextUnit = Object.prototype.hasOwnProperty.call(rest, "unit") ? rest.unit : item.unit;
    const nextMode = Object.prototype.hasOwnProperty.call(rest, "trackingMode")
      ? resolveTrackingMode(rest.trackingMode, nextUnit)
      : resolveTrackingMode(null, nextUnit);
    updates.trackingMode = nextMode;
    if (nextMode === "PACKAGE") updates.packageUnit = nextUnit;
  }

  return prisma.$transaction(async (tx) => {
    if (nextBatches) {
      await tx.reagentBatch.deleteMany({ where: { reagentId: Number(id) } });
      if (nextBatches.length > 0) {
        await tx.reagentBatch.createMany({
          data: nextBatches.map((batch) => ({ ...batch, reagentId: Number(id) })),
        });
      }
    }
    const updated = await tx.reagent.update({
      where: { id: Number(id) },
      data: { ...updates, ...summary },
      include: INCLUDE,
    });
    return decorateReagentStock(updated);
  });
}

// ── softDelete ────────────────────────────────────────────

async function softDelete(id, user = null) {
  const item = await findById(id, user);
  assertAccess(item, user);
  return prisma.reagent.update({ where: { id }, data: { deletedAt: new Date() } });
}

async function findAnyById(id, user = null) {
  const item = await prisma.reagent.findUnique({ where: { id } });
  assertAccess(item, user);
  return item;
}

async function restore(id, user = null) {
  await findAnyById(id, user);
  return prisma.reagent.update({ where: { id }, data: { deletedAt: null } });
}

async function forceDelete(id, user = null) {
  await findAnyById(id, user);
  return prisma.$transaction([
    prisma.reagentBatch.deleteMany({ where: { reagentId: id } }),
    prisma.reagent.delete({ where: { id } }),
  ]);
}

async function findDeleted(user = null) {
  const where = { deletedAt: { not: null }, ...wsWhere(user) };
  const items = await prisma.reagent.findMany({
    where,
    include: INCLUDE,
    orderBy: { deletedAt: "desc" },
  });
  return items.map(decorateReagentStock);
}

async function findAllRaw(filters = {}, user = null) {
  const where = { deletedAt: null, ...wsWhere(user) };
  if (filters.search) {
    where.OR = [
      { nameRu: { contains: filters.search } },
      { nameEn: { contains: filters.search } },
    ];
  }
  if (filters.locationId)     where.locationId     = parseInt(filters.locationId);
  if (filters.manufacturerId) where.manufacturerId = parseInt(filters.manufacturerId);
  if (filters.supplierId)     where.supplierId     = parseInt(filters.supplierId);
  expiryFilter(where, filters.expiry);

  const items = await prisma.reagent.findMany({
    where,
    include: INCLUDE,
    orderBy: buildOrderBy(filters.sort, filters.dir, SORT_FIELDS) || { nameRu: "asc" },
  });
  return items.map(decorateReagentStock);
}

/** Change one batch quantity (Telegram edit) and recalculate reagent summary. */
async function updateBatchQuantity({ reagentId, batchId, quantity }) {
  return prisma.$transaction(async (tx) => {
    const batch = await tx.reagentBatch.findFirst({
      where: { id: Number(batchId), reagentId: Number(reagentId) },
    });
    if (!batch) throw new Error("Batch not found");

    if (quantity <= 0) {
      await tx.reagentBatch.delete({ where: { id: batch.id } });
    } else {
      await tx.reagentBatch.update({
        where: { id: batch.id },
        data: { quantity },
      });
    }

    const batches = await tx.reagentBatch.findMany({
      where: { reagentId: Number(reagentId) },
      orderBy: [{ expiryDate: "asc" }, { id: "asc" }],
    });
    const summary = summarizeBatches(batches);
    await tx.reagent.update({ where: { id: Number(reagentId) }, data: summary });
    return { batches, summary };
  });
}

module.exports = {
  findMany, findById, create, update,
  softDelete, restore, forceDelete, findAnyById,
  findDeleted, findAllRaw,
  normalizeBatchList, summarizeBatches, updateBatchQuantity,
  decorateReagentStock, resolveTrackingMode,
};
