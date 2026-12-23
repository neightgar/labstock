/**
 * Global search service for LabStock: reagents and protocols.
 * Case-insensitive filtering is done in JS (toLowerCase handles Cyrillic,
 * unlike SQLite LIKE/LOWER without ICU).
 */
const prisma = require("../utils/prisma");
const { readWorkspaceWhere } = require("../utils/workspaceAccess");

function matches(fields, query) {
  const q = query.toLocaleLowerCase();
  return fields.some((value) => String(value || "").toLocaleLowerCase().includes(q));
}

function mapReagent(r) {
  return {
    id: Number(r.id),
    nameRu: r.nameRu || "",
    nameEn: r.nameEn || "",
    casNumber: r.casNumber || "",
    formula: r.formula || "",
  };
}

function mapProtocol(p) {
  return {
    id: Number(p.id),
    titleRu: p.titleRu || "",
    titleEn: p.titleEn || "",
    category: p.category || "",
  };
}

async function search(query, lang = "ru", user = null, limit = 8) {
  const q = String(query || "").trim();
  if (q.length < 2) return { reagents: [], protocols: [] };

  const wsWhere = readWorkspaceWhere(user);

  const [reagentRows, protocolRows] = await Promise.all([
    prisma.reagent.findMany({
      where: { deletedAt: null, ...wsWhere },
      select: { id: true, nameRu: true, nameEn: true, casNumber: true, formula: true, notes: true },
      orderBy: { nameRu: "asc" },
      take: 300,
    }),
    prisma.protocol.findMany({
      where: { deletedAt: null, ...wsWhere },
      select: { id: true, titleRu: true, titleEn: true, category: true, notes: true },
      orderBy: { updatedAt: "desc" },
      take: 300,
    }),
  ]);

  return {
    reagents: reagentRows
      .filter((r) => matches([r.nameRu, r.nameEn, r.casNumber, r.formula, r.notes], q))
      .slice(0, limit)
      .map(mapReagent),
    protocols: protocolRows
      .filter((p) => matches([p.titleRu, p.titleEn, p.category, p.notes], q))
      .slice(0, limit)
      .map(mapProtocol),
  };
}

module.exports = { search };
