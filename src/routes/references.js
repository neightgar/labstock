const { createRouter } = require("../utils/router");
const prisma = require("../utils/prisma");
const { logAudit } = require("../middleware/audit");
const { invalidateSuppliersCache } = require("../middleware/injectLocals");

const router = createRouter();

// ── GET /references ───────────────────────────────────────
router.get("/", async (req, res) => {
  const [locations, manufacturers, suppliers, itemTypes] = await Promise.all([
    prisma.location.findMany({ orderBy: { nameRu: "asc" } }),
    prisma.manufacturer.findMany({ orderBy: { name: "asc" } }),
    prisma.supplier.findMany({ orderBy: { name: "asc" } }),
    prisma.itemType.findMany({ orderBy: { nameRu: "asc" } }),
  ]);

  res.render("references/index", { locations, manufacturers, suppliers, itemTypes });
});

// ════════════════════════════════════════════════════════
// Locations
// ════════════════════════════════════════════════════════

router.post("/api/locations", async (req, res) => {
  const { nameRu, nameEn } = req.body || {};
  if (!nameRu || !nameEn) return res.status(400).json({ error: "nameRu and nameEn required" });

  const location = await prisma.location.create({ data: { nameRu, nameEn } });
  await logAudit(req.user.id, "location", location.id, "CREATE", { nameRu, nameEn });
  res.json(location);
});

router.put("/api/locations/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const { nameRu, nameEn } = req.body || {};
  if (!nameRu || !nameEn) return res.status(400).json({ error: "nameRu and nameEn required" });

  const location = await prisma.location.update({ where: { id }, data: { nameRu, nameEn } });
  await logAudit(req.user.id, "location", id, "UPDATE", { nameRu, nameEn });
  res.json(location);
});

router.delete("/api/locations/:id", async (req, res) => {
  const id = parseInt(req.params.id);

  const usageCount = await countLocationUsage(id);
  if (usageCount > 0) {
    return res.status(409).json({ error: res.locals.t("references.inUse") });
  }

  const existing = await prisma.location.findUnique({ where: { id } });
  await prisma.location.delete({ where: { id } });
  await logAudit(req.user.id, "location", id, "DELETE", existing ? { nameRu: existing.nameRu } : null);
  res.json({ ok: true });
});

async function countLocationUsage(id) {
  const [r, c, e] = await Promise.all([
    prisma.reagent.count({ where: { locationId: id, deletedAt: null } }),
    prisma.consumable.count({ where: { locationId: id, deletedAt: null } }),
    prisma.equipment.count({ where: { locationId: id, deletedAt: null } }),
  ]);
  return r + c + e;
}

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

module.exports = router;
