-- Remove consumables, equipment and item types together with their FTS objects
DROP TRIGGER IF EXISTS "consumables_fts_insert";
DROP TRIGGER IF EXISTS "consumables_fts_delete";
DROP TRIGGER IF EXISTS "consumables_fts_update";
DROP TRIGGER IF EXISTS "equipment_fts_insert";
DROP TRIGGER IF EXISTS "equipment_fts_delete";
DROP TRIGGER IF EXISTS "equipment_fts_update";
DROP TABLE IF EXISTS "consumables_fts";
DROP TABLE IF EXISTS "equipment_fts";
DROP TABLE IF EXISTS "consumables";
DROP TABLE IF EXISTS "equipment";
DROP TABLE IF EXISTS "item_types";

-- Materials of these legacy types cannot be referenced anymore.
DELETE FROM "protocol_items" WHERE "entity_type" IN ('consumable', 'equipment');
DELETE FROM "attachments" WHERE "entity_type" IN ('consumable', 'equipment');
