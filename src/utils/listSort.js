/**
 * Build a Prisma `orderBy` from the `sort` / `dir` query params.
 * `fields` maps a public column key to a scalar field name or a function
 * returning an orderBy object (used for relations).
 * Returns null when the requested key is unknown, so callers can keep the
 * default ordering.
 */
function buildOrderBy(sort, dir, fields) {
  if (!sort || !fields || !Object.prototype.hasOwnProperty.call(fields, sort)) return null;

  const direction = String(dir || "").toLowerCase() === "desc" ? "desc" : "asc";
  const field = fields[sort];

  if (typeof field === "function") return field(direction);
  return { [field]: direction };
}

module.exports = { buildOrderBy };
