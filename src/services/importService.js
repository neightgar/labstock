const ExcelJS = require("exceljs");
const fs = require("fs");
const prisma = require("../utils/prisma");
const { isContentUnit, inferTrackingMode } = require("../utils/unitConverter");

function toDate(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
}

function toFloat(val) {
  const n = parseFloat(val);
  return isNaN(n) ? null : n;
}

async function findOrCreateSupplier(name) {
  if (!name) return null;
  const n = String(name).trim();
  if (!n) return null;
  const existing = await prisma.supplier.findFirst({ where: { name: { equals: n } } });
  if (existing) return existing.id;
  const created = await prisma.supplier.create({ data: { name: n } });
  return created.id;
}

async function findOrCreateManufacturer(name) {
  if (!name) return null;
  const n = String(name).trim();
  if (!n) return null;
  const existing = await prisma.manufacturer.findFirst({ where: { name: { equals: n } } });
  if (existing) return existing.id;
  const created = await prisma.manufacturer.create({ data: { name: n } });
  return created.id;
}

async function findOrCreateLocation(nameRu) {
  if (!nameRu) return null;
  const n = String(nameRu).trim();
  if (!n) return null;
  const existing = await prisma.location.findFirst({ where: { nameRu: { equals: n } } });
  if (existing) return existing.id;
  const created = await prisma.location.create({ data: { nameRu: n, nameEn: n } });
  return created.id;
}

async function findOrCreateUnit(code) {
  if (!code) return null;
  const c = String(code).trim();
  if (!c) return null;
  const existing = await prisma.unit.findUnique({ where: { code: c } });
  if (existing) return existing.code;
  await prisma.unit.create({
    data: { code: c, nameRu: c, nameEn: c, sortOrder: 1000 },
  });
  return c;
}

/**
 * Import reagents from XLSX.
 * Columns (row 1 = headers, skipped):
 * 1: Название (RU), 2: Название (EN), 3: CAS, 4: Формула,
 * 5: Производитель, 6: Кат. номер, 7: Поставщик, 8: Артикул поставщика,
 * 9: Количество, 10: Ед., 11: Мин. кол-во, 12: Место хранения,
 * 13: Срок годности, 14: Дата получения, 15: Примечания,
 * 16: Упаковка (объём/вес), 17: Ед. упаковки, 18: Упаковка (тара), 19: Режим учёта
 */
async function importReagents(filePath, userId, workspaceId = 1) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.worksheets[0];

  const imported = [];
  const errors = [];

  ws.eachRow((row, num) => {
    if (num === 1) return; // skip header
    const vals = row.values; // 1-indexed

    const nameRu = String(vals[1] || "").trim();
    const nameEn = String(vals[2] || "").trim();
    const quantity = toFloat(vals[9]);
    const unit = String(vals[10] || "").trim();

    if (!nameRu) { errors.push({ row: num, msg: "Название (RU) обязательно" }); return; }
    if (quantity === null) { errors.push({ row: num, msg: "Количество должно быть числом" }); return; }
    if (!unit) { errors.push({ row: num, msg: "Ед. измерения обязательна" }); return; }

    imported.push({
      nameRu,
      nameEn: nameEn || nameRu,
      casNumber:             String(vals[3] || "").trim() || null,
      formula:               String(vals[4] || "").trim() || null,
      _manufacturer:         String(vals[5] || "").trim() || null,
      catalogNumber:         String(vals[6] || "").trim() || null,
      _supplier:             String(vals[7] || "").trim() || null,
      supplierCatalogNumber: String(vals[8] || "").trim() || null,
      quantity,
      unit,
      minQuantity: toFloat(vals[11]),
      _location:   String(vals[12] || "").trim() || null,
      expiryDate:   toDate(vals[13]),
      receivedDate: toDate(vals[14]),
      notes:        String(vals[15] || "").trim() || null,
      packSize:     toFloat(vals[16]),
      packUnit:     String(vals[17] || "").trim() || null,
      packageUnit:  String(vals[18] || "").trim() || null,
      trackingMode: String(vals[19] || "").trim().toUpperCase() || null,
    });
  });

  let created = 0;
  for (const raw of imported) {
    const manufacturerId = await findOrCreateManufacturer(raw._manufacturer);
    const supplierId     = await findOrCreateSupplier(raw._supplier);
    const locationId     = await findOrCreateLocation(raw._location);
    const unit           = await findOrCreateUnit(raw.unit);
    const packUnit       = await findOrCreateUnit(raw.packUnit);
    let trackingMode = raw.trackingMode;
    if (!["CONTENT", "PACKAGE"].includes(trackingMode) ||
        (trackingMode === "CONTENT" && !isContentUnit(unit)) ||
        (trackingMode === "PACKAGE" && isContentUnit(unit))) {
      trackingMode = inferTrackingMode(unit);
    }
    const packageUnit = trackingMode === "PACKAGE"
      ? unit
      : (raw.packageUnit && !isContentUnit(raw.packageUnit) ? await findOrCreateUnit(raw.packageUnit) : null);
    await prisma.reagent.create({
      data: {
        nameRu: raw.nameRu,
        nameEn: raw.nameEn,
        casNumber: raw.casNumber,
        formula: raw.formula,
        manufacturerId,
        catalogNumber: raw.catalogNumber,
        supplierId,
        supplierCatalogNumber: raw.supplierCatalogNumber,
        quantity: raw.quantity,
        unit,
        trackingMode,
        packageUnit,
        packSize: raw.packSize,
        packUnit,
        minQuantity: raw.minQuantity,
        locationId,
        expiryDate: raw.expiryDate,
        receivedDate: raw.receivedDate,
        notes: raw.notes,
        createdBy: userId,
        workspaceId,
        batches: {
          create: [{
            quantity: raw.quantity,
            expiryDate: raw.expiryDate,
            receivedDate: raw.receivedDate,
          }],
        },
      },
    });
    created++;
  }

  fs.unlink(filePath, () => {});
  return { created, errors };
}

module.exports = { importReagents, findOrCreateSupplier };
