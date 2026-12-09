-- Per-user Telegram notification preferences and quiet hours
ALTER TABLE "users" ADD COLUMN "notify_low_stock" BOOLEAN NOT NULL DEFAULT 1;
ALTER TABLE "users" ADD COLUMN "notify_expiring"  BOOLEAN NOT NULL DEFAULT 1;
ALTER TABLE "users" ADD COLUMN "notify_orders"    BOOLEAN NOT NULL DEFAULT 1;
ALTER TABLE "users" ADD COLUMN "notify_quiet_from" INTEGER;
ALTER TABLE "users" ADD COLUMN "notify_quiet_to"   INTEGER;
