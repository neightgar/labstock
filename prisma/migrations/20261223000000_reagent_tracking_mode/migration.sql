-- Reagent accounting mode: content (mass/volume) or package
ALTER TABLE "reagents" ADD COLUMN "tracking_mode" TEXT NOT NULL DEFAULT 'CONTENT';
ALTER TABLE "reagents" ADD COLUMN "package_unit" TEXT;

-- Infer the mode for existing reagents from their accounting unit
UPDATE "reagents"
SET "tracking_mode" = 'PACKAGE'
WHERE LOWER(TRIM("unit")) NOT IN ('кг', 'г', 'мг', 'мкг', 'л', 'мл', 'мкл');

UPDATE "reagents"
SET "package_unit" = "unit"
WHERE "tracking_mode" = 'PACKAGE' AND "package_unit" IS NULL;

-- Common container units for the package/card UI and Telegram editing
INSERT OR IGNORE INTO "units" ("code", "name_ru", "name_en", "sort_order") VALUES
  ('банка',   'банка',   'jar', 120),
  ('коробка', 'коробка', 'box', 130);
