const prisma = require("../utils/prisma");
const { canEditWorkspace } = require("../utils/workspaceAccess");
const { canEditLocation } = require("../services/locationService");

// Suppliers feed the order modal on every page, so avoid hitting the DB on
// every single request. The cache is short-lived and explicitly invalidated
// by the references CRUD routes / importer.
const CACHE_TTL_MS = 30 * 1000;
let cachedSuppliers = null;
let cacheExpiresAt = 0;

function invalidateSuppliersCache() {
  cachedSuppliers = null;
  cacheExpiresAt = 0;
}

async function loadSuppliers() {
  if (cachedSuppliers && Date.now() < cacheExpiresAt) return cachedSuppliers;

  cachedSuppliers = await prisma.supplier.findMany({ orderBy: { name: "asc" } });
  cacheExpiresAt = Date.now() + CACHE_TTL_MS;
  return cachedSuppliers;
}

async function injectLocals(req, res, next) {
  try {
    res.locals.suppliers = await loadSuppliers();
  } catch {
    res.locals.suppliers = cachedSuppliers || [];
  }

  // Used by EJS views to hide edit/delete controls outside the user's workspaces.
  res.locals.canEditWorkspace = (workspaceId) =>
    Boolean(req.user) && canEditWorkspace(req.user, workspaceId);
  res.locals.canEditLocation = (location) =>
    Boolean(req.user) && canEditLocation(req.user, location);

  next();
}

module.exports = { injectLocals, invalidateSuppliersCache };
