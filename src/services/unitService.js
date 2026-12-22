const prisma = require("../utils/prisma");

const UNIT_SELECT = { id: true, code: true, nameRu: true, nameEn: true, sortOrder: true };

function parseSortOrder(value, fallback = 0) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

async function listUnits() {
  return prisma.unit.findMany({
    select: UNIT_SELECT,
    orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
  });
}

async function findById(id) {
  return prisma.unit.findUnique({ where: { id }, select: UNIT_SELECT });
}

async function createUnit(body = {}) {
  const code = String(body.code || "").trim();
  const nameRu = String(body.nameRu || "").trim();
  const nameEn = String(body.nameEn || "").trim() || nameRu;

  if (!code) return { ok: false, error: "code_required" };
  if (code.length > 32) return { ok: false, error: "bad_code" };
  if (!nameRu) return { ok: false, error: "name_required" };
  if (nameRu.length > 100 || nameEn.length > 100) return { ok: false, error: "bad_name" };

  const existing = await prisma.unit.findUnique({ where: { code } });
  if (existing) return { ok: false, error: "code_taken" };

  const unit = await prisma.unit.create({
    data: { code, nameRu, nameEn, sortOrder: parseSortOrder(body.sortOrder) },
    select: UNIT_SELECT,
  });
  return { ok: true, unit };
}

async function updateUnit(id, body = {}) {
  const existing = await prisma.unit.findUnique({ where: { id } });
  if (!existing) return { ok: false, error: "not_found" };

  const code = body.code !== undefined ? String(body.code || "").trim() : existing.code;
  const nameRu = body.nameRu !== undefined ? String(body.nameRu || "").trim() : existing.nameRu;
  const nameEnRaw = body.nameEn !== undefined ? String(body.nameEn || "").trim() : existing.nameEn;
  const nameEn = nameEnRaw || nameRu;
  const sortOrder = body.sortOrder !== undefined
    ? parseSortOrder(body.sortOrder, existing.sortOrder)
    : existing.sortOrder;

  if (!code) return { ok: false, error: "code_required" };
  if (code.length > 32) return { ok: false, error: "bad_code" };
  if (!nameRu) return { ok: false, error: "name_required" };
  if (nameRu.length > 100 || nameEn.length > 100) return { ok: false, error: "bad_name" };

  if (code !== existing.code) {
    const conflict = await prisma.unit.findUnique({ where: { code } });
    if (conflict) return { ok: false, error: "code_taken" };
  }

  const data = { code, nameRu, nameEn, sortOrder };
  const unit = code === existing.code
    ? await prisma.unit.update({ where: { id }, data, select: UNIT_SELECT })
    : await prisma.$transaction(async (tx) => {
        // Keep stored unit codes in sync when a unit is renamed.
        await tx.reagent.updateMany({ where: { unit: existing.code }, data: { unit: code } });
        await tx.consumable.updateMany({ where: { unit: existing.code }, data: { unit: code } });
        await tx.orderItem.updateMany({ where: { unit: existing.code }, data: { unit: code } });
        await tx.reagent.updateMany({ where: { packUnit: existing.code }, data: { packUnit: code } });
        await tx.consumable.updateMany({ where: { packUnit: existing.code }, data: { packUnit: code } });
        return tx.unit.update({ where: { id }, data, select: UNIT_SELECT });
      });

  return { ok: true, unit };
}

async function deleteUnit(id) {
  const existing = await prisma.unit.findUnique({ where: { id } });
  if (!existing) return { ok: false, error: "not_found" };

  const [r, c, o, rp, cp] = await Promise.all([
    prisma.reagent.count({ where: { unit: existing.code } }),
    prisma.consumable.count({ where: { unit: existing.code } }),
    prisma.orderItem.count({ where: { unit: existing.code } }),
    prisma.reagent.count({ where: { packUnit: existing.code } }),
    prisma.consumable.count({ where: { packUnit: existing.code } }),
  ]);
  if (r + c + o + rp + cp > 0) return { ok: false, error: "in_use" };

  await prisma.unit.delete({ where: { id } });
  return { ok: true, unit: existing };
}

module.exports = {
  listUnits, findById, createUnit, updateUnit, deleteUnit,
};
