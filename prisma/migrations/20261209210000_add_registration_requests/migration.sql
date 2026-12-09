-- Registration requests created from the Telegram bot (/join) and approved by an admin
CREATE TABLE "registration_requests" (
    "id"                     INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "telegram_chat_id"       TEXT    NOT NULL,
    "telegram_username"      TEXT,
    "username"               TEXT    NOT NULL,
    "display_name"           TEXT    NOT NULL,
    "email"                  TEXT    NOT NULL,
    "language"               TEXT    NOT NULL DEFAULT 'ru',
    "status"                 TEXT    NOT NULL DEFAULT 'EMAIL_PENDING',
    "email_code_hash"        TEXT,
    "email_code_expires_at"  DATETIME,
    "email_attempts"         INTEGER NOT NULL DEFAULT 0,
    "verified_at"            DATETIME,
    "decided_at"             DATETIME,
    "decided_by"             INTEGER,
    "reject_reason"          TEXT,
    "created_at"             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "registration_requests_status_idx" ON "registration_requests"("status");
CREATE INDEX "registration_requests_telegram_chat_id_idx" ON "registration_requests"("telegram_chat_id");
