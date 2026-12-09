/**
 * CSRF protection for state-changing browser requests.
 *
 * The app authenticates with a session cookie, so cross-site form posts are the
 * main CSRF vector. Session cookies already use SameSite=Lax; this middleware
 * adds the second layer: a POST/PUT/PATCH/DELETE coming from a browser must
 * carry an Origin (or Referer) header that matches the current host.
 *
 * Exemptions:
 *   - safe methods (GET/HEAD/OPTIONS);
 *   - /api/* — uses X-API-Key (or a session) and is called by scripts/curl,
 *     which send no Origin header;
 *   - requests without Origin/Referer (curl, CI, Telegram-bot side effects).
 *
 * Set CSRF_PROTECT=false to disable the check (e.g. an exotic reverse proxy
 * that rewrites the Host header).
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const DISABLED_VALUES = ["0", "false", "no", "off"];

function isEnabled() {
  const value = (process.env.CSRF_PROTECT || "true").toLowerCase();
  return !DISABLED_VALUES.includes(value);
}

/** Hosts this request may legitimately come from. */
function allowedHosts(req) {
  const hosts = new Set();

  const host = req.get("host");
  if (host) hosts.add(host.toLowerCase());

  const forwardedHost = req.get("x-forwarded-host");
  if (forwardedHost) {
    forwardedHost.split(",").forEach((value) => hosts.add(value.trim().toLowerCase()));
  }

  return hosts;
}

function csrfProtection(req, res, next) {
  if (!isEnabled()) return next();
  if (SAFE_METHODS.has(req.method)) return next();
  if (req.path.startsWith("/api/")) return next();

  const source = req.get("origin") || req.get("referer");
  if (!source) return next();

  let sourceHost = null;
  try {
    sourceHost = new URL(source).host.toLowerCase();
  } catch (_) {
    sourceHost = null; // "null" origin and other malformed values
  }

  if (sourceHost && allowedHosts(req).has(sourceHost)) return next();

  console.warn(`[csrf] Blocked ${req.method} ${req.originalUrl} from "${source}"`);
  return res.status(403).render("error", {
    code: 403,
    message: res.locals.t ? res.locals.t("error.403") : "Forbidden",
  });
}

module.exports = { csrfProtection };
