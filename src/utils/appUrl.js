/**
 * Web UI links for Telegram messages and notifications.
 * Links are only produced when APP_URL is configured (e.g. https://lab.example.org).
 */
function appUrl() {
  return String(process.env.APP_URL || "").replace(/\/+$/, "");
}

const ENTITY_PATHS = {
  reagent:    "reagents",
  consumable: "consumables",
  equipment:  "equipment",
  protocol:   "protocols",
};

/** Direct link to an entity card, or "" when APP_URL is not configured. */
function itemLink(entityType, id) {
  const base = appUrl();
  const path = ENTITY_PATHS[entityType];
  if (!base || !path || !id) return "";
  return `${base}/${path}/${id}`;
}

/** Link to a page (e.g. "orders"), or "" when APP_URL is not configured. */
function pageLink(path) {
  const base = appUrl();
  if (!base || !path) return "";
  return `${base}/${String(path).replace(/^\/+/, "")}`;
}

module.exports = { appUrl, itemLink, pageLink };
