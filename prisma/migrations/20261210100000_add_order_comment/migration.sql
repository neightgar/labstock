-- Free-form note shown in the order card and the order list
ALTER TABLE "order_items" ADD COLUMN "comment" TEXT;
