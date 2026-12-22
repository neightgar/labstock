const prisma = require("../utils/prisma");
const {
  readWorkspaceWhere,
  resolveCreateWorkspaceId,
  assertEditAccess,
} = require("../utils/workspaceAccess");
const { buildOrderBy } = require("../utils/listSort");

const WS_SELECT = { select: { id: true, nameRu: true, nameEn: true } };

const INCLUDE = {
  location: true,
  manufacturer: true,
  supplier: true,
  workspace: WS_SELECT,
};

const INCLUDE_FULL = {
  location: true,
  manufacturer: true,
  supplier: true,
  workspace: WS_SELECT,
  creator: { select: { displayName: true } },
};

const VALID_STATUSES = ["WORKING", "REPAIR", "DECOMMISSIONED"];

// ── Workspace helpers ─────────────────────────────────────

const SORT_FIELDS = {
  nameRu: "nameRu",
  nameEn: "nameEn",
  model: "model",
  serialNumber: "serialNumber",
  status: "status",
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

// ── findMany ──────────────────────────────────────────────

async function findMany({
  page = 1, limit = 30,
  search = "",
  locationId, manufacturerId, supplierId, status,
  sort = "", dir = "",
} = {}, user = null) {
  const where = { deletedAt: null, ...wsWhere(user) };

  if (search) {
    where.OR = [
      { nameRu: { contains: search } },
      { nameEn: { contains: search } },
      { model: { contains: search } },
      { serialNumber: { contains: search } },
    ];
  }
  if (locationId)     where.locationId     = parseInt(locationId);
  if (manufacturerId) where.manufacturerId = parseInt(manufacturerId);
  if (supplierId)     where.supplierId     = parseInt(supplierId);
  if (status && VALID_STATUSES.includes(status)) where.status = status;

  const skip = (page - 1) * limit;
  const [total, items] = await Promise.all([
    prisma.equipment.count({ where }),
    prisma.equipment.findMany({
      where,
      include: INCLUDE,
      orderBy: buildOrderBy(sort, dir, SORT_FIELDS) || { nameRu: "asc" },
      skip,
      take: limit,
    }),
  ]);

  return { items, total, page, pages: Math.ceil(total / limit) || 1 };
}

// ── findById ──────────────────────────────────────────────

async function findById(id, user = null) {
  return prisma.equipment.findFirst({
    where: { id, deletedAt: null },
    include: INCLUDE_FULL,
  });
}

// ── create ────────────────────────────────────────────────

async function create(data, user = null) {
  const payload = { ...data, workspaceId: resolveWorkspaceId(data, user) };
  return prisma.equipment.create({ data: payload, include: INCLUDE });
}

// ── update ────────────────────────────────────────────────

async function update(id, data, user = null) {
  const item = await findById(id, user);
  assertAccess(item, user);
  return prisma.equipment.update({ where: { id }, data, include: INCLUDE });
}

// ── softDelete ────────────────────────────────────────────

async function softDelete(id, user = null) {
  const item = await findById(id, user);
  assertAccess(item, user);
  return prisma.equipment.update({ where: { id }, data: { deletedAt: new Date() } });
}

/**
 * Load a record regardless of its deleted state, enforcing workspace access.
 * Trash actions need this because findById() filters soft-deleted rows out.
 */
async function findAnyById(id, user = null) {
  const item = await prisma.equipment.findUnique({ where: { id } });
  assertAccess(item, user);
  return item;
}

async function restore(id, user = null) {
  await findAnyById(id, user);
  return prisma.equipment.update({ where: { id }, data: { deletedAt: null } });
}

async function forceDelete(id, user = null) {
  await findAnyById(id, user);
  return prisma.equipment.delete({ where: { id } });
}

async function findDeleted(user = null) {
  const where = { deletedAt: { not: null }, ...wsWhere(user) };
  return prisma.equipment.findMany({
    where,
    include: INCLUDE,
    orderBy: { deletedAt: "desc" },
  });
}

async function findAllRaw(filters = {}, user = null) {
  const where = { deletedAt: null, ...wsWhere(user) };
  if (filters.search) {
    where.OR = [{ nameRu: { contains: filters.search } }, { nameEn: { contains: filters.search } }];
  }
  if (filters.locationId)     where.locationId     = parseInt(filters.locationId);
  if (filters.manufacturerId) where.manufacturerId = parseInt(filters.manufacturerId);
  if (filters.supplierId)     where.supplierId     = parseInt(filters.supplierId);
  if (filters.status && VALID_STATUSES.includes(filters.status)) where.status = filters.status;

  return prisma.equipment.findMany({
    where,
    include: INCLUDE,
    orderBy: buildOrderBy(filters.sort, filters.dir, SORT_FIELDS) || { nameRu: "asc" },
  });
}

module.exports = {
  findMany, findById, create, update,
  softDelete, restore, forceDelete, findAnyById,
  findDeleted, findAllRaw,
  VALID_STATUSES,
};
