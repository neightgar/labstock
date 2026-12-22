const { createRouter } = require("../utils/router");
const prisma = require("../utils/prisma");
const locationSvc = require("../services/locationService");
const unitSvc = require("../services/unitService");
const { logAudit } = require("../middleware/audit");
const { invalidateSuppliersCache, invalidateUnitsCache } = require("../middleware/injectLocals");

const router = createRouter();

function unitErrorKey(code) {
  return {
    code_required: "references.unit.error.codeRequired",
    bad_code:      "references.unit.error.badCode",
    name_required: "references.unit.error.nameRequired",
    bad_name:      "references.unit.error.badName",
    code_taken:    "references.unit.error.codeTaken",
    not_found:     "references.unit.error.notFound",
    in_use:        "references.unit.error.inUse",
  }[code] || "references.unit.error.generic";
}

function locationErrorKey(code) {
  return {
    bad_name:      "references.location.error.badName",
    bad_code:      "references.location.error.badCode",
    bad_kind:      "references.location.error.badKind",
    bad_parent:    "references.location.error.badParent",
    parent_cycle:  "references.location.error.parentCycle",
    bad_workspace: "references.location.error.badWorkspace",
    forbidden:     "references.location.error.forbidden",
    code_taken:    "references.location.error.codeTaken",
    empty:         "references.location.error.empty",
    not_found:     "references.location.error.notFound",
    in_use:        "references.location.error.inUse",
    has_children:  "references.location.error.hasChildren",
  }[code] || "references.location.error.generic";
}

async function renderLocationForm(req, res, { item = null, error = null, status = 200 } = {}) {
  const id = item?.id ? Number(item.id) : null;
  const [parentOptions, workspaceOptions, usage] = await Promise.all([
    locationSvc.getParentOptions(req.user, req.lang || "ru", id),
    locationSvc.getAllowedWorkspaces(req.user),
    id ? locationSvc.getUsageForLocation(id) : Promise.resolve(null),
  ]);

  res.status(status).render("references/location-form", {
    item,
    parentOptions,
    workspaceOptions,
    usage,
    error,
  });
}

// ── GET /references — clickable section cards ─────────────
router.get("/", async (_req, res, next) => {
  try {
    const [locations, manufacturers, suppliers, itemTypes, units] = await Promise.all([
      prisma.location.count(),
      prisma.manufacturer.count(),
      prisma.supplier.count(),
      prisma.itemType.count(),
      prisma.unit.count(),
    ]);

    res.render("references/index", {
      counts: { locations, manufacturers, suppliers, itemTypes, units },
    });
  } catch (err) { next(err); }
});

// ── GET /references/locations ─────────────────────────────
router.get("/locations", async (req, res, next) => {
  try {
    const locations = await locationSvc.listDecorated(res.locals.currentLang, { withUsage: true });
    res.render("references/locations", {
      locations,
      locationError: req.query.error ? res.locals.t(locationErrorKey(req.query.error)) : null,
    });
  } catch (err) { next(err); }
});

// ── GET /references/manufacturers ─────────────────────────
router.get("/manufacturers", async (_req, res, next) => {
  try {
    const items = await prisma.manufacturer.findMany({ orderBy: { name: "asc" } });
    res.render("references/entity", { entityType: "manufacturer", items });
  } catch (err) { next(err); }
});

// ── GET /references/suppliers ─────────────────────────────
router.get("/suppliers", async (_req, res, next) => {
  try {
    const items = await prisma.supplier.findMany({ orderBy: { name: "asc" } });
    res.render("references/entity", { entityType: "supplier", items });
  } catch (err) { next(err); }
});

// ── GET /references/item-types ────────────────────────────
router.get("/item-types", async (_req, res, next) => {
  try {
    const items = await prisma.itemType.findMany({ orderBy: { nameRu: "asc" } });
    res.render("references/entity", { entityType: "itemtype", items });
  } catch (err) { next(err); }
});

// ── GET /references/units ─────────────────────────────────
router.get("/units", async (_req, res, next) => {
  try {
    const items = await unitSvc.listUnits();
    res.render("references/entity", { entityType: "unit", items });
  } catch (err) { next(err); }
});

// ════════════════════════════════════════════════════════
// Locations
// ════════════════════════════════════════════════════════

router.get("/locations/new", async (req, res, next) => {
  try {
    await renderLocationForm(req, res, { item: null });
  } catch (err) { next(err); }
});

router.get("/locations/:id/edit", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const location = await locationSvc.findById(id);
    if (!location) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    if (!locationSvc.canEditLocation(req.user, location)) {
      return res.status(403).render("error", { code: 403, message: res.locals.t("error.403") });
    }
    await renderLocationForm(req, res, { item: location });
  } catch (err) { next(err); }
});

router.post("/locations", async (req, res, next) => {
  try {
    const body = { ...req.body, isActive: ["1", "on", "true"].includes(String(req.body?.isActive)) };
    const result = await locationSvc.createLocation(body, req.user);
    if (!result.ok) {
      return renderLocationForm(req, res, {
        item: req.body,
        error: res.locals.t(locationErrorKey(result.error)),
        status: result.error === "forbidden" ? 403 : 400,
      });
    }
    await logAudit(req.user.id, "location", result.location.id, "CREATE", {
      nameRu: result.location.nameRu,
      nameEn: result.location.nameEn,
      code: result.location.code,
      kind: result.location.kind,
      parentId: result.location.parentId,
      workspaceId: result.location.workspaceId,
    });
    res.redirect("/references/locations");
  } catch (err) { next(err); }
});

router.post("/locations/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await locationSvc.findById(id);
    if (!existing) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });

    const body = { ...req.body, isActive: ["1", "on", "true"].includes(String(req.body?.isActive)) };
    const result = await locationSvc.updateLocation(id, body, req.user);
    if (!result.ok) {
      return renderLocationForm(req, res, {
        item: { ...existing, ...body, id },
        error: res.locals.t(locationErrorKey(result.error)),
        status: result.error === "forbidden" ? 403 : 400,
      });
    }
    await logAudit(req.user.id, "location", id, "UPDATE", { before: result.before, after: result.location });
    res.redirect("/references/locations");
  } catch (err) { next(err); }
});

router.post("/locations/:id/delete", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const result = await locationSvc.deleteLocation(id, req.user);
    if (!result.ok) {
      return res.redirect(`/references/locations?error=${encodeURIComponent(result.error)}`);
    }
    await logAudit(req.user.id, "location", id, "DELETE", {
      nameRu: result.location.nameRu,
      code: result.location.code,
    });
    res.redirect("/references/locations");
  } catch (err) { next(err); }
});

router.post("/api/locations", async (req, res) => {
  const result = await locationSvc.createLocation(req.body, req.user);
  if (!result.ok) {
    return res.status(result.error === "forbidden" ? 403 : 400).json({
      error: res.locals.t(locationErrorKey(result.error)),
    });
  }
  await logAudit(req.user.id, "location", result.location.id, "CREATE", { nameRu: result.location.nameRu });
  res.json(result.location);
});

router.put("/api/locations/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const result = await locationSvc.updateLocation(id, req.body, req.user);
  if (!result.ok) {
    return res.status(result.error === "forbidden" ? 403 : 400).json({
      error: res.locals.t(locationErrorKey(result.error)),
    });
  }
  await logAudit(req.user.id, "location", id, "UPDATE", { nameRu: result.location.nameRu });
  res.json(result.location);
});

router.delete("/api/locations/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const result = await locationSvc.deleteLocation(id, req.user);
  if (!result.ok) {
    return res.status(result.error === "in_use" || result.error === "has_children" ? 409 : 400).json({
      error: res.locals.t(locationErrorKey(result.error)),
    });
  }
  await logAudit(req.user.id, "location", id, "DELETE", { nameRu: result.location.nameRu });
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════
// Manufacturers
// ════════════════════════════════════════════════════════

router.post("/api/manufacturers", async (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: "name required" });

  const manufacturer = await prisma.manufacturer.create({ data: { name } });
  await logAudit(req.user.id, "manufacturer", manufacturer.id, "CREATE", { name });
  res.json(manufacturer);
});

router.put("/api/manufacturers/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: "name required" });

  const manufacturer = await prisma.manufacturer.update({ where: { id }, data: { name } });
  await logAudit(req.user.id, "manufacturer", id, "UPDATE", { name });
  res.json(manufacturer);
});

router.delete("/api/manufacturers/:id", async (req, res) => {
  const id = parseInt(req.params.id);

  const usageCount = await countManufacturerUsage(id);
  if (usageCount > 0) {
    return res.status(409).json({ error: res.locals.t("references.inUse") });
  }

  const existing = await prisma.manufacturer.findUnique({ where: { id } });
  await prisma.manufacturer.delete({ where: { id } });
  await logAudit(req.user.id, "manufacturer", id, "DELETE", existing ? { name: existing.name } : null);
  res.json({ ok: true });
});

async function countManufacturerUsage(id) {
  const [r, c, e] = await Promise.all([
    prisma.reagent.count({ where: { manufacturerId: id, deletedAt: null } }),
    prisma.consumable.count({ where: { manufacturerId: id, deletedAt: null } }),
    prisma.equipment.count({ where: { manufacturerId: id, deletedAt: null } }),
  ]);
  return r + c + e;
}

// ════════════════════════════════════════════════════════
// Suppliers
// ════════════════════════════════════════════════════════

router.post("/api/suppliers", async (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: "name required" });

  const supplier = await prisma.supplier.create({ data: { name } });
  invalidateSuppliersCache();
  await logAudit(req.user.id, "supplier", supplier.id, "CREATE", { name });
  res.json(supplier);
});

router.put("/api/suppliers/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: "name required" });

  const supplier = await prisma.supplier.update({ where: { id }, data: { name } });
  invalidateSuppliersCache();
  await logAudit(req.user.id, "supplier", id, "UPDATE", { name });
  res.json(supplier);
});

router.delete("/api/suppliers/:id", async (req, res) => {
  const id = parseInt(req.params.id);

  const usageCount = await countSupplierUsage(id);
  if (usageCount > 0) {
    return res.status(409).json({ error: res.locals.t("references.inUse") });
  }

  const existing = await prisma.supplier.findUnique({ where: { id } });
  await prisma.supplier.delete({ where: { id } });
  invalidateSuppliersCache();
  await logAudit(req.user.id, "supplier", id, "DELETE", existing ? { name: existing.name } : null);
  res.json({ ok: true });
});

async function countSupplierUsage(id) {
  const [r, c, e] = await Promise.all([
    prisma.reagent.count({ where: { supplierId: id, deletedAt: null } }),
    prisma.consumable.count({ where: { supplierId: id, deletedAt: null } }),
    prisma.equipment.count({ where: { supplierId: id, deletedAt: null } }),
  ]);
  return r + c + e;
}

// ════════════════════════════════════════════════════════
// Item Types
// ════════════════════════════════════════════════════════

router.post("/api/item-types", async (req, res) => {
  const { nameRu, nameEn, category } = req.body || {};
  if (!nameRu || !nameEn || !category) {
    return res.status(400).json({ error: "nameRu, nameEn, category required" });
  }

  const itemType = await prisma.itemType.create({ data: { nameRu, nameEn, category } });
  await logAudit(req.user.id, "item_type", itemType.id, "CREATE", { nameRu, nameEn, category });
  res.json(itemType);
});

router.put("/api/item-types/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const { nameRu, nameEn, category } = req.body || {};
  if (!nameRu || !nameEn || !category) {
    return res.status(400).json({ error: "nameRu, nameEn, category required" });
  }

  const itemType = await prisma.itemType.update({ where: { id }, data: { nameRu, nameEn, category } });
  await logAudit(req.user.id, "item_type", id, "UPDATE", { nameRu, nameEn, category });
  res.json(itemType);
});

router.delete("/api/item-types/:id", async (req, res) => {
  const id = parseInt(req.params.id);

  const inUse = await prisma.consumable.count({ where: { typeId: id, deletedAt: null } });
  if (inUse > 0) {
    return res.status(409).json({ error: res.locals.t("references.inUse") });
  }

  const existing = await prisma.itemType.findUnique({ where: { id } });
  await prisma.itemType.delete({ where: { id } });
  await logAudit(req.user.id, "item_type", id, "DELETE", existing ? { nameRu: existing.nameRu } : null);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════
// Units
// ════════════════════════════════════════════════════════

router.post("/api/units", async (req, res) => {
  const result = await unitSvc.createUnit(req.body);
  if (!result.ok) return res.status(result.error === "code_taken" ? 409 : 400).json({
    error: res.locals.t(unitErrorKey(result.error)),
  });

  invalidateUnitsCache();
  await logAudit(req.user.id, "unit", result.unit.id, "CREATE", result.unit);
  res.json(result.unit);
});

router.put("/api/units/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const result = await unitSvc.updateUnit(id, req.body);
  if (!result.ok) {
    const status = result.error === "not_found" ? 404 : result.error === "code_taken" ? 409 : 400;
    return res.status(status).json({ error: res.locals.t(unitErrorKey(result.error)) });
  }

  invalidateUnitsCache();
  await logAudit(req.user.id, "unit", id, "UPDATE", result.unit);
  res.json(result.unit);
});

router.delete("/api/units/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const result = await unitSvc.deleteUnit(id);
  if (!result.ok) {
    const status = result.error === "not_found" ? 404 : result.error === "in_use" ? 409 : 400;
    return res.status(status).json({ error: res.locals.t(unitErrorKey(result.error)) });
  }

  invalidateUnitsCache();
  await logAudit(req.user.id, "unit", id, "DELETE", { code: result.unit.code });
  res.json({ ok: true });
});

module.exports = router;
