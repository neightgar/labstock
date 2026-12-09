-- One-time codes for linking a Telegram account from the web profile
ALTER TABLE "users" ADD COLUMN "telegram_link_code" TEXT;
ALTER TABLE "users" ADD COLUMN "telegram_link_code_expires_at" DATETIME;
