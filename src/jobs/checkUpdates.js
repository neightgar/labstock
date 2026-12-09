const cron = require("node-cron");
const updates = require("../services/updates");

const CHECK_INTERVAL = process.env.UPDATE_CHECK_INTERVAL || "0 6 * * *"; // daily at 06:00

/** Run a check and write a human-readable summary to the container log. */
async function checkForUpdates() {
  const result = await updates.check();

  if (result.updateAvailable) {
    const parts = [];
    if (result.imageUpdate) {
      parts.push(`image digest changed (${result.image}:${result.tag})`);
    }
    if (result.versionUpdate) {
      parts.push(`new release ${result.version} (running ${result.currentVersion})`);
    }
    console.log(`[updates] Update available: ${parts.join(", ")}`);
    console.log("[updates] Update via Container Manager, Watchtower, or: docker compose pull && docker compose up -d");
  } else if (result.error) {
    console.error("[updates] Check incomplete:", result.error);
  } else {
    console.log(`[updates] Up to date (version ${result.currentVersion})`);
  }

  return result;
}

function startUpdateCheckJob() {
  // Initial check on startup (non-blocking)
  checkForUpdates().catch((err) => console.error("[updates] Initial check failed:", err.message));

  // Scheduled checks
  cron.schedule(CHECK_INTERVAL, () => {
    checkForUpdates().catch((err) => console.error("[updates] Scheduled check failed:", err.message));
  });

  console.log(`[updates] Update check scheduled at ${CHECK_INTERVAL}`);
}

module.exports = { startUpdateCheckJob, checkForUpdates };
