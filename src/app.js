require("dotenv").config();

const express = require("express");
const session = require("express-session");
const cookieParser = require("cookie-parser");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const SqliteStore = require("better-sqlite3-session-store")(session);
const { i18nMiddleware } = require("./i18n");
const { requireAuth } = require("./middleware/auth");
const { injectLocals } = require("./middleware/injectLocals");
const { csrfProtection } = require("./middleware/csrf");

const app = express();

function envBool(name, defaultValue) {
  const value = process.env[name];
  if (value === undefined || value === "") return defaultValue;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function sessionCookieSecure() {
  const value = (process.env.SESSION_COOKIE_SECURE || "auto").toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  return "auto";
}

app.set("trust proxy", envBool("TRUST_PROXY", process.env.NODE_ENV === "production") ? 1 : false);

// ── Session store (separate SQLite file) ─────────────────
// Use a stable path that works both locally and in Docker.
// In Docker, DATABASE_URL is absolute (file:/app/data/labstock.db) → use its dir.
// In dev, relative URLs are resolved from prisma/ (same rule Prisma applies),
// so sessions land next to the main database file.
const _dbUrl = process.env.DATABASE_URL || "file:./data/labstock.db";
const _dbPath = _dbUrl.replace(/^file:/, "");
const _configuredSessionDbPath = process.env.SESSION_DB_PATH;
const SESSION_DB_DIR = path.isAbsolute(_dbPath)
  ? path.dirname(_dbPath)
  : path.join(__dirname, "..", "prisma", path.dirname(_dbPath));
const SESSION_DB_PATH = _configuredSessionDbPath || path.join(SESSION_DB_DIR, "sessions.db");
fs.mkdirSync(SESSION_DB_DIR, { recursive: true });
if (_configuredSessionDbPath) {
  fs.mkdirSync(path.dirname(_configuredSessionDbPath), { recursive: true });
}
const sessionDb = new Database(SESSION_DB_PATH);

app.use(
  session({
    store: new SqliteStore({
      client: sessionDb,
      expired: { clear: true, intervalMs: 15 * 60 * 1000 },
    }),
    secret: process.env.SESSION_SECRET || "dev-secret-change-in-production",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: sessionCookieSecure(),
      sameSite: process.env.SESSION_COOKIE_SAMESITE || "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    },
  })
);

// ── Body parsing ─────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

// ── Static files ─────────────────────────────────────────
app.use(express.static(path.join(__dirname, "..", "public")));

// ── View engine ──────────────────────────────────────────
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "..", "views"));

// ── i18n ─────────────────────────────────────────────────
app.use(i18nMiddleware);

// ── CSRF protection (Origin/Referer check) ───────────────
app.use(csrfProtection);

// ── Health check (public) ────────────────────────────────
app.get("/health", (req, res) => {
  res.json({ status: "ok", ts: new Date().toISOString() });
});

// ── API v1 (before session auth — apiAuth handles its own auth) ──
// Docs: GET /api/v1/docs      — Swagger UI (no auth required)
//        GET /api/v1/docs.json — OpenAPI spec (no auth required)
//        All other /api/v1/* — protected by apiAuth middleware
app.use("/api/v1", require("./routes/api/v1/index"));
// Convenience redirect: /api/docs → /api/v1/docs
app.get("/api/docs", (_req, res) => res.redirect(301, "/api/v1/docs"));
app.get("/api/docs.json", (_req, res) => res.redirect(301, "/api/v1/docs.json"));

// ── Auth middleware (whitelists /login, /setup) ──────────
app.use(requireAuth);

// ── Global locals (suppliers for order modal, etc.) ──────
app.use(injectLocals);

// ── Uploaded files (auth-protected static) ───────────────
const { uploadDir } = require("./utils/upload");
app.use("/uploads", express.static(uploadDir));

// ── Routes ───────────────────────────────────────────────
app.use("/", require("./routes/auth"));
app.use("/", require("./routes/dashboard"));
app.use("/search", require("./routes/search"));
app.use("/references",  require("./routes/references"));
app.use("/reagents",    require("./routes/reagents"));
app.use("/consumables", require("./routes/consumables"));
app.use("/equipment",   require("./routes/equipment"));
app.use("/trash",       require("./routes/trash"));
app.use("/orders",      require("./routes/orders"));
app.use("/protocols",   require("./routes/protocols"));
app.use("/admin",       require("./routes/admin"));

// ── Centralized error handler ────────────────────────────
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  // Honour explicit HTTP statuses raised by services (e.g. 403 access denied)
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;

  console.error(`[error] ${status}`, err.message);
  console.error(err.stack);

  if (req.path.startsWith("/api/")) {
    return res.status(status).json({
      error: status === 500 ? "Internal server error" : err.message,
    });
  }

  const key = `error.${status}`;
  const translated = res.locals.t(key);
  res.status(status).render("error", {
    code: status,
    message: translated === key ? res.locals.t("error.500") : translated,
  });
});

module.exports = app;
