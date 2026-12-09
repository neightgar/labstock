const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Database = require("better-sqlite3");

const MAX_BACKUPS = 7;
const BACKUP_PREFIX = "labstock-";
// Legacy mrb-* files (pre-rename) are rotated too, otherwise they leak forever.
const BACKUP_PATTERN = /^(labstock|mrb)-\d{4}-\d{2}-\d{2}\.db$/;

const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || "./backups");
const HASH_FILE = path.join(BACKUP_DIR, ".last_backup_hash");

/**
 * Resolve the SQLite file path exactly like Prisma does:
 * relative DATABASE_URL values are resolved from the `prisma/` directory,
 * absolute ones (Docker: file:/app/data/labstock.db) are used as-is.
 * Resolving from process.cwd() instead would point at a non-existent file.
 */
function resolveDbPath() {
  const url = process.env.DATABASE_URL || "file:./data/labstock.db";
  const raw = url.replace(/^file:/, "");
  return path.isAbsolute(raw) ? raw : path.resolve(__dirname, "..", "..", "prisma", raw);
}

function formatDate(date) {
  return date.toISOString().split("T")[0];
}

function computeFileHash(filePath) {
  const fileBuffer = fs.readFileSync(filePath);
  return crypto.createHash("md5").update(fileBuffer).digest("hex");
}

function getLastBackupHash() {
  try {
    if (fs.existsSync(HASH_FILE)) {
      return fs.readFileSync(HASH_FILE, "utf8").trim();
    }
  } catch (err) {
    console.error("[backup] Failed to read last backup hash:", err.message);
  }
  return null;
}

function saveBackupHash(hash) {
  try {
    fs.writeFileSync(HASH_FILE, hash);
  } catch (err) {
    console.error("[backup] Failed to save backup hash:", err.message);
  }
}

/**
 * Create a consistent snapshot of the SQLite database.
 * better-sqlite3's backup() goes through SQLite's online backup API, so frames
 * still living in the -wal file are included. A plain fs.copyFile() of the main
 * .db file would silently lose them because the app runs with journal_mode=WAL.
 */
async function createSnapshot(dbPath, destPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    await db.backup(destPath);
  } finally {
    db.close();
  }
}

/** Keep only the MAX_BACKUPS most recent backups (current + legacy naming). */
function rotateBackups() {
  const files = fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => BACKUP_PATTERN.test(f))
    .map((f) => ({
      name: f,
      path: path.join(BACKUP_DIR, f),
      mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime);

  if (files.length <= MAX_BACKUPS) return;

  for (const file of files.slice(MAX_BACKUPS)) {
    fs.unlinkSync(file.path);
    console.log(`[backup] Deleted old backup: ${file.name}`);
  }
}

async function backupDb() {
  let tmpPath = null;
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });

    const dbPath = resolveDbPath();
    if (!fs.existsSync(dbPath)) {
      console.warn("[backup] Backup skipped: database file not found at", dbPath);
      return;
    }

    // Snapshot to a temp file first: change detection must compare real
    // database content, not the main .db file (which WAL writes never touch).
    tmpPath = path.join(BACKUP_DIR, ".tmp-backup.db");
    await createSnapshot(dbPath, tmpPath);

    const currentHash = computeFileHash(tmpPath);
    if (currentHash === getLastBackupHash()) {
      console.log("[backup] Skipped: no changes detected in database");
      return;
    }

    const filename = `${BACKUP_PREFIX}${formatDate(new Date())}.db`;
    const dest = path.join(BACKUP_DIR, filename);

    // Same-day rerun overwrites the file for today
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    fs.renameSync(tmpPath, dest);
    tmpPath = null;

    saveBackupHash(currentHash);
    console.log(`[backup] Created: ${filename}`);

    rotateBackups();
  } catch (err) {
    console.error("[backup] Backup job failed:", err);
  } finally {
    if (tmpPath && fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch (_) { /* ignore cleanup errors */ }
    }
  }
}

function startBackupJob() {
  // Run daily at 02:00
  cron.schedule("0 2 * * *", () => {
    backupDb();
  });
  console.log("[backup] Daily backup job scheduled at 02:00");
}

module.exports = { backupDb, startBackupJob, resolveDbPath };