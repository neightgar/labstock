-- Reagent batches by expiry date
CREATE TABLE "reagent_batches" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "reagent_id" INTEGER NOT NULL,
    "quantity" REAL NOT NULL,
    "expiry_date" DATETIME,
    "received_date" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "reagent_batches_reagent_id_fkey" FOREIGN KEY ("reagent_id") REFERENCES "reagents" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "reagent_batches_reagent_id_idx" ON "reagent_batches"("reagent_id");

-- Move existing reagent stock into a single batch (when there is anything to move).
INSERT INTO "reagent_batches" ("reagent_id", "quantity", "expiry_date", "received_date", "created_at", "updated_at")
SELECT "id", "quantity", "expiry_date", "received_date", "created_at", "updated_at"
FROM "reagents"
WHERE "quantity" > 0 OR "expiry_date" IS NOT NULL OR "received_date" IS NOT NULL;

-- Cell culture bank
CREATE TABLE "cell_cultures" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "location_id" INTEGER NOT NULL,
    "cell" TEXT NOT NULL,
    "culture" TEXT NOT NULL,
    "supplied_at" DATETIME,
    "frozen_at" DATETIME NOT NULL,
    "passage" TEXT NOT NULL,
    "sample_count" INTEGER,
    "deleted_at" DATETIME,
    "created_by" INTEGER NOT NULL,
    "workspace_id" INTEGER NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cell_cultures_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "locations" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "cell_cultures_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "cell_cultures_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "cell_cultures_location_id_idx" ON "cell_cultures"("location_id");
CREATE INDEX "cell_cultures_workspace_id_idx" ON "cell_cultures"("workspace_id");
