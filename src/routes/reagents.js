const { createRouter } = require("../utils/router");
const path = require("path");
const fs = require("fs");
const prisma = require("../utils/prisma");
const svc = require("../services/reagentService");
const { exportToXlsx, exportToCsv, exportTemplate } = require("../services/exportService");
const { importReagents } = require("../services/importService");
const { logAudit } = require("../middleware/audit");
const { invalidateUnitsCache } = require("../middleware/injectLocals");
const { upload, normalizeFilename } = require("../utils/upload");
const { assertEditAccess, resolveCreateWorkspaceId } = require("../utils/workspaceAccess");
const { isContentUnit, inferTrackingMode } = require("../utils/unitConverter");
const locationSvc = require("../services/locationService");

const router = createRouter();

// ── Helpers ───────────────────────────────────────────────

function toArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function parseDateOrNull(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function buildPayload(body) {
  const errors = [];
  const data = {};

  const nameRu = body.nameRu?.trim();
  if (!nameRu) errors.push("nameRu обязательно");
  else data.nameRu = nameRu;

  const nameEn = body.nameEn?.trim();
  if (!nameEn) errors.push("nameEn обязательно");
  else data.nameEn = nameEn;

  data.casNumber              = body.casNumber?.trim()              || null;
  data.formula                = body.formula?.trim()                || null;
  data.catalogNumber          = body.catalogNumber?.trim()          || null;
  data.supplierCatalogNumber  = body.supplierCatalogNumber?.trim()  || null;
  data.notes                  = body.notes?.trim()                  || null;

  const unit = body.unit?.trim();
  if (!unit) errors.push("unit обязательно");
  else data.unit = unit;

  const rawMode = String(body.trackingMode || "").trim().toUpperCase();
  const trackingMode = rawMode || (unit ? inferTrackingMode(unit) : "CONTENT");
  if (!["CONTENT", "PACKAGE"].includes(trackingMode)) {
    errors.push("trackingMode должен быть CONTENT или PACKAGE");
  } else {
    data.trackingMode = trackingMode;
    if (unit) {
      if (trackingMode === "CONTENT" && !isContentUnit(unit)) {
        errors.push("Для учёта по массе/объёму выберите единицу массы или объёма (г, мг, мл, л и т.д.)");
      }
      if (trackingMode === "PACKAGE" && isContentUnit(unit)) {
        errors.push("Для учёта по упаковкам выберите единицу упаковки (фл, банка, уп, шт и т.д.)");
      }
    }
    data.packageUnit = trackingMode === "PACKAGE"
      ? (unit || null)
      : (body.packageUnit?.trim() || null);
  }

  const packSizeRaw = body.packSize !== "" && body.packSize != null
    ? parseFloat(body.packSize) : null;
  if (packSizeRaw !== null && (isNaN(packSizeRaw) || packSizeRaw < 0)) errors.push("packSize должно быть числом");
  else data.packSize = packSizeRaw;
  data.packUnit = body.packUnit?.trim() || null;

  const minQty = body.minQuantity !== "" && body.minQuantity != null
    ? parseFloat(body.minQuantity) : null;
  if (minQty !== null && isNaN(minQty)) errors.push("minQuantity должно быть числом");
  else data.minQuantity = minQty;

  data.locationId     = body.locationId     ? parseInt(body.locationId)     : null;
  data.manufacturerId = body.manufacturerId ? parseInt(body.manufacturerId) : null;
  data.supplierId     = body.supplierId     ? parseInt(body.supplierId)     : null;

  // Batches: rows of quantity + expiryDate + receivedDate
  const qtyList = toArray(body.batchQuantity);
  const expList = toArray(body.batchExpiryDate);
  const recList = toArray(body.batchReceivedDate);
  const rowCount = Math.max(qtyList.length, expList.length, recList.length);
  let batches = [];

  if (rowCount > 0) {
    for (let i = 0; i < rowCount; i++) {
      const rawQty = qtyList[i] != null ? String(qtyList[i]).trim() : "";
      const rawExp = expList[i] != null ? String(expList[i]).trim() : "";
      const rawRec = recList[i] != null ? String(recList[i]).trim() : "";
      if (!rawQty && !rawExp && !rawRec) continue;

      const quantity = Number(rawQty.replace(",", "."));
      if (!rawQty || Number.isNaN(quantity) || quantity < 0) {
        errors.push("batchQuantity должно быть числом");
        continue;
      }
      const expiryDate = rawExp ? parseDateOrNull(rawExp) : null;
      const receivedDate = rawRec ? parseDateOrNull(rawRec) : null;
      if (rawExp && !expiryDate) { errors.push("Некорректная дата срока годности"); continue; }
      if (rawRec && !receivedDate) { errors.push("Некорректная дата получения"); continue; }
      batches.push({ quantity, expiryDate, receivedDate });
    }
    if (batches.length === 0 && errors.length === 0) {
      errors.push("Добавьте хотя бы одну партию с количеством");
    }
  } else if (body.quantity !== undefined && body.quantity !== "") {
    const quantity = Number(String(body.quantity).replace(",", "."));
    if (Number.isNaN(quantity) || quantity < 0) {
      errors.push("quantity должно быть числом");
    } else {
      batches = [{
        quantity,
        expiryDate: parseDateOrNull(body.expiryDate),
        receivedDate: parseDateOrNull(body.receivedDate),
      }];
    }
  } else {
    errors.push("Добавьте хотя бы одну партию с количеством");
  }

  data.batches = batches;

  if (errors.length) return { error: errors.join("; ") };
  return { data };
}

async function loadRefs(req, { allLocations = false, includeLocationId = null } = {}) {
  const [locations, manufacturers, suppliers] = await Promise.all([
    locationSvc.getSelectableOptions(req.user, req.lang || "ru", {
      all: allLocations,
      includeIds: includeLocationId ? [includeLocationId] : [],
    }),
    prisma.manufacturer.findMany({ orderBy: { name: "asc" } }),
    prisma.supplier.findMany({ orderBy: { name: "asc" } }),
  ]);
  return { locations, manufacturers, suppliers };
}

// ── GET /reagents ─────────────────────────────────────────

router.get("/", async (req, res, next) => {
  try {
    const { search = "", locationId = "", manufacturerId = "", expiry = "", page = "1", sort = "", dir = "" } = req.query;
    const [result, refs, pathMap] = await Promise.all([
      svc.findMany({ page: Math.max(1, parseInt(page) || 1), limit: 30, search, locationId, manufacturerId, expiry, sort, dir }, req.user),
      loadRefs(req, { allLocations: true }),
      locationSvc.getPathMap(req.lang || "ru"),
    ]);
    result.items = result.items.map((item) => ({
      ...item,
      locationPath: item.locationId ? pathMap.get(item.locationId) || null : null,
    }));
    res.render("reagents/index", { ...result, ...refs, query: req.query });
  } catch (err) { next(err); }
});

// ── GET /reagents/new ─────────────────────────────────────

router.get("/new", async (req, res, next) => {
  try {
    const refs = await loadRefs(req);
    res.render("reagents/form", { item: null, error: null, ...refs });
  } catch (err) { next(err); }
});

// ── POST /reagents ────────────────────────────────────────

router.post("/", async (req, res, next) => {
  try {
    const { data, error } = buildPayload(req.body);
    const refs = await loadRefs(req, { includeLocationId: req.body?.locationId });

    if (error) return res.render("reagents/form", { item: null, error, ...refs });

    const item = await svc.create({ ...data, createdBy: req.user.id }, req.user);
    await logAudit(req.user.id, "reagent", item.id, "CREATE", data);
    res.redirect(`/reagents/${item.id}`);
  } catch (err) { next(err); }
});

// ── GET /reagents/export ──────────────────────────────────

router.get("/export", async (req, res, next) => {
  try {
    const { format = "xlsx", ...filters } = req.query;
    const items = await svc.findAllRaw(filters, req.user);

    if (format === "csv") {
      const csv = exportToCsv(items, "reagent");
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="reagents-${Date.now()}.csv"`);
      return res.send(csv);
    }

    const buf = await exportToXlsx(items, "reagent");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="reagents-${Date.now()}.xlsx"`);
    res.send(buf);
  } catch (err) { next(err); }
});

// ── GET /reagents/template ────────────────────────────────

router.get("/template", async (_req, res, next) => {
  try {
    const buf = await exportTemplate("reagent");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="reagents-template.xlsx"`);
    res.send(buf);
  } catch (err) { next(err); }
});

// ── POST /reagents/import ─────────────────────────────────

router.post("/import", upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) return res.redirect("/reagents?importError=nofile");
    const workspaceId = resolveCreateWorkspaceId({}, req.user);
    const result = await importReagents(req.file.path, req.user.id, workspaceId);
    invalidateUnitsCache();
    await logAudit(req.user.id, "reagent", 0, "IMPORT", { created: result.created });
    res.redirect(`/reagents?imported=${result.created}&importErrors=${result.errors.length}`);
  } catch (err) { next(err); }
});

// ── GET /reagents/:id ─────────────────────────────────────

router.get("/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const [item, rawAttachments, pathMap] = await Promise.all([
      svc.findById(id, req.user),
      prisma.attachment.findMany({ where: { entityType: "reagent", entityId: id }, orderBy: { uploadedAt: "desc" } }),
      locationSvc.getPathMap(req.lang || "ru"),
    ]);
    const attachments = rawAttachments.map((att) => ({ ...att, filename: normalizeFilename(att.filename) }));
    if (!item) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    const locationPath = item.locationId ? pathMap.get(item.locationId) || null : null;
    res.render("reagents/show", { item, attachments, locationPath });
  } catch (err) { next(err); }
});

// ── GET /reagents/:id/edit ────────────────────────────────

router.get("/:id/edit", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const [item, refs] = await Promise.all([
      svc.findById(id, req.user),
      loadRefs(req, { includeLocationId: null }),
    ]);
    if (!item) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    assertEditAccess(item, req.user);
    const refsWithLocation = item.locationId
      ? { ...refs, locations: await locationSvc.getSelectableOptions(req.user, req.lang || "ru", { includeIds: [item.locationId] }) }
      : refs;
    res.render("reagents/form", { item, error: null, ...refsWithLocation });
  } catch (err) { next(err); }
});

// ── POST /reagents/:id ────────────────────────────────────

router.post("/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const before = await svc.findById(id, req.user);
    if (!before) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    assertEditAccess(before, req.user);

    const { data, error } = buildPayload(req.body);
    const refs = await loadRefs(req, { includeLocationId: req.body?.locationId || before.locationId });

    if (error) {
      return res.render("reagents/form", { item: before, error, ...refs });
    }

    const item = await svc.update(id, data, req.user);
    await logAudit(req.user.id, "reagent", id, "UPDATE", { before, after: data });
    res.redirect(`/reagents/${item.id}`);
  } catch (err) { next(err); }
});

// ── POST /reagents/:id/delete ─────────────────────────────

router.post("/:id/delete", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    await svc.softDelete(id, req.user);
    await logAudit(req.user.id, "reagent", id, "DELETE", null);
    res.redirect("/reagents");
  } catch (err) { next(err); }
});

// ── POST /reagents/:id/attachments ────────────────────────

router.post("/:id/attachments", upload.single("file"), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    if (!req.file) return res.redirect(`/reagents/${id}`);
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
        filename:   req.file.originalname,
        filepath:   req.file.filename,
        mimeType:   req.file.mimetype,
        entityType: "reagent",
        entityId:   id,
        uploadedBy: req.user.id,
      },
    });
    await logAudit(req.user.id, "reagent", id, "ATTACH", { filename: req.file.originalname });
    res.redirect(`/reagents/${id}`);
  } catch (err) { next(err); }
});

// ── POST /reagents/:id/attachments/:aId/delete ────────────

router.post("/:id/attachments/:aId/delete", async (req, res, next) => {
  try {
    const id  = parseInt(req.params.id);
    const aId = parseInt(req.params.aId);
    const item = await svc.findById(id, req.user);
    if (!item) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    assertEditAccess(item, req.user);

    const att = await prisma.attachment.findFirst({
      where: { id: aId, entityType: "reagent", entityId: id },
    });
    if (att) {
      const { uploadDir } = require("../utils/upload");
      fs.unlink(path.join(uploadDir, att.filepath), () => {});
      await prisma.attachment.delete({ where: { id: aId } });
      await logAudit(req.user.id, "reagent", id, "DETACH", { filename: att.filename });
    }
    res.redirect(`/reagents/${id}`);
  } catch (err) { next(err); }
});

module.exports = router;
