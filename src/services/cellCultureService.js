const prisma = require("../utils/prisma");
const {
  readWorkspaceWhere,
  resolveCreateWorkspaceId,
  assertEditAccess,
} = require("../utils/workspaceAccess");
const { buildOrderBy } = require("../utils/listSort");

const WS_SELECT = { select: { id: true, nameRu: true, nameEn: true } };
const CREATOR_SELECT = { select: { id: true, displayName: true } };

const INCLUDE = {
  location: { select: { id: true, nameRu: true, nameEn: true, code: true, building: true, room: true } },
  workspace: WS_SELECT,
};

const INCLUDE_FULL = {
  ...INCLUDE,
  creator: CREATOR_SELECT,
};

const SORT_FIELDS = {
  culture: "culture",
  cell: "cell",
  passage: "passage",
  frozenAt: "frozenAt",
  suppliedAt: "suppliedAt",
  sampleCount: "sampleCount",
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

async function findMany({ page = 1, limit = 30, search = "", sort = "", dir = "" } = {}, user = null) {
  const where = { deletedAt: null, ...wsWhere(user) };

  if (search) {
    where.OR = [
      { culture: { contains: search } },
      { cell: { contains: search } },
      { passage: { contains: search } },
    ];
  }

  const skip = (page - 1) * limit;
  const [total, items] = await Promise.all([
    prisma.cellCulture.count({ where }),
    prisma.cellCulture.findMany({
      where,
      include: INCLUDE,
      orderBy: buildOrderBy(sort, dir, SORT_FIELDS) || { frozenAt: "desc" },
      skip,
      take: limit,
    }),
  ]);

  return { items, total, page, pages: Math.ceil(total / limit) || 1 };
}

async function findById(id, user = null) {
  return prisma.cellCulture.findFirst({
    where: { id, deletedAt: null },
    include: INCLUDE_FULL,
  });
}

async function create(data, user = null) {
  const { locationId, createdBy, workspaceId, ...rest } = data;
  const payload = {
    ...rest,
    location:  { connect: { id: Number(locationId) } },
    workspace: { connect: { id: resolveWorkspaceId({ workspaceId }, user) } },
    creator:   { connect: { id: Number(createdBy) } },
  };
  return prisma.cellCulture.create({ data: payload, include: INCLUDE });
}

async function update(id, data, user = null) {
  const item = await findById(id, user);
  assertAccess(item, user);
  const { locationId, ...rest } = data;
  const updateData = { ...rest };
  if (locationId !== undefined) {
    updateData.location = { connect: { id: Number(locationId) } };
  }
  return prisma.cellCulture.update({ where: { id }, data: updateData, include: INCLUDE });
}

async function softDelete(id, user = null) {
  const item = await findById(id, user);
  assertAccess(item, user);
  return prisma.cellCulture.update({ where: { id }, data: { deletedAt: new Date() } });
}

async function findAnyById(id, user = null) {
  const item = await prisma.cellCulture.findUnique({ where: { id } });
  assertAccess(item, user);
  return item;
}

async function restore(id, user = null) {
  await findAnyById(id, user);
  return prisma.cellCulture.update({ where: { id }, data: { deletedAt: null } });
}

async function forceDelete(id, user = null) {
  await findAnyById(id, user);
  return prisma.cellCulture.delete({ where: { id } });
}

async function findDeleted(user = null) {
  const where = { deletedAt: { not: null }, ...wsWhere(user) };
  return prisma.cellCulture.findMany({
    where,
    include: INCLUDE,
    orderBy: { deletedAt: "desc" },
  });
}

async function count(user = null) {
  return prisma.cellCulture.count({ where: { deletedAt: null, ...wsWhere(user) } });
}

module.exports = {
  findMany, findById, create, update,
  softDelete, restore, forceDelete, findAnyById,
  findDeleted, count,
};
