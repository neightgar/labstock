# AGENT.md

## Project Overview

Lab inventory database (WebUI) for the Molecular Radiobiology Sector, LRB JINR.
Self-hosted on Synology NAS via Docker. Based on the architecture of home-apothecary.

## Working Environment

```
~/Projects/home-apothecary/   ← reference project, read-only, DO NOT MODIFY
~/Projects/LabStock/            ← this project
```

## Priorities

1. Simplicity over abstraction
2. Readability over cleverness
3. Minimal dependencies
4. Docker-first design

## Tech Stack

* Node.js 22 LTS (Express 4) — Docker base image; locally Node.js 20+ is enough
* SQLite (file-based, WAL mode)
* Prisma ORM
* EJS (server-rendered web UI)
* Quill (rich-text editor for protocols, loaded from CDN)
* bcrypt + express-session (authentication)
* multer (file uploads)
* exceljs (XLSX/CSV export/import)
* cookie-parser (for i18n language persistence)
* node-cron (backups, notifications)
* Origin/Referer CSRF check for state-changing browser requests

## Architecture Rules

* Layered structure: routes → services → models
* No unnecessary design patterns
* No microservices
* Web UI: EJS + vanilla JS, no frontend frameworks (React, Vue, etc.)
* No TypeScript
* Async route handlers are registered through `createRouter()` (`src/utils/router.js`) — Express 4 does not forward rejected promises, a bare `express.Router()` leaves failing requests hanging

## Database Rules

* Use SQLite only, with WAL mode enabled
* Store DB in `/app/data/labstock.db`
* Use Prisma for all DB operations (no raw SQL except FTS5 and PRAGMA)
* All main tables include `deleted_at` for soft delete — always filter with `WHERE deleted_at IS NULL`
* All CUD operations must write to AuditLog
* Backups are consistent snapshots via `better-sqlite3 .backup()` (never `fs.copyFile` of the main `.db` while `-wal` is in use); the DB path is resolved like Prisma does (`prisma/`-relative for relative `DATABASE_URL`)

## Reuse Rules (from home-apothecary)

Before writing a file from scratch, check if an analog exists in `~/Projects/home-apothecary/`.

**Copy as-is:**
* `src/i18n.js` → `src/i18n.js` (i18n middleware, universal)
* `src/services/telegram.js` → `src/services/telegram.js` (Phase 7)
* `src/services/botI18n.js` → `src/services/botI18n.js` (Phase 7)

**Adapt (keep structure, change content):**
* `Dockerfile` — add python3/make/g++ for bcrypt, add /app/uploads and /app/backups
* `docker-compose.yml` — change image/port/env, add volumes for uploads/backups
* `package.json` — keep scripts structure, add new deps
* `src/app.js` — keep middleware chain, add session/auth/multer, replace routes
* `src/server.js` — reuse graceful shutdown pattern, add backup cron
* `src/prisma.js` → `src/utils/prisma.js` — add WAL mode pragma
* `src/services/settingsService.js` — keep .env read/write, extend keys
* `src/jobs/checkMedications.js` → `src/jobs/checkInventory.js` + `backupDb.js`

**Use as reference (patterns, not code):**
* `src/services/medicationService.js` — CRUD pattern, extend with soft delete/pagination/filters/audit
* `src/services/telegramBot.js` — polling/connectivity/graceful start-stop
* `src/routes/medicationRoutes.js` — `buildPayload` validation pattern, REST structure
* `src/routes/web.js` — route → service → render EJS pattern
* `views/index.ejs` — JSON initial data in `<script>`, i18n injection, sidebar nav, modal
* `public/styles.css` — CSS tokens/reset/app shell (change color theme to neutral/professional)
* `public/script.js` — client-side state/render/API helpers (split into modules)

## Mandatory Patterns (from home-apothecary)

* **i18n**: `t(lang, key, params)` via middleware, cookie-based language switch
* **Server startup**: graceful shutdown with SIGINT/SIGTERM
* **CRUD service**: `findMany` → `create` → `update` → `delete` via Prisma
* **Payload validation**: `buildPayload(body, { partial })` in routes
* **Client-side state**: JSON initial data in `<script>`, render loop, API helpers
* **Settings**: read/write .env via settingsService

## Internationalization (i18n)

* All UI strings stored in `src/locales/*.json` (ru.json, en.json)
* `src/i18n.js` provides middleware setting `req.lang` from cookie
* EJS templates use `<%= t('key') %>` for translations
* JavaScript frontend reads i18n strings from `<script id="i18n-strings">` tag
* Language switched via header buttons, saved in cookie (`lang`)
* Bot uses `src/services/botI18n.js` with `bt(lang, key)` function

## File Structure

* views/ split into layouts/, partials/, and per-entity folders (not one giant index.ejs)
* public/js/ split into modules per feature (not one script.js)
* src/jobs/ for all cron tasks
* src/middleware/ for auth, i18n, audit, CSRF and view locals
* src/utils/ for Prisma client, FTS5 setup, async router wrapper, uploads, unit conversion

## Domain Notes (orders)

* `OrderItem.status` is `ACTIVE` or `RECEIVED`; only active orders count as “to order” (dashboard, Telegram `/orders`, overdue notifications)
* “Received” keeps the record in the database; “Delete” removes it permanently (with its attachments)
* Pressing «Заказать» in a received order creates a new `ACTIVE` order instead of editing history
* Invoice PDFs are stored in `/uploads` and linked through `Attachment` (`entityType = "order_item"`); the same file name is stored once and shared between orders — a file is unlinked only when no record references it

## Updates

* `src/services/updates.js` compares the GHCR image digest and the newest git tag with `package.json` version; results live in the `settings` table (`LATEST_IMAGE_DIGEST`, `LATEST_VERSION`, `LAST_UPDATE_CHECK`, `UPDATE_AVAILABLE`, `LAST_UPDATE_ERROR`). Set `GITHUB_TOKEN` to avoid the anonymous 60 req/hour limit.
* `src/jobs/checkUpdates.js` runs the check on startup and by cron (`UPDATE_CHECK_INTERVAL`, default `0 6 * * *`)
* Admins see the state in `/admin` (block “Updates”) and can force a check via `POST /admin/check-updates`
* The app never updates the container itself — it has no Docker socket; updates are `docker compose pull && docker compose up -d`, Container Manager or Watchtower
* Bump `version` in `package.json` when tagging a release (`vX.Y.Z`), otherwise the version check cannot compare correctly

## Telegram Bot Notes

* Account linking uses a one-time 8-character code from the web profile (`telegramLinkCode` + 15 min TTL). `/link CODE` consumes it; `/unlink` or the admin panel clears `telegramChatId`. Never link by username alone — that allowed account takeover.
* `BOT_TOKEN`, `BOT_ACTIVE`, `BOT_NOTIFY_CRON` and `BOT_LAST_UPDATE_ID` live in the `settings` table; the polling offset is persisted so a restart does not replay old messages.
* The daily digest cron is configurable in `/admin` (default `0 9 * * *`); the job also sends overdue-delivery reminders and respects per-user `notifyLowStock` / `notifyExpiring` / `notifyOrders` plus quiet hours (`notifyQuietFrom`/`notifyQuietTo`, window may cross midnight).
* `sendTelegramMessage` splits messages longer than 4000 characters (Telegram rejects >4096) and is the only place that talks to `sendMessage`.
* Deep links in messages require `APP_URL` and are built in `src/utils/appUrl.js`.
* Audit actions: `TELEGRAM_LINK`, `TELEGRAM_UNLINK`, `BOT_TEST_MESSAGE`, `BOT_RESTART`; `/edit` writes `UPDATE` for `reagent` or `consumable`.
* `/edit` handles both reagents (float quantity) and consumables (integer quantity, rounded).

## Error Handling

* Centralized middleware for Express errors — honours `err.status`, renders 403/404/500 pages and returns JSON for `/api/*`
* No unhandled promise rejections — async route handlers are wrapped by `createRouter()`
* Frontend validates API responses before mutating state

## Docker Rules

* Must run both locally without Docker and inside Docker without code changes
* Base image is Node.js 22 LTS (`ARG NODE_VERSION` in the Dockerfile allows an override)
* Data persists via volumes: /app/data, /app/uploads, /app/backups
* No hardcoded secrets — use `.env` or Portainer env vars
* Synology NAS paths: `/volume1/docker/labstock/`

## Security Rules

* Session cookies: httpOnly, SameSite (default `lax`), Secure via `SESSION_COOKIE_SECURE` (`auto` follows the proxy scheme)
* CSRF: same-origin Origin/Referer check for POST/PUT/PATCH/DELETE (`src/middleware/csrf.js`); `/api/*` is exempt and relies on the API key
* REST API: `X-API-Key` header (per-user key generated in `/profile`) or an active browser session
* Workspace isolation lives in services (`wsWhere` / `assertAccess`) and applies to trash restore/force-delete too
* Every CUD operation (inventory, orders, protocols, users, workspaces, reference tables) writes to AuditLog

## What NOT to Do

* Do not modify files in `~/Projects/home-apothecary/`
* Do not use PostgreSQL
* Do not add frontend frameworks (React, Vue, etc.)
* Do not use TypeScript
* Do not register async handlers with a bare `express.Router()` — use `createRouter()`
* Do not overengineer — if home-apothecary does it simply, keep it simple
* Tests are not required at this stage

## Definition of Done

* Feature works via Web UI
* Works in Docker
* Does not break existing functionality
* UI strings are translated (both RU and EN)
* Soft delete and audit log are implemented for all CRUD
* Async handlers are registered via `createRouter()`, workspace access is checked in services
* All files referenced in PROJECT_PLAN.md reuse map are checked before writing from scratch
