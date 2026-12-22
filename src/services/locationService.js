/**
 * Hierarchical storage locations.
 *
 * A location is a tree node: BUILDING → ROOM → STORAGE (plus OTHER for
 * legacy rows). Common locations have workspaceId = null; workspace-specific
 * locations are visible to everyone but editable only by their members
 * (administrators may edit everything).
 */
const prisma = require("../utils/prisma");
const { memberWorkspaceIds } = require("../utils/workspaceAccess");
const { t } = require("../i18n");

const KINDS = ["BUILDING", "ROOM", "STORAGE", "OTHER"];

function canEditLocation(user, location) {
  if (!user) return false;
  if (user.role === "admin") return true;
  if (!location || location.workspaceId == null) return true;
  return memberWorkspaceIds(user).includes(Number(location.workspaceId));
}

function sortNodes(a, b) {
  const order = (a.sortOrder || 0) - (b.sortOrder || 0);
  if (order !== 0) return order;
  return String(a.nameRu).localeCompare(String(b.nameRu));
}

function treeList(rows, lang = "ru") {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const children = new Map();
  const roots = [];

  for (const row of rows) {
    if (row.parentId && byId.has(row.parentId) && row.parentId !== row.id) {
      if (!children.has(row.parentId)) children.set(row.parentId, []);
      children.get(row.parentId).push(row);
    } else {
      roots.push(row);
    }
  }

  const result = [];
  const visited = new Set();
  const inactiveLabel = t(lang, "references.location.inactive");

  function add(node, depth, chain) {
    if (visited.has(node.id)) return;
    visited.add(node.id);

    const path = [...chain, node];
    const pathRu = path.map((part) => part.nameRu).join(" → ");
    const pathEn = path.map((part) => part.nameEn || part.nameRu).join(" → ");
    const localized = lang === "en" ? pathEn : pathRu;
    const code = node.code ? `(${node.code})` : "";
    const inactive = node.isActive ? "" : ` · ${inactiveLabel}`;
    const label = [localized, code].filter(Boolean).join(" ") + inactive;

    result.push({
      ...node,
      name: lang === "en" ? (node.nameEn || node.nameRu) : node.nameRu,
      depth,
      pathRu,
      pathEn,
      path: localized,
      label,
      childrenCount: (children.get(node.id) || []).length,
    });

    for (const child of (children.get(node.id) || []).slice().sort(sortNodes)) {
      add(child, depth + 1, path);
    }
  }

  roots.sort(sortNodes).forEach((root) => add(root, 0, []));
  // Orphans and malformed cycles are still shown as roots
  rows.filter((row) => !visited.has(row.id)).sort(sortNodes).forEach((row) => add(row, 0, []));

  return result;
}

async function getUsageMap() {
  const [reagents, consumables, equipment] = await Promise.all([
    prisma.reagent.groupBy({
      by: ["locationId"],
      where: { deletedAt: null, locationId: { not: null } },
      _count: { _all: true },
    }),
    prisma.consumable.groupBy({
      by: ["locationId"],
      where: { deletedAt: null, locationId: { not: null } },
      _count: { _all: true },
    }),
    prisma.equipment.groupBy({
      by: ["locationId"],
      where: { deletedAt: null, locationId: { not: null } },
      _count: { _all: true },
    }),
  ]);

  const map = new Map();
  const add = (rows, key) => {
    for (const row of rows) {
      if (!row.locationId) continue;
      const entry = map.get(row.locationId) || { total: 0, reagents: 0, consumables: 0, equipment: 0 };
      const count = row._count?._all ?? 0;
      entry[key] = count;
      entry.total += count;
      map.set(row.locationId, entry);
    }
  };
  add(reagents, "reagents");
  add(consumables, "consumables");
  add(equipment, "equipment");
  return map;
}

async function listDecorated(lang = "ru", { withUsage = false } = {}) {
  const [rows, usage] = await Promise.all([
    prisma.location.findMany({
      orderBy: [{ sortOrder: "asc" }, { nameRu: "asc" }],
      include: { workspace: { select: { id: true, nameRu: true, nameEn: true } } },
    }),
    withUsage ? getUsageMap() : Promise.resolve(null),
  ]);

  return treeList(rows, lang).map((loc) => {
    if (!usage) return loc;
    const entry = usage.get(loc.id) || { total: 0, reagents: 0, consumables: 0, equipment: 0 };
    return { ...loc, usageCount: entry.total, usage: entry };
  });
}

/** Active locations available in a form's dropdown; inactive existing one can be kept. */
async function getSelectableOptions(user, lang = "ru", { includeIds = [], all = false } = {}) {
  const rows = await listDecorated(lang);
  const keep = new Set((includeIds || []).map(Number).filter(Number.isInteger));

  return rows.filter((loc) => {
    if (all) return true;
    if (keep.has(loc.id)) return true;
    if (!loc.isActive) return false;
    if (!user || user.role === "admin") return true;
    return loc.workspaceId == null || memberWorkspaceIds(user).includes(Number(loc.workspaceId));
  });
}

/** Parent choices for a location card: editable nodes, excluding self and descendants. */
async function getParentOptions(user, lang = "ru", currentId = null) {
  const rows = await listDecorated(lang);
  const excluded = new Set();
  if (currentId) {
    excluded.add(Number(currentId));
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        if (row.parentId && excluded.has(row.parentId) && !excluded.has(row.id)) {
          excluded.add(row.id);
          changed = true;
        }
      }
    }
  }
  return rows.filter((loc) => !excluded.has(loc.id) && canEditLocation(user, loc));
}

async function getPathMap(lang = "ru") {
  const rows = await listDecorated(lang);
  return new Map(rows.map((loc) => [loc.id, loc.label]));
}

async function getAllowedWorkspaces(user) {
  const workspaces = await prisma.workspace.findMany({ orderBy: { nameRu: "asc" } });
  if (!user || user.role === "admin") return workspaces;
  const memberIds = memberWorkspaceIds(user);
  return workspaces.filter((ws) => memberIds.includes(ws.id));
}

function parseOptionalId(value) {
  if (value === "" || value == null) return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : NaN;
}

function normalizeBody(body = {}, partial = false) {
  const has = (key) => Object.prototype.hasOwnProperty.call(body || {}, key);
  const data = {};

  if (!partial || has("nameRu")) {
    const value = String(body.nameRu || "").trim();
    if (!value || value.length > 200) return { error: "bad_name" };
    data.nameRu = value;
  }
  if (!partial || has("nameEn")) {
    const value = String(body.nameEn || "").trim();
    if (!value || value.length > 200) return { error: "bad_name" };
    data.nameEn = value;
  }
  if (has("code")) {
    const value = String(body.code || "").trim();
    if (value.length > 64) return { error: "bad_code" };
    data.code = value || null;
  }
  if (has("kind")) {
    const value = String(body.kind || "OTHER").trim().toUpperCase();
    if (!KINDS.includes(value)) return { error: "bad_kind" };
    data.kind = value;
  } else if (!partial) {
    data.kind = "OTHER";
  }
  if (has("parentId")) {
    const id = parseOptionalId(body.parentId);
    if (Number.isNaN(id)) return { error: "bad_parent" };
    data.parentId = id;
  } else if (!partial) {
    data.parentId = null;
  }
  if (has("workspaceId")) {
    const id = parseOptionalId(body.workspaceId);
    if (Number.isNaN(id)) return { error: "bad_workspace" };
    data.workspaceId = id;
  } else if (!partial) {
    data.workspaceId = null;
  }
  if (has("address")) {
    const value = String(body.address || "").trim();
    data.address = value.slice(0, 300) || null;
  } else if (!partial) {
    data.address = null;
  }
  if (has("notes")) {
    const value = String(body.notes || "").trim();
    data.notes = value.slice(0, 2000) || null;
  } else if (!partial) {
    data.notes = null;
  }
  if (has("isActive")) {
    data.isActive = body.isActive === true || ["1", "true", "on", "yes"].includes(String(body.isActive));
  } else if (!partial) {
    data.isActive = true;
  }
  if (has("sortOrder")) {
    const value = parseInt(body.sortOrder, 10);
    if (!Number.isInteger(value)) return { error: "bad_sort" };
    data.sortOrder = value;
  } else if (!partial) {
    data.sortOrder = 0;
  }

  return { data };
}

async function validateReferences(data, user, editId = null) {
  if (data.parentId) {
    const parent = await prisma.location.findUnique({ where: { id: data.parentId } });
    if (!parent) return "bad_parent";
    if (editId && parent.id === Number(editId)) return "parent_cycle";

    if (editId) {
      let cursor = parent;
      const seen = new Set();
      while (cursor) {
        if (cursor.id === Number(editId)) return "parent_cycle";
        if (!cursor.parentId || seen.has(cursor.id)) break;
        seen.add(cursor.id);
        cursor = await prisma.location.findUnique({ where: { id: cursor.parentId } });
      }
    }
    if (!canEditLocation(user, parent)) return "forbidden";
  }

  if (data.workspaceId) {
    const workspace = await prisma.workspace.findUnique({ where: { id: data.workspaceId } });
    if (!workspace) return "bad_workspace";
    if (user && user.role !== "admin" && !memberWorkspaceIds(user).includes(data.workspaceId)) {
      return "forbidden";
    }
  }

  if (data.code) {
    const conflict = await prisma.location.findFirst({
      where: { code: data.code, ...(editId ? { id: { not: Number(editId) } } : {}) },
      select: { id: true },
    });
    if (conflict) return "code_taken";
  }

  return null;
}

async function createLocation(body, user) {
  const parsed = normalizeBody(body, false);
  if (parsed.error) return { ok: false, error: parsed.error };

  const refError = await validateReferences(parsed.data, user, null);
  if (refError) return { ok: false, error: refError };

  try {
    const location = await prisma.location.create({ data: parsed.data });
    return { ok: true, location };
  } catch (err) {
    if (err.code === "P2002") return { ok: false, error: "code_taken" };
    throw err;
  }
}

async function updateLocation(id, body, user) {
  const existing = await prisma.location.findUnique({ where: { id: Number(id) } });
  if (!existing) return { ok: false, error: "not_found" };
  if (!canEditLocation(user, existing)) return { ok: false, error: "forbidden" };

  const parsed = normalizeBody(body, true);
  if (parsed.error) return { ok: false, error: parsed.error };
  if (Object.keys(parsed.data).length === 0) return { ok: false, error: "empty" };

  const refError = await validateReferences(parsed.data, user, id);
  if (refError) return { ok: false, error: refError };

  try {
    const location = await prisma.location.update({ where: { id: Number(id) }, data: parsed.data });
    return { ok: true, location, before: existing };
  } catch (err) {
    if (err.code === "P2002") return { ok: false, error: "code_taken" };
    throw err;
  }
}

async function getUsageForLocation(id) {
  const [reagents, consumables, equipment] = await Promise.all([
    prisma.reagent.count({ where: { locationId: Number(id), deletedAt: null } }),
    prisma.consumable.count({ where: { locationId: Number(id), deletedAt: null } }),
    prisma.equipment.count({ where: { locationId: Number(id), deletedAt: null } }),
  ]);
  return { total: reagents + consumables + equipment, reagents, consumables, equipment };
}

async function deleteLocation(id, user) {
  const existing = await prisma.location.findUnique({ where: { id: Number(id) } });
  if (!existing) return { ok: false, error: "not_found" };
  if (!canEditLocation(user, existing)) return { ok: false, error: "forbidden" };

  const [children, usage] = await Promise.all([
    prisma.location.count({ where: { parentId: Number(id) } }),
    getUsageForLocation(id),
  ]);
  if (children > 0) return { ok: false, error: "has_children" };
  if (usage.total > 0) return { ok: false, error: "in_use" };

  await prisma.location.delete({ where: { id: Number(id) } });
  return { ok: true, location: existing };
}

async function findById(id) {
  const location = await prisma.location.findUnique({
    where: { id: Number(id) },
    include: {
      workspace: { select: { id: true, nameRu: true, nameEn: true } },
      _count: { select: { children: true } },
    },
  });
  if (!location) return null;
  return { ...location, childrenCount: location._count?.children ?? 0 };
}

module.exports = {
  KINDS,
  canEditLocation,
  listDecorated,
  getSelectableOptions,
  getParentOptions,
  getPathMap,
  getAllowedWorkspaces,
  createLocation,
  updateLocation,
  deleteLocation,
  getUsageForLocation,
  findById,
};
