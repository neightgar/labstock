/**
 * Storage locations.
 *
 * A location is described by its building, room, names and a code. The code is
 * generated automatically as B<building>-<room>-<first Latin letter of nameEn>
 * (e.g. B113-204-F for Freezer in building 113, room 204) and can be edited
 * manually. Common locations have workspaceId = null; workspace-specific
 * locations are visible to everyone but editable only by their members
 * (administrators may edit everything).
 */
const prisma = require("../utils/prisma");
const { memberWorkspaceIds } = require("../utils/workspaceAccess");
const { t } = require("../i18n");

const LOCATION_SELECT = {
  id: true,
  code: true,
  nameRu: true,
  nameEn: true,
  building: true,
  room: true,
  workspaceId: true,
  notes: true,
  isActive: true,
  sortOrder: true,
  workspace: { select: { id: true, nameRu: true, nameEn: true } },
};

function canEditLocation(user, location) {
  if (!user) return false;
  if (user.role === "admin") return true;
  if (!location || location.workspaceId == null) return true;
  return memberWorkspaceIds(user).includes(Number(location.workspaceId));
}

/**
 * B[building number]-[room number]-[first letter of the English place name].
 * Returns null when one of the parts is missing.
 */
function generateLocationCode({ building, room, nameEn } = {}) {
  const compact = (value) => String(value || "").trim().replace(/\s+/g, "");
  const buildingPart = compact(building).replace(/^[Bb](?=\d)/, "");
  const roomPart = compact(room);
  const englishName = String(nameEn || "").trim();
  const latin = englishName.match(/[A-Za-z]/);
  const letter = (latin ? latin[0] : englishName.charAt(0)).toUpperCase();

  if (!buildingPart || !roomPart || !letter) return null;
  return `B${buildingPart}-${roomPart}-${letter}`;
}

function decorateLocation(row, lang = "ru") {
  const localizedName = lang === "en" ? (row.nameEn || row.nameRu) : row.nameRu;
  const code = row.code ? `(${row.code})` : "";
  const inactive = row.isActive ? "" : ` · ${t(lang, "references.location.inactive")}`;
  const label = [localizedName, code].filter(Boolean).join(" ") + inactive;

  return {
    ...row,
    name: localizedName,
    path: localizedName,
    pathRu: row.nameRu,
    pathEn: row.nameEn || row.nameRu,
    label,
  };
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
      select: LOCATION_SELECT,
      orderBy: [{ sortOrder: "asc" }, { building: "asc" }, { room: "asc" }, { nameRu: "asc" }],
    }),
    withUsage ? getUsageMap() : Promise.resolve(null),
  ]);

  return rows.map((row) => {
    const loc = decorateLocation(row, lang);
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
  if (!partial || has("building")) {
    const value = String(body.building || "").trim();
    if (!value || value.length > 50) return { error: "bad_building" };
    data.building = value;
  }
  if (!partial || has("room")) {
    const value = String(body.room || "").trim();
    if (!value || value.length > 50) return { error: "bad_room" };
    data.room = value;
  }
  if (has("code")) {
    const value = String(body.code || "").trim();
    if (value.length > 64) return { error: "bad_code" };
    data.code = value || null;
  }
  if (has("workspaceId")) {
    const id = parseOptionalId(body.workspaceId);
    if (Number.isNaN(id)) return { error: "bad_workspace" };
    data.workspaceId = id;
  } else if (!partial) {
    data.workspaceId = null;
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
  if (data.workspaceId) {
    const workspace = await prisma.workspace.findUnique({ where: { id: data.workspaceId } });
    if (!workspace) return "bad_workspace";
    if (user && user.role !== "admin" && !memberWorkspaceIds(user).includes(data.workspaceId)) {
      return "forbidden";
    }
  }

  if (data.code) {
    if (data.code.length > 64) return "bad_code";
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

  if (!parsed.data.code) {
    const generated = generateLocationCode(parsed.data);
    if (generated) parsed.data.code = generated;
  }

  const refError = await validateReferences(parsed.data, user, null);
  if (refError) return { ok: false, error: refError };

  try {
    const location = await prisma.location.create({
      data: parsed.data,
      select: LOCATION_SELECT,
    });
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

  const merged = { ...existing, ...parsed.data };
  const codeProvided = Object.prototype.hasOwnProperty.call(parsed.data, "code");
  const locationChanged = ["building", "room", "nameEn"]
    .some((key) => Object.prototype.hasOwnProperty.call(parsed.data, key));

  if (codeProvided ? !parsed.data.code : locationChanged) {
    const generated = generateLocationCode(merged);
    if (generated) parsed.data.code = generated;
  }

  const refError = await validateReferences(parsed.data, user, id);
  if (refError) return { ok: false, error: refError };

  try {
    const location = await prisma.location.update({
      where: { id: Number(id) },
      data: parsed.data,
      select: LOCATION_SELECT,
    });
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

  const usage = await getUsageForLocation(id);
  if (usage.total > 0) return { ok: false, error: "in_use" };

  await prisma.location.delete({ where: { id: Number(id) } });
  return { ok: true, location: existing };
}

async function findById(id) {
  return prisma.location.findUnique({
    where: { id: Number(id) },
    select: LOCATION_SELECT,
  });
}

module.exports = {
  generateLocationCode,
  canEditLocation,
  listDecorated,
  getSelectableOptions,
  getPathMap,
  getAllowedWorkspaces,
  createLocation,
  updateLocation,
  deleteLocation,
  getUsageForLocation,
  findById,
};
