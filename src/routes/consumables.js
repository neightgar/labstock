const { createRouter } = require("../utils/router");
const path = require("path");
const fs = require("fs");
const prisma = require("../utils/prisma");
const svc = require("../services/consumableService");
const { exportToXlsx, exportToCsv, exportTemplate } = require("../services/exportService");
const { importConsumables } = require("../services/importService");
const { logAudit } = require("../middleware/audit");
const { invalidateUnitsCache } = require("../middleware/injectLocals");
const { upload, normalizeFilename } = require("../utils/upload");
const { assertEditAccess, resolveCreateWorkspaceId } = require("../utils/workspaceAccess");
const locationSvc = require("../services/locationService");

const router = createRouter();

// ── Helpers ───────────────────────────────────────────────

function buildPayload(body) {
  const errors = [];
  const data = {};

  const nameRu = body.nameRu?.trim();
  if (!nameRu) errors.push("nameRu обязательно");
  else data.nameRu = nameRu;

  const nameEn = body.nameEn?.trim();
  if (!nameEn) errors.push("nameEn обязательно");
  else data.nameEn = nameEn;

  data.catalogNumber         = body.catalogNumber?.trim()         || null;
  data.supplierCatalogNumber = body.supplierCatalogNumber?.trim() || null;
  data.notes                 = body.notes?.trim()                 || null;
  data.size                  = body.size?.trim()                  || null;
  data.material              = body.material?.trim()              || null;
  data.lotNumber             = body.lotNumber?.trim()             || null;
  data.sterile       = body.sterile === "on";

  const qty = parseInt(body.quantity);
  if (isNaN(qty)) errors.push("quantity должно быть целым числом");
  else data.quantity = qty;

  const unit = body.unit?.trim();
  if (!unit) errors.push("unit обязательно");
  else data.unit = unit;

  const packSizeRaw = body.packSize !== "" && body.packSize != null
    ? parseFloat(body.packSize) : null;
  if (packSizeRaw !== null && (isNaN(packSizeRaw) || packSizeRaw < 0)) errors.push("packSize должно быть числом");
  else data.packSize = packSizeRaw;
  data.packUnit = body.packUnit?.trim() || null;

  const minQty = body.minQuantity !== "" && body.minQuantity != null
    ? parseInt(body.minQuantity) : null;
  if (minQty !== null && isNaN(minQty)) errors.push("minQuantity должно быть числом");
  else data.minQuantity = minQty;

  const vol = body.volume !== "" && body.volume != null ? parseFloat(body.volume) : null;
  data.volume = (vol !== null && isNaN(vol)) ? null : vol;

  data.typeId         = body.typeId         ? parseInt(body.typeId)         : null;
  data.locationId     = body.locationId     ? parseInt(body.locationId)     : null;
  data.manufacturerId = body.manufacturerId ? parseInt(body.manufacturerId) : null;
  data.supplierId     = body.supplierId     ? parseInt(body.supplierId)     : null;
  data.expiryDate     = body.expiryDate     ? new Date(body.expiryDate)     : null;

  if (errors.length) return { error: errors.join("; ") };
  return { data };
}

async function loadRefs(req, { allLocations = false, includeLocationId = null } = {}) {
  const [locations, manufacturers, suppliers, itemTypes] = await Promise.all([
    locationSvc.getSelectableOptions(req.user, req.lang || "ru", {
      all: allLocations,
      includeIds: includeLocationId ? [includeLocationId] : [],
    }),
    prisma.manufacturer.findMany({ orderBy: { name: "asc" } }),
    prisma.supplier.findMany({ orderBy: { name: "asc" } }),
    prisma.itemType.findMany({ orderBy: { nameRu: "asc" } }),
  ]);
  return { locations, manufacturers, suppliers, itemTypes };
}

// ── GET /consumables ──────────────────────────────────────

router.get("/", async (req, res, next) => {
  try {
    const { search = "", locationId = "", manufacturerId = "", typeId = "", expiry = "", page = "1", sort = "", dir = "" } = req.query;
    const [result, refs, pathMap] = await Promise.all([
      svc.findMany({ page: Math.max(1, parseInt(page) || 1), limit: 30, search, locationId, manufacturerId, typeId, expiry, sort, dir }, req.user),
      loadRefs(req, { allLocations: true }),
      locationSvc.getPathMap(req.lang || "ru"),
    ]);
    result.items = result.items.map((item) => ({
      ...item,
      locationPath: item.locationId ? pathMap.get(item.locationId) || null : null,
    }));
    res.render("consumables/index", { ...result, ...refs, query: req.query });
  } catch (err) { next(err); }
});

// ── GET /consumables/new ──────────────────────────────────

router.get("/new", async (req, res, next) => {
  try {
    const refs = await loadRefs(req);
    res.render("consumables/form", { item: null, error: null, ...refs });
  } catch (err) { next(err); }
});

// ── POST /consumables ─────────────────────────────────────

router.post("/", async (req, res, next) => {
  try {
    const { data, error } = buildPayload(req.body);
    const refs = await loadRefs(req, { includeLocationId: req.body?.locationId });
    if (error) return res.render("consumables/form", { item: null, error, ...refs });
    const item = await svc.create({ ...data, createdBy: req.user.id }, req.user);
    await logAudit(req.user.id, "consumable", item.id, "CREATE", data);
    res.redirect(`/consumables/${item.id}`);
  } catch (err) { next(err); }
});

// ── GET /consumables/export ───────────────────────────────

router.get("/export", async (req, res, next) => {
  try {
    const { format = "xlsx", ...filters } = req.query;
    const items = await svc.findAllRaw(filters, req.user);
    if (format === "csv") {
      const csv = exportToCsv(items, "consumable");
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="consumables-${Date.now()}.csv"`);
      return res.send(csv);
    }
    const buf = await exportToXlsx(items, "consumable");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="consumables-${Date.now()}.xlsx"`);
    res.send(buf);
  } catch (err) { next(err); }
});

router.get("/template", async (_req, res, next) => {
  try {
    const buf = await exportTemplate("consumable");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="consumables-template.xlsx"`);
    res.send(buf);
  } catch (err) { next(err); }
});

// ── POST /consumables/import ──────────────────────────────

router.post("/import", upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) return res.redirect("/consumables?importError=nofile");
    const result = await importConsumables(req.file.path, req.user.id, resolveCreateWorkspaceId({}, req.user));
    invalidateUnitsCache();
    await logAudit(req.user.id, "consumable", 0, "IMPORT", { created: result.created });
    res.redirect(`/consumables?imported=${result.created}&importErrors=${result.errors.length}`);
  } catch (err) { next(err); }
});

// ── GET /consumables/:id ──────────────────────────────────

router.get("/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const [item, rawAttachments, pathMap] = await Promise.all([
      svc.findById(id, req.user),
      prisma.attachment.findMany({ where: { entityType: "consumable", entityId: id }, orderBy: { uploadedAt: "desc" } }),
      locationSvc.getPathMap(req.lang || "ru"),
    ]);
    const attachments = rawAttachments.map((att) => ({ ...att, filename: normalizeFilename(att.filename) }));
    if (!item) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    const locationPath = item.locationId ? pathMap.get(item.locationId) || null : null;
    res.render("consumables/show", { item, attachments, locationPath });
  } catch (err) { next(err); }
});

// ── GET /consumables/:id/edit ─────────────────────────────

router.get("/:id/edit", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const [item, refs] = await Promise.all([svc.findById(id, req.user), loadRefs(req)]);
    if (!item) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    assertEditAccess(item, req.user);
    const locations = item.locationId
      ? await locationSvc.getSelectableOptions(req.user, req.lang || "ru", { includeIds: [item.locationId] })
      : refs.locations;
    res.render("consumables/form", { item, error: null, ...refs, locations });
  } catch (err) { next(err); }
});

// ── POST /consumables/:id ─────────────────────────────────

router.post("/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const before = await svc.findById(id, req.user);
    if (!before) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    assertEditAccess(before, req.user);

    const { data, error } = buildPayload(req.body);
    const refs = await loadRefs(req, { includeLocationId: req.body?.locationId || before.locationId });
    if (error) {
      return res.render("consumables/form", { item: before, error, ...refs });
    }
    const item = await svc.update(id, data, req.user);
    await logAudit(req.user.id, "consumable", id, "UPDATE", { before, after: data });
    res.redirect(`/consumables/${item.id}`);
  } catch (err) { next(err); }
});

// ── POST /consumables/:id/delete ──────────────────────────

router.post("/:id/delete", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    await svc.softDelete(id, req.user);
    await logAudit(req.user.id, "consumable", id, "DELETE", null);
    res.redirect("/consumables");
  } catch (err) { next(err); }
});

// ── Attachments ───────────────────────────────────────────

router.post("/:id/attachments", upload.single("file"), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    if (!req.file) return res.redirect(`/consumables/${id}`);
    const item = await svc.findById(id, req.user);
    if (!item) {
      fs.unlink(req.file.path, () => {});
      return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    }
    try {
      assertEditAccess(item, req.user);
    } catch (err) {
      fs.unlink(req.file.path, () => {});
      throw err;
    }
    await prisma.attachment.create({
      data: {
        filename: req.file.originalname, filepath: req.file.filename,
        mimeType: req.file.mimetype, entityType: "consumable",
        entityId: id, uploadedBy: req.user.id,
      },
    });
    await logAudit(req.user.id, "consumable", id, "ATTACH", { filename: req.file.originalname });
    res.redirect(`/consumables/${id}`);
  } catch (err) { next(err); }
});

router.post("/:id/attachments/:aId/delete", async (req, res, next) => {
  try {
    const id  = parseInt(req.params.id);
    const aId = parseInt(req.params.aId);
    const item = await svc.findById(id, req.user);
    if (!item) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    assertEditAccess(item, req.user);

    const att = await prisma.attachment.findFirst({
      where: { id: aId, entityType: "consumable", entityId: id },
    });
    if (att) {
      const { uploadDir } = require("../utils/upload");
      fs.unlink(path.join(uploadDir, att.filepath), () => {});
      await prisma.attachment.delete({ where: { id: aId } });
    }
    res.redirect(`/consumables/${id}`);
  } catch (err) { next(err); }
});

module.exports = router;
