-- Master switch: a user receives Telegram notifications only when this is true.
-- Existing accounts start opted out; everyone opts in from the profile page.
ALTER TABLE "users" ADD COLUMN "notify_bot" BOOLEAN NOT NULL DEFAULT false;
