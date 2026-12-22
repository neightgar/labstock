const ExcelJS = require("exceljs");

async function exportToXlsx(items) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Order");

  ws.columns = [
    { header: "№",                        key: "n",                     width: 5  },
    { header: "Название",                  key: "name",                  width: 32 },
    { header: "Кол-во",                   key: "quantity",              width: 10 },
    { header: "Упаковка / ед. заказа",   key: "unit",                  width: 16 },
    { header: "Производитель",            key: "manufacturer",          width: 22 },
    { header: "Каталожный номер",         key: "catalogNumber",         width: 18 },
    { header: "Поставщик",               key: "supplier",              width: 22 },
    { header: "Кат. номер поставщика",   key: "supplierCatalogNumber", width: 22 },
    { header: "Счет",                     key: "invoiceNumber",         width: 16 },
    { header: "Статус",                   key: "status",                width: 12 },
    { header: "Дата поставки",            key: "deliveryDate",          width: 16 },
    { header: "Комментарий",              key: "comment",               width: 40 },
  ];

  const headerRow = ws.getRow(1);
  headerRow.font = { bold: true };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FFF0F0F0" },
  };
  headerRow.commit();

  items.forEach((item, i) => {
    const name =
      item.nameRu +
      (item.nameEn && item.nameEn !== item.nameRu ? ` / ${item.nameEn}` : "");
    ws.addRow({
      n:                     i + 1,
      name,
      quantity:              item.quantity,
      unit:                  item.unit || "",
      manufacturer:          item.manufacturer          || "",
      catalogNumber:         item.catalogNumber         || "",
      supplier:              item.supplier              || "",
      supplierCatalogNumber: item.supplierCatalogNumber || "",
      invoiceNumber:         item.invoiceNumber         || "",
      status:                item.status === "RECEIVED" ? "Получен" : "Актуальный",
      deliveryDate:          item.deliveryDate ? new Date(item.deliveryDate).toISOString().slice(0, 10) : "",
      comment:               item.comment || "",
    });
  });

  return wb.xlsx.writeBuffer();
}

module.exports = { exportToXlsx };
