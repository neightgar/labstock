const multer = require("multer");
const path = require("path");
const fs = require("fs");

const uploadDir = path.resolve(process.env.UPLOAD_DIR || "./uploads");
fs.mkdirSync(uploadDir, { recursive: true });

// DiskStorage — preserves file extension, generates unique filename
const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (_req, file, cb) => {
    // Normalize before routes read `file.originalname` into the Attachment row.
    file.originalname = normalizeFilename(file.originalname);
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  },
});

const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

/**
 * Busboy decodes multipart filenames as latin1, so UTF-8 Cyrillic names arrive
 * as mojibake ("ÐŸÑ€..."). Decode them back when the result is valid UTF-8;
 * already-correct names are returned unchanged.
 */
function normalizeFilename(name) {
  const value = String(name || "");
  if (!value) return value;

  // Any character above U+00FF means the name is already real Unicode
  // (Cyrillic, CJK, emoji, …) and must not be passed through latin1.
  if ([...value].some((ch) => ch.codePointAt(0) > 0xFF)) return value;

  const decoded = Buffer.from(value, "latin1").toString("utf8");
  return decoded.includes("\uFFFD") ? value : decoded;
}

module.exports = { upload, uploadDir, normalizeFilename };
