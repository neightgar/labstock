-- Hierarchical storage locations (building → room → storage place)
ALTER TABLE "locations" ADD COLUMN "code" TEXT;
ALTER TABLE "locations" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'OTHER';
ALTER TABLE "locations" ADD COLUMN "parent_id" INTEGER REFERENCES "locations" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "locations" ADD COLUMN "workspace_id" INTEGER REFERENCES "workspaces" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "locations" ADD COLUMN "address" TEXT;
ALTER TABLE "locations" ADD COLUMN "notes" TEXT;
ALTER TABLE "locations" ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "locations" ADD COLUMN "sort_order" INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX "locations_code_key" ON "locations"("code");
CREATE INDEX "locations_parent_id_idx" ON "locations"("parent_id");
CREATE INDEX "locations_workspace_id_idx" ON "locations"("workspace_id");
