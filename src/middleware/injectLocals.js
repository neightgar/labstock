const prisma = require("../utils/prisma");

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
  next();
}

module.exports = { injectLocals, invalidateSuppliersCache };
