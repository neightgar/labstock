-- Units dictionary and consumer-package reference fields
CREATE TABLE "units" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "code" TEXT NOT NULL,
    "name_ru" TEXT NOT NULL,
    "name_en" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX "units_code_key" ON "units"("code");

ALTER TABLE "reagents" ADD COLUMN "pack_size" REAL;
ALTER TABLE "reagents" ADD COLUMN "pack_unit" TEXT;
ALTER TABLE "consumables" ADD COLUMN "pack_size" REAL;
ALTER TABLE "consumables" ADD COLUMN "pack_unit" TEXT;

-- Common units. `code` is the short value stored in reagent/consumable/order unit fields.
INSERT OR IGNORE INTO "units" ("code", "name_ru", "name_en", "sort_order") VALUES
  ('кг',  'килограмм',      'kilogram',      10),
  ('г',   'грамм',          'gram',          20),
  ('мг',  'миллиграмм',     'milligram',     30),
  ('мкг', 'микрограмм',     'microgram',     40),
  ('л',   'литр',           'liter',         50),
  ('мл',  'миллилитр',      'milliliter',    60),
  ('мкл', 'микролитр',      'microliter',    70),
  ('шт',  'штука',          'piece',         80),
  ('уп',  'упаковка',       'pack',          90),
  ('фл',  'флакон',         'bottle',       100),
  ('амп', 'ампула',         'ampoule',      110);

-- Keep any custom units already used in the database selectable after migration.
INSERT OR IGNORE INTO "units" ("code", "name_ru", "name_en", "sort_order")
  SELECT DISTINCT TRIM("unit"), TRIM("unit"), TRIM("unit"), 1000
  FROM "reagents"
  WHERE "unit" IS NOT NULL AND TRIM("unit") <> '';

INSERT OR IGNORE INTO "units" ("code", "name_ru", "name_en", "sort_order")
  SELECT DISTINCT TRIM("unit"), TRIM("unit"), TRIM("unit"), 1000
  FROM "consumables"
  WHERE "unit" IS NOT NULL AND TRIM("unit") <> '';

INSERT OR IGNORE INTO "units" ("code", "name_ru", "name_en", "sort_order")
  SELECT DISTINCT TRIM("unit"), TRIM("unit"), TRIM("unit"), 1000
  FROM "order_items"
  WHERE "unit" IS NOT NULL AND TRIM("unit") <> '';
