-- Order items: invoice number for the order card and ACTIVE/RECEIVED status
ALTER TABLE "order_items" ADD COLUMN "invoice_number" TEXT;
ALTER TABLE "order_items" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'ACTIVE';

CREATE INDEX "order_items_status_idx" ON "order_items"("status");
