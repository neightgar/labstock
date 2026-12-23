const ExcelJS = require("exceljs");
const { inferTrackingMode } = require("../utils/unitConverter");

function fmtDate(dt) {
  if (!dt) return "";
  return new Date(dt).toISOString().slice(0, 10);
}

const REAGENT_COLS = [
  "ID", "Название (RU)", "Название (EN)", "CAS", "Формула",
  "Производитель", "Кат. номер", "Поставщик", "Артикул поставщика",
  "Количество", "Ед.", "Мин. кол-во",
  "Место хранения", "Срок годности", "Дата получения", "Примечания",
  "Упаковка", "Ед. упаковки", "Упаковка (тара)", "Режим учёта",
];

function reagentRows(items) {
  return items.map((r) => [
    r.id, r.nameRu, r.nameEn, r.casNumber || "", r.formula || "",
    r.manufacturer?.name || "", r.catalogNumber || "",
    r.supplier?.name || "", r.supplierCatalogNumber || "",
    r.quantity, r.unit, r.minQuantity ?? "",
    r.location?.nameRu || "", fmtDate(r.expiryDate), fmtDate(r.receivedDate), r.notes || "",
    r.packSize ?? "", r.packUnit || "", r.packageUnit || "",
    r.trackingMode || inferTrackingMode(r.unit),
  ]);
}

async function exportToXlsx(items, entityType = "reagent") {
  const wb = new ExcelJS.Workbook();
  wb.creator = "LabStock";
  const ws = wb.addWorksheet(entityType);

  const headerRow = ws.addRow(REAGENT_COLS);
  headerRow.font = { bold: true };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FFEFF6FF" },
  };

  reagentRows(items).forEach((row) => ws.addRow(row));

  ws.columns.forEach((col, i) => {
    const maxLen = Math.max(REAGENT_COLS[i].length, 10);
    col.width = Math.min(maxLen + 4, 40);
  });

  return wb.xlsx.writeBuffer();
}

function exportToCsv(items, entityType = "reagent") {
  const rows = reagentRows(items);
  const esc = (v) => `\"${String(v ?? "").replace(/\"/g, '\"\"')}\"`;
  const lines = [REAGENT_COLS.map(esc).join(",")];
  rows.forEach((r) => lines.push(r.map(esc).join(",")));
  return "\ufeff" + lines.join("\r\n");
}

async function exportTemplate(entityType = "reagent") {
  return exportToXlsx([], entityType);
}

module.exports = { exportToXlsx, exportToCsv, exportTemplate };
