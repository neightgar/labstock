# ![LabStock](public/img/labstock.png) LabStock

**Self-hosted lab inventory management system.**

[![Build](https://github.com/neightgar/labstock/actions/workflows/docker.yml/badge.svg)](https://github.com/neightgar/labstock/actions/workflows/docker.yml)
[![Image](https://ghcr.io/neightgar/labstock:latest)](https://github.com/neightgar/labstock/pkgs/container/labstock)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

---

## Features

- **Reagents** — inventory management with expiry-date batches (total quantity = sum of batches), filters, pagination, and XLSX import/export
- **Cell Culture Bank** — sample cards with storage location, cell/position, cell culture, supply date, freeze date, passage and number of samples
- **Measurement units & packaging** — units dictionary (g, mL, pcs, bottle, jar, box…), per-reagent accounting mode: by mass/volume (e.g. subtract 10 mg from 1 g) or by packages (e.g. subtract 1 bottle), plus package content (e.g. 500 mL per bottle) for equivalent display; unit selection from the dictionary in item forms, orders and API
- **Soft delete & trash bin** — records are never permanently lost unless you choose
- **Protocols (SOP)** — rich-text editor (Quill) with version history
- **Order list** — active/received statuses, invoice number with shared PDF attachments, free-form comments, search and Excel export; the package/order unit is optional and auto-filled from the linked item
- **Workspaces** — all users can browse every workspace; editing, creating and deleting are limited to the user's member workspaces. The header selector switches between a specific workspace and all workspaces (default: the user's workspace)
- **References** — storage locations (building/corpus, room and an auto-generated code like `B113-204-F` that can be edited manually), manufacturers, suppliers, item types and measurement units; each section has its own page with clickable cards on the overview and an expandable “Warehouse references” submenu in the sidebar
- **Roles** — administrator and regular user
- **Full-text search** — global FTS5 search across all entity types
- **Sortable lists** — click column headers in Reagents, Consumables, Equipment and Orders to sort asc/desc
- **QR codes** — generate and download QR codes for equipment cards
- **Telegram Bot** — `/low`, `/expiring`, `/search`, `/orders`, daily push notifications
- **Self-registration** — bot `/join` with work e-mail verification, domain allowlist and administrator approval
- **REST API** — full CRUD API with Swagger UI at `/api/v1/docs`
- **Bilingual UI** — Russian and English, switchable per user
- **Auto-backup** — daily WAL-safe SQLite snapshots with change detection and 7-day rotation

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js 20+ (Docker image: Node.js 22) |
| Web framework | Express |
| Database | SQLite (WAL mode) |
| ORM | Prisma |
| Templates | EJS |
| Rich-text editor | Quill |
| Auth | bcrypt + express-session |
| Excel | exceljs |
| Scheduling | node-cron |
| E-mail | nodemailer (SMTP for registration codes) |
| Containerisation | Docker (multi-arch: amd64 / arm64) |

---

## Project Structure

```
src/
├── app.js            Express app: middleware chain, routes, error handler
├── server.js         bootstrap: cron jobs, FTS5, Telegram bot, graceful shutdown
├── i18n.js           cookie-based RU/EN translations
├── jobs/             backup, inventory notifications, update check
├── middleware/       session auth, API-key auth, audit log, view locals, CSRF
├── routes/           page routes + REST API v1
├── services/         business logic (CRUD, search, import/export, Telegram)
├── utils/            Prisma client, FTS5 setup, router wrapper, uploads
└── locales/          ru.json / en.json

views/                EJS layouts, partials and per-entity pages
public/               CSS, client-side JS, images
prisma/               schema.prisma + SQL migrations
```

---

## Quick Install

```bash
curl -fsSL https://raw.githubusercontent.com/neightgar/labstock/main/install.sh | bash
```

Supports Linux (Ubuntu/Debian) and Synology NAS.
Automatically detects the platform and selects Docker or bare metal installation.

---

## Installation

### Option A — Docker (recommended)

**Step 1 — Create directories**

```bash
# Generic server
mkdir -p /opt/labstock/{data,uploads,backups}
cd /opt/labstock

# Synology NAS
mkdir -p /volume1/docker/labstock/{data,uploads,backups}
cd /volume1/docker/labstock
```

**Step 2 — Create `docker-compose.yml`**

```yaml
services:
  labstock:
    image: ghcr.io/neightgar/labstock:latest
    container_name: labstock

    restart: unless-stopped

    ports:
      - "3120:3000"

    volumes:
      - /volume1/docker/labstock/data:/app/data
      - /volume1/docker/labstock/uploads:/app/uploads
      - /volume1/docker/labstock/backups:/app/backups

    environment:
      NODE_ENV: production
      PORT: 3000

      DATABASE_URL: file:/app/data/labstock.db

      UPLOAD_DIR: /app/uploads
      BACKUP_DIR: /app/backups

      SESSION_SECRET: change-this-to-a-long-random-value
      SESSION_COOKIE_SECURE: "false"
      SESSION_COOKIE_SAMESITE: lax

      TRUST_PROXY: "true"

      PUID: 1000
      PGID: 1000

    healthcheck:
      test: ["CMD", "wget", "--spider", "-q", "http://localhost:3000/health"]
      interval: 30s
      timeout: 10s
      retries: 5
      start_period: 40s
```

For a generic Linux server, replace `/volume1/docker/labstock/...` with `/opt/labstock/...` or local relative paths such as `./data`.

Do not add a custom `command` for migrations or permissions. The Docker image entrypoint creates writable directories and runs `prisma migrate deploy` automatically on every start.

**Step 3 — Start**

```bash
docker compose up -d
```

**Step 4 — Open** `http://localhost:3120`

On first launch you will be redirected to the Setup Wizard to create an admin account.

#### Synology NAS (Container Manager)

1. Open **Container Manager → Projects → Create**
2. Upload or paste your `docker-compose.yml`
3. Start the project

To update the image:

```bash
docker compose pull && docker compose up -d
```

---

### Option B — Manual Installation

**Requirements:** Node.js 20+ (the Docker image is built on Node.js 22), Git

```bash
# 1. Clone the repository
git clone https://github.com/neightgar/labstock.git
cd labstock

# 2. Install dependencies
npm install

# If you switched Node.js major version, rebuild native modules once:
# npm rebuild better-sqlite3

# 3. Configure environment
cp .env.example .env
# Edit .env — set SESSION_SECRET at minimum

# 4. Apply database migrations
npm run db:migrate

# 5a. Development mode (auto-reload)
npm run dev

# 5b. Production mode via PM2
npm install -g pm2
pm2 start src/server.js --name labstock
pm2 save && pm2 startup
```

Open `http://localhost:3000`

---

## Configuration

All configuration is done via environment variables (`.env`):

| Variable | Description | Example |
|----------|-------------|---------|
| `NODE_ENV` | Environment | `production` |
| `DATABASE_URL` | SQLite file path | `file:/app/data/labstock.db` |
| `SESSION_SECRET` | Session signing secret (required) | 32-char random string |
| `PORT` | Server port (optional) | `3000` |
| `BACKUP_DIR` | Backup directory (optional) | `./backups` |
| `UPLOAD_DIR` | Upload directory (optional) | `./uploads` |
| `SESSION_COOKIE_SECURE` | Use secure cookies: `false` for direct HTTP, `auto`/`true` behind HTTPS reverse proxy | `false` |
| `SESSION_COOKIE_SAMESITE` | Session SameSite policy | `lax` |
| `TRUST_PROXY` | Trust reverse proxy headers | `true` |
| `SESSION_DB_PATH` | Session store file (optional, defaults next to the database) | `/app/data/sessions.db` |
| `CSRF_PROTECT` | Origin/Referer check for state-changing form posts; `false` disables it | `true` |
| `DOCKER_IMAGE` / `DOCKER_TAG` | Image watched by the daily update check | `ghcr.io/neightgar/labstock` / `latest` |
| `UPDATE_CHECK_INTERVAL` | Cron expression for the update check | `0 6 * * *` |
| `PUID` / `PGID` | UID/GID used for mounted file ownership | `1000` |

> **Telegram Bot, SMTP and self-registration** are configured through the admin panel at `/admin` — no `.env` variables needed.

---

## Backups

- A consistent snapshot is written to `BACKUP_DIR` every day at 02:00 (server time) through SQLite's online backup API, so data still living in the `-wal` file is included.
- Snapshots are named `labstock-YYYY-MM-DD.db`; a new file is created only when the database content actually changed.
- Only the 7 most recent backups are kept, older ones are rotated automatically.
- Restore: stop the container, copy the required `labstock-*.db` over `data/labstock.db`, delete `labstock.db-wal` and `labstock.db-shm`, then start the container again.

---

## Updates

- Once a day (`UPDATE_CHECK_INTERVAL`, default `0 6 * * *`) and once on startup the app compares the published image digest in GHCR with the last known one and looks for a newer release tag of the repository.
- The result is visible in **/admin → Updates**: current application version, `image:tag`, latest release, image digest, last check time and a **Check now** button. Changes are also written to the container log.
- To apply an update: `docker compose pull && docker compose up -d` (or Container Manager → project → Update). Watchtower can be enabled by uncommenting the block in `docker-compose.yml`.
- The container does not update itself: it runs as an unprivileged user without access to the Docker socket.
- Version comparison uses `version` from `package.json` against git tags like `v1.2.0`, so bump the version when you tag a release.
- The GitHub check uses the anonymous API (60 requests/hour per IP). If a 403 appears in the update status, set `GITHUB_TOKEN` (read-only token) to raise the limit.

---

## First Run

1. Open `http://your-host:3120`
2. **Setup Wizard** — create the first administrator account
3. Go to `/admin` → create Workspaces and invite users
4. Go to `/admin` → configure Telegram Bot (optional)
5. Go to `/admin` → “Registration via Telegram” to enable self-registration and set SMTP + allowed e-mail domains (optional)

---

## REST API

- **Swagger UI:** `http://your-host/api/v1/docs` (`/api/docs` redirects there)
- **Authentication:** `X-API-Key` request header or an active browser session
- **API Key:** administrators only — generate it at `/profile` → “REST API key”. The key acts with administrator rights across all workspaces, so regular users do not have one

All endpoints support filtering, sorting, and pagination. See Swagger for the full schema.

---

## Telegram Bot

1. Create a bot via [@BotFather](https://t.me/BotFather) and copy the token
2. Paste the token in `/admin` → Telegram Bot section, enable the bot and save
3. Set the daily notification schedule (cron, default `0 9 * * *`) in the same section
4. Each user links the account securely: **/profile → Telegram Notifications → Get linking code**, then sends `/link CODE` to the bot (the code is valid for 15 minutes and shown once). `/unlink` or the admin panel detaches it. An account created by an administrator can instead be linked with `/join` → username → password (the web password), even when self-registration is disabled.

Per-user options (low stock, expiring items, overdue deliveries, quiet hours) are in the same profile card. The admin panel lists linked accounts, sends a test message and restarts the bot.

**Notifications are opt-in twice.** The administrator enables the schedule with the **“Send scheduled notifications”** checkbox in `/admin`; each user must also tick **“Receive notifications from the Telegram bot”** in their profile (unchecked by default). An administrator can tick the same option per user in `/admin` → user card. Without both, no digests or reminders are ever sent — the schedule checkbox switches the whole job off, the profile checkbox silences one user.

**Buttons instead of commands.** A linked account gets a persistent menu: **Search, Add, Edit, Orders, Summary, Help** — administrators additionally get **Users** (list / create / delete employees). An unlinked chat sees only the **/join** button: a new employee registers there, while an existing (administrator-created) login is linked by password. `/menu` reopens the menu, `/cancel` closes an open wizard.

The blue command-menu button (left of the input) is **hidden by default** (`BOT_COMMAND_MENU=false`): it duplicates the persistent reply keyboard. Set `BOT_COMMAND_MENU=true` to publish the Telegram command list and show that button again. The keyboard is sent without `is_persistent`, so Telegram keeps its native keyboard toggle icon: it expands and collapses the panel (the same behaviour as home-apothecary). The **✕ Hide menu** button remains as an alternative; `/menu` or `/start` brings the keyboard back.

If `APP_URL` is configured, bot replies and daily digests contain direct links to item cards in the Web UI.

**Commands:**

| Command | Description |
|---------|-------------|
| `/link <code>` | Link the account with a one-time code from the profile |
| `/unlink` | Detach Telegram from the account |
| `/menu` | Open the button menu |
| `/add` | Add a reagent or consumable (step-by-step) |
| `/users` | List, create and delete employees (administrator only) |
| `/low` | Items below minimum stock |
| `/expiring` | Items expiring within 30 days |
| `/search <query>` | Full-text search |
| `/find <query>` | Search by supplier, catalog number, invoice or model |
| `/orders` | Active orders with quantities and suppliers |
| `/stats` | Inventory summary |
| `/edit` | Change the quantity of a reagent or consumable |
| `/join` | Self-registration or linking an existing account with its password |
| `/help` | List of commands |

### Self-registration

An employee sends `/join` to the bot, chooses a username, enters their name and a work e-mail, confirms a 6-digit code sent to that address, then **picks the workspace** they will work in from the list — the account is created immediately with the role “user” and the generated password arrives **in the same Telegram chat and by e-mail**, no administrator approval needed. If the login already exists (an account was created manually by an administrator), the bot asks for that account's web password and links Telegram to it; the allowed e-mail domains configured in `/admin` are shown right in the bot prompts.

If the workspace does not exist yet (a new lab group, for example), the employee sends its name instead of a number: the request goes to `/admin` → “Registration requests”, where an administrator creates the workspace (the name is pre-filled) and approves the request in one click — the account is created in that workspace and the password arrives in the bot chat and by e-mail.

Configure it in `/admin` → “Registration via Telegram”:

- enable self-registration through the bot (without this switch new employees cannot self-register, but existing accounts can still be linked via `/join` + password);
- allowed e-mail domains, comma-separated (e.g. `company.ru`) — this limits registration to company mailboxes; empty means any domain, but e-mail verification is still mandatory;
- SMTP server, port, SSL/TLS, user, password and From address (the password is write-only), plus a button that sends a test e-mail.

Spam protection: verified e-mail, domain allowlist, one active request per Telegram chat, max 3 codes per hour, max 5 code attempts, a 10-minute code lifetime and manual approval for requested workspaces.

---

## License

[MIT](LICENSE)
