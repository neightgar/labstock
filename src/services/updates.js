/**
 * Version and image update checks.
 *
 * Two independent signals:
 *   - image:   digest of the published tag in the container registry (GHCR)
 *   - version: latest git tag of the repository compared with package.json
 *
 * Results are stored in the Settings table so the admin panel can show the last
 * known state without hitting the network on every request. All network calls
 * are best-effort: an offline server only reports an error, nothing breaks.
 */
const pkg = require("../../package.json");
const { getSetting, setSetting } = require("./settings");

const IMAGE_NAME = process.env.DOCKER_IMAGE || "ghcr.io/neightgar/labstock";
const TAG = process.env.DOCKER_TAG || "latest";
const REPOSITORY = process.env.UPDATE_REPO || "neightgar/labstock"; // GitHub owner/repo
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || "").trim(); // optional, raises the API rate limit
const REQUEST_TIMEOUT_MS = 10000;

const KEYS = {
  digest:    "LATEST_IMAGE_DIGEST",
  version:   "LATEST_VERSION",
  checkedAt: "LAST_UPDATE_CHECK",
  available: "UPDATE_AVAILABLE",
  error:     "LAST_UPDATE_ERROR",
};

// The image is published as a multi-arch index, so the index media types
// must be accepted — otherwise the registry answers with an empty body.
const ACCEPT_HEADER = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

function currentVersion() {
  return pkg.version || "0.0.0";
}

/** "ghcr.io/owner/repo" → { host: "ghcr.io", repository: "owner/repo" } */
function parseImageName(name) {
  const [host, ...rest] = String(name).split("/");
  if (rest.length === 0) return { host: "ghcr.io", repository: host };
  return { host, repository: rest.join("/") };
}

/** Anonymous pull token — GHCR rejects unauthenticated manifest requests. */
async function fetchRegistryToken(host, repository) {
  const url = `https://${host}/token?service=${host}&scope=repository:${repository}:pull`;
  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Token request failed with HTTP ${res.status}`);

  const data = await res.json();
  if (!data.token) throw new Error("Token response did not contain a token");
  return data.token;
}

async function getManifestDigest() {
  const { host, repository } = parseImageName(IMAGE_NAME);
  const token = await fetchRegistryToken(host, repository);

  // Repository path in the registry API excludes the registry host itself.
  const res = await fetch(`https://${host}/v2/${repository}/manifests/${TAG}`, {
    method: "HEAD",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: ACCEPT_HEADER,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Manifest request failed with HTTP ${res.status}`);

  const digest = res.headers.get("docker-content-digest");
  if (!digest) throw new Error("No docker-content-digest header");
  return digest;
}

function isSemver(value) {
  return /^\d+\.\d+\.\d+$/.test(String(value || ""));
}

function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** true when `latest` is a newer semver than `current` (both may carry a "v"). */
function isNewer(latest, current) {
  const l = String(latest || "").replace(/^v/, "");
  const c = String(current || "").replace(/^v/, "");
  if (!isSemver(l) || !isSemver(c)) return false;
  return compareVersions(l, c) > 0;
}

/** Highest semver among the repository tags; null when there are none. */
async function getLatestRelease() {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "LabStock-UpdateCheck",
  };
  // Anonymous GitHub API is limited to 60 requests/hour per IP
  if (GITHUB_TOKEN) headers.Authorization = `Bearer ${GITHUB_TOKEN}`;

  const res = await fetch(`https://api.github.com/repos/${REPOSITORY}/tags?per_page=50`, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub request failed with HTTP ${res.status}`);

  const tags = await res.json();
  if (!Array.isArray(tags)) return null;

  const versions = tags
    .map((t) => String(t.name || "").replace(/^v/, ""))
    .filter(isSemver)
    .sort(compareVersions);

  return versions.length > 0 ? versions[versions.length - 1] : null;
}

function shortDigest(digest) {
  return digest ? `${digest.slice(0, 19)}...` : null;
}

/** Run both checks, persist the result and return it. */
async function check() {
  const result = {
    checkedAt:       new Date().toISOString(),
    currentVersion:  currentVersion(),
    repository:      REPOSITORY,
    image:           IMAGE_NAME,
    tag:             TAG,
    digest:          null,
    version:         null,
    imageUpdate:     false,
    versionUpdate:   false,
    updateAvailable: false,
    error:           null,
  };

  // ── Image digest ──────────────────────────────────────
  try {
    const digest = await getManifestDigest();
    result.digest = digest;

    const previousDigest = await getSetting(KEYS.digest);
    // The very first check only records the digest — there is nothing to compare with
    result.imageUpdate = Boolean(previousDigest && previousDigest !== digest);

    if (!previousDigest || result.imageUpdate) {
      await setSetting(KEYS.digest, digest);
      if (result.imageUpdate) {
        console.log(`[updates] New image published: ${shortDigest(previousDigest)} → ${shortDigest(digest)}`);
      } else {
        console.log(`[updates] Initial image digest recorded: ${shortDigest(digest)}`);
      }
    }
  } catch (err) {
    result.error = err.message;
    console.warn("[updates] Image check failed:", err.message);
  }

  // ── Latest release tag ────────────────────────────────
  try {
    const latest = await getLatestRelease();
    if (latest) {
      result.version = latest;
      result.versionUpdate = isNewer(latest, result.currentVersion);
    }
  } catch (err) {
    if (!result.error) result.error = err.message;
    console.warn("[updates] Version check failed:", err.message);
  }

  result.updateAvailable = result.imageUpdate || result.versionUpdate;

  await setSetting(KEYS.checkedAt, result.checkedAt);
  if (result.version) await setSetting(KEYS.version, result.version);
  await setSetting(KEYS.available, result.updateAvailable ? "true" : "false");
  await setSetting(KEYS.error, result.error || null);

  return result;
}

/** Last known state from Settings — no network calls. */
async function getStatus() {
  const [digest, version, checkedAt, available, error] = await Promise.all([
    getSetting(KEYS.digest),
    getSetting(KEYS.version),
    getSetting(KEYS.checkedAt),
    getSetting(KEYS.available),
    getSetting(KEYS.error),
  ]);

  return {
    currentVersion:  currentVersion(),
    repository:      REPOSITORY,
    image:           IMAGE_NAME,
    tag:             TAG,
    digest,
    version,
    checkedAt,
    updateAvailable: available === "true",
    error:           error || null,
  };
}

module.exports = {
  KEYS,
  check,
  getStatus,
  isNewer,
  compareVersions,
  currentVersion,
};
