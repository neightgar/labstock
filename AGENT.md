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
* nodemailer (SMTP: registration confirmation codes and credential e-mails)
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
* `OrderItem.comment` is a free-form note (max 2000 chars) edited in the order card; it is shown truncated under the name in the list, in the Telegram `/orders` output and in the XLSX export
* `OrderItem.quantity` is a positive integer: enforced in the order card (`step=1` + JS check), web routes, API v1 (`type: integer`) and the Telegram order wizard
* `OrderItem.unit` is optional and stores a free-form package/order unit (usually a `Unit.code` selected in the order card, or `""`). Orders created from a reagent/consumable auto-fill it from the linked item in `orderService.create()` when omitted; web routes, API v1 and the Telegram wizard accept an empty unit
* Uploaded attachments normalize Cyrillic filenames with `normalizeFilename()` (`src/utils/upload.js`), because Busboy decodes multipart names as latin1; existing mojibake names are normalized on read

## Units & Packaging

* `Unit` is the measurement units dictionary (`src/services/unitService.js`): `code` is the unique short symbol stored in `Reagent.unit`, `OrderItem.unit`, `Reagent.packUnit` and `Reagent.packageUnit`; `nameRu`, `nameEn` and `sortOrder` are for display. Units are seeded by migration (including `банка`, `коробка`), and unknown units from XLSX imports are added automatically.
* Reagents have an explicit accounting mode `Reagent.trackingMode`: `CONTENT` (mass/volume: `unit` is `г/мг/мл/л…`, edits subtract content) or `PACKAGE` (packages: `unit` is `фл/банка/уп/шт…`, edits subtract whole packages). Existing rows were inferred from `unit` in migration `20261223000000_reagent_tracking_mode`; `packageUnit` stores the container label (in `PACKAGE` mode it equals `unit`).
* Optional `packSize` + `packUnit` describe content in one package (“500 мл в одном флаконе”). They are used for display equivalents: in `CONTENT` mode cards show the approximate package count, in `PACKAGE` mode the equivalent content; stock quantity/minimum/low-stock notifications remain in the accounting `unit` (`quantity <= minQuantity`). Editing a `PACKAGE` reagent requires its accounting unit; editing a `CONTENT` reagent uses the unit converter.
* Units are managed at `/references/units` and via `/api/v1/units`; renaming `code` cascades to stored `unit`/`packUnit`/`packageUnit` values in a transaction, and deletion is blocked while the unit is referenced.
* Reference sections have separate pages: `/references/locations`, `/references/manufacturers`, `/references/suppliers`, `/references/item-types`, `/references/units`. `/references` is a landing page with clickable cards; the sidebar “Warehouse references” item toggles an expandable submenu (`referenceSection` view local marks the active subsection).
* XLSX reagent export/import appends `Упаковка`, `Ед. упаковки`, `Упаковка (тара)` and `Режим учёта` after the existing reagent columns (positions 17–20); older files without the last two columns are imported with the mode inferred from `unit`.

## Reagent Batches, Cell Cultures & UI Language

* Reagent stock lives in `ReagentBatch` rows (`quantity`, `expiryDate`, `receivedDate`). `Reagent.quantity`/`expiryDate`/`receivedDate` are summary fields recalculated by `src/services/reagentService.js` (total = sum of batches, expiry = earliest active expiry, received = latest received date). The reagent form edits batch rows (button “+” adds a row) and shows the computed total; API v1 accepts `batches` (legacy `quantity` still creates one batch).
* Telegram search is case-insensitive in JS (`toLocaleLowerCase`, including Cyrillic), searches both `Reagent` (RU/EN name, CAS, formula, notes) and `CellCulture` (culture, cell, passage), and shows a reagent as `Name: qty unit (workspace)` and a culture line under “Банк клеточных культур” with culture, cell, passage, freeze date and workspace; when a reagent has multiple expiry dates it adds a “different expiry dates” warning. Telegram `/edit` decreases the chosen batch (asks which batch when several exist) and recalculates the total; it respects `trackingMode` (package mode accepts only the accounting package unit, content mode uses `unitConverter`). Search and edit results no longer label items as “реактив”; in `/edit`, administrators see reagents from all workspaces and each candidate/current-state shows `(workspace)`, while regular users see only reagents from their member workspaces (`wsBotWhere` by `workspaceMembers`) without the workspace suffix.
* Consumables, equipment and item types were removed from the database and code (tables `consumables`, `equipment`, `item_types` and their FTS objects dropped; routes, API v1 endpoints, views, services, bot commands and imports removed). Protocol creation no longer has the materials block; legacy `ProtocolItem` reagent rows stay visible on protocol show/PDF only.
* Cell Culture Bank: `CellCulture` (`src/services/cellCultureService.js`, `/cell-cultures`, views `views/cell-cultures/*`) with required `locationId`, `cell`, `culture`, `frozenAt`, `passage`; optional `suppliedAt`, `sampleCount`; workspace-scoped CRUD/soft delete/audit.
* When the UI language is English, `nameEn`/`titleEn` are the primary displayed names (lists, cards, search, orders, protocols) and Russian names are secondary; the reverse applies for Russian.

## Updates

* `src/services/updates.js` compares the GHCR image digest and the newest git tag with `package.json` version; results live in the `settings` table (`LATEST_IMAGE_DIGEST`, `LATEST_VERSION`, `LAST_UPDATE_CHECK`, `UPDATE_AVAILABLE`, `LAST_UPDATE_ERROR`). Set `GITHUB_TOKEN` to avoid the anonymous 60 req/hour limit.
* `src/jobs/checkUpdates.js` runs the check on startup and by cron (`UPDATE_CHECK_INTERVAL`, default `0 6 * * *`)
* Admins see the state in `/admin` (block “Updates”) and can force a check via `POST /admin/check-updates`
* The app never updates the container itself — it has no Docker socket; updates are `docker compose pull && docker compose up -d`, Container Manager or Watchtower
* Bump `version` in `package.json` when tagging a release (`vX.Y.Z`), otherwise the version check cannot compare correctly

## Telegram Bot Notes

* Account linking uses a one-time 8-character code from the web profile (`telegramLinkCode` + 15 min TTL). `/link CODE` consumes it; `/unlink` or the admin panel clears `telegramChatId`. An administrator-created account can also be linked with `/join` → username → web password (bcrypt compare, max 5 attempts, `source: "telegram_bot_password"`); never link by username alone — that allowed account takeover.
* `BOT_TOKEN`, `BOT_ACTIVE`, `BOT_NOTIFY_CRON` and `BOT_LAST_UPDATE_ID` live in the `settings` table; the polling offset is persisted so a restart does not replay old messages.
* The daily digest cron is configurable in `/admin` (default `0 9 * * *`); the job also sends overdue-delivery reminders and respects per-user `notifyLowStock` / `notifyExpiring` / `notifyOrders` plus quiet hours (`notifyQuietFrom`/`notifyQuietTo`, window may cross midnight).
* Notifications are opt-in on both sides: `BOT_NOTIFY_ENABLED` (admin checkbox “Send scheduled notifications”) switches the whole job off — `startInventoryCheckJob()` does not even schedule it — and every user has `notifyBot` (default `false`, profile checkbox), so `checkInventory` / `checkOverdueOrders` skip everyone who did not opt in.
* `sendTelegramMessage` splits messages longer than 4000 characters (Telegram rejects >4096) and is the only place that talks to `sendMessage`.
* Deep links in messages require `APP_URL` and are built in `src/utils/appUrl.js`.
* Audit actions: `TELEGRAM_LINK`, `TELEGRAM_UNLINK`, `BOT_TEST_MESSAGE`, `BOT_RESTART`; `/edit` writes `UPDATE` for `reagent`; adding a cell culture writes `CREATE` for `cell_culture`.
* `/edit` edits reagent batches (float quantity). The “➕ Добавить” keyboard offers “🧪 Реактив” and “🧫 Культура клеток”; the cell-culture wizard asks culture, cell/position, passage, freeze date, optional supply date/sample count and storage location, then creates a `CellCulture` via `cellCultureService`. For regular users the cell-culture workspace is selected automatically (no workspace question): from their `workspaceMembers` (preferring the selected location’s workspace when it is one of their memberships, otherwise the first membership). Administrators choose the workspace from the numbered workspace list (auto-selected only when there is a single workspace). After adding a reagent the bot appends a hint that the card is filled in preliminarily and the web version is needed for full completion.
* The bot is operated with a reply-keyboard menu (`telegramBot.js`): labels are localized and mapped back to actions by `menuAction()`. Default keyboard = Search, Add, Edit, Orders, Summary, Help, Hide menu; administrators get Users. An unlinked chat sees only `/join`. The keyboard uses `resize_keyboard` only (no `is_persistent`), so Telegram's native toggle icon expands/collapses it; “Hide menu” sends `remove_keyboard`, and `/menu` restores the keyboard.
* Command lists are published per chat in `src/services/botCommands.js` only when `BOT_COMMAND_MENU=true`; by default the same module clears command lists and resets the menu button, so the blue “Меню” does not duplicate the reply keyboard. Telegram's reply-keyboard toggle icon is client-side and cannot be controlled by the bot.
* Wizard state lives in `menuStates` (10 min TTL); `/cancel` closes it. Admins create employees from the bot with a generated password (shown once) and delete users — workspace memberships are removed first, because they block the user FK.
* Bot user/inventory actions write AuditLog with `source: "telegram_bot"`.
* The bot menu button (the icon next to the message field) is configured with `setChatMenuButton({ type: "commands" })` — `syncAllCommands()` sets the default and per-chat buttons, `syncChatCommands()` refreshes the chat one. Telegram cannot run a hidden command from that button, so it opens the native command list where “Меню” (`/menu`) leads to the button panel.

## Self-Registration (Telegram)

* Flow: `/join` in the bot → username → if the login already exists (created by an administrator) ask for the web password and link Telegram; otherwise → display name → work e-mail (prompts show the allowed `REG_EMAIL_DOMAINS`) → 6-digit code by e-mail → workspace choice: a number from the list creates the account immediately, any other text is a **request for a new workspace** (`RegistrationRequest.requestedWorkspace`) that an administrator creates and approves in `/admin`
* Existing-account linking via `/join` works even when `REG_ENABLED=false`; self-registration availability and SMTP are checked only after a free username is entered
* Models: `RegistrationRequest` (`src/services/registration.js`); statuses `EMAIL_PENDING` → `PENDING` (verified; waiting for the workspace choice or for an administrator) → `APPROVED` (auto after a list choice with `decidedBy = null`, or by an admin), `REJECTED` / `CANCELLED`; rows are kept for rate limiting
* `confirmCode()` only verifies the code and returns `needsWorkspace`; `completeRegistration()` assigns an existing workspace and calls `activateAccount()`; `requestWorkspace()` stores the requested name and notifies admins; `approve()` accepts `newWorkspaceName` (creates the workspace, audited as `workspace CREATE`) or `workspaceIds`, and refuses a non-admin account without a workspace (`workspace_required`)
* The admin user card has the same `notifyBot` opt-in checkbox as the profile (`POST /admin/users`, `POST /admin/users/:id/update` — an absent checkbox means off)
* Spam protection: `REG_ENABLED` switch, `REG_EMAIL_DOMAINS` allowlist (comma-separated, empty = any domain, shown in bot prompts), e-mail verification, one active request per chat, 3 codes/hour, 5 code attempts, 10-minute TTL, manual admin approval for requested workspaces
* SMTP settings (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`) live in the `settings` table and are edited in `/admin` → “Registration via Telegram”; the password is write-only (empty field keeps the stored value) and `POST /admin/registration/test` sends a test e-mail
* `src/services/mailer.js` is the only module that talks to nodemailer; `sendMail` throws when SMTP is not configured, so registration is blocked until an admin sets it up
* Approval creates the user, assigns workspaces, links `telegramChatId`, sends the password both to the bot chat and by e-mail (the UI shows it once if delivery fails) and writes audit `CREATE` with `source: "telegram_registration"`; rejection writes `REGISTRATION_REJECTED`

## Error Handling

* Centralized middleware for Express errors — honours `err.status`, renders 403/404/500 pages and returns JSON for `/api/*`
* No unhandled promise rejections — async route handlers are wrapped by `createRouter()`
* Frontend validates API responses before mutating state

## Docker Rules

* Must run both locally without Docker and inside Docker without code changes
* Base image is Node.js 22 LTS (`ARG NODE_VERSION` in the Dockerfile allows an override)
* Use `COPY --chown=node:node`; never `chown -R /app` after copying `node_modules` — overlayfs copies the whole tree into another layer and doubles the image size (~770 MB → ~400 MB)
* Data persists via volumes: /app/data, /app/uploads, /app/backups
* No hardcoded secrets — use `.env` or Portainer env vars
* Synology NAS paths: `/volume1/docker/labstock/`

## Security Rules

* Session cookies: httpOnly, SameSite (default `lax`), Secure via `SESSION_COOKIE_SECURE` (`auto` follows the proxy scheme)
* CSRF: same-origin Origin/Referer check for POST/PUT/PATCH/DELETE (`src/middleware/csrf.js`); `/api/*` is exempt and relies on the API key
* REST API: `X-API-Key` header or an active browser session. Keys are administrator-only: `POST /profile/api-key` is guarded, `apiAuth` rejects keys of non-admin accounts, and the key card is hidden in the profile of regular users
* Workspace permissions live in `src/utils/workspaceAccess.js`: read queries follow the selected workspace filter (`activeWorkspaceId`, null = all workspaces), while create/update/delete/attachments/trash mutations require membership (`memberWorkspaceIds`; admins bypass). Views hide edit controls with `canEditWorkspace()` and show a “read-only” badge on foreign records
* List sorting uses `sort`/`dir` query params and `src/utils/listSort.js`; columns with `data-sort` are sortable in reagents, consumables, equipment and orders (including relation fields such as manufacturer/location/workspace/creator)
* Storage locations (`src/services/locationService.js`) are flat records described by `building` (building/corpus), `room`, `nameRu`/`nameEn`, an auto-generated editable `code`, optional `workspaceId` (`null` = common), `notes`, `isActive` and `sortOrder`. Code format: `B<building>-<room>-<first Latin letter of nameEn>` (e.g. `B113-204-F`); the card generates it while typing and the server generates it when `code` is omitted/cleared, while a manually edited code is preserved. The card is `/references/locations/new` and `/references/locations/:id/edit`; common locations are editable by every signed-in user, workspace locations only by their members and admins. Reagent/consumable/equipment forms show labels like `Freezer (B113-204-F)` and allow active common/own locations; deleting is blocked while linked items exist, so deactivate instead. Legacy `kind`/`parentId`/`address` DB columns remain for compatibility but are not exposed or edited.
* Self-registration requires a verified e-mail and an allowed domain; when self-registration is enabled the account is created immediately after the workspace choice, otherwise an administrator approves the request (`src/services/registration.js`)
* Every CUD operation (inventory, orders, protocols, users, workspaces, reference tables) writes to AuditLog

## Git & Release Workflow

* Never run `git push` without a separate, explicit instruction from the user (e.g. “push it”, «выложи на GitHub») — edit and commit locally only
* An explicit push instruction (“запушь”, “push it”, «выложи на GitHub») also means bumping the patch version before pushing: `1.1.0 → 1.1.1`, `1.1.3 → 1.1.4` (update `version` in `package.json` and the root `version` in `package-lock.json`, commit the bump, then push). Bump major/minor only if the user explicitly asks; without a push command, do not change the version
* Keep history logical: one commit per coherent change set, conventional messages (`feat(scope): …`, `fix(scope): …`) with a short body describing the important details
* Never commit secrets or runtime data: `.env`, `data/*.db*`, `uploads/`, `backups/` are ignored — check with `git check-ignore` before committing
* Schema changes ship with their migration in the same commit; the Docker entrypoint applies pending migrations on start (`prisma migrate deploy`)
* Report the result locally (commit hash, changed files, validation) instead of pushing by default

## What NOT to Do

* Do not modify files in `~/Projects/home-apothecary/`
* Do not use PostgreSQL
* Do not add frontend frameworks (React, Vue, etc.)
* Do not use TypeScript
* Do not register async handlers with a bare `express.Router()` — use `createRouter()`
* Do not push to GitHub without an explicit instruction from the user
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
