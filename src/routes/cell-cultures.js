const { createRouter } = require("../utils/router");
const prisma = require("../utils/prisma");
const svc = require("../services/cellCultureService");
const locationSvc = require("../services/locationService");
const { logAudit } = require("../middleware/audit");
const { assertEditAccess } = require("../utils/workspaceAccess");

const router = createRouter();

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function buildPayload(body = {}) {
  const errors = [];
  const data = {};

  const locationId = parseInt(body.locationId, 10);
  if (!Number.isInteger(locationId) || locationId <= 0) errors.push("locationRequired");
  else data.locationId = locationId;

  const cell = String(body.cell || "").trim();
  if (!cell || cell.length > 100) errors.push("cellRequired");
  else data.cell = cell;

  const culture = String(body.culture || "").trim();
  if (!culture || culture.length > 200) errors.push("cultureRequired");
  else data.culture = culture;

  const frozenAt = parseDate(body.frozenAt);
  if (!frozenAt) errors.push("frozenAtRequired");
  else data.frozenAt = frozenAt;

  const passage = String(body.passage || "").trim();
  if (!passage || passage.length > 50) errors.push("passageRequired");
  else data.passage = passage;

  data.suppliedAt = parseDate(body.suppliedAt);
  if (body.suppliedAt && !data.suppliedAt) {
    data.suppliedAt = null;
  }

  if (body.sampleCount !== "" && body.sampleCount != null) {
    const count = parseInt(body.sampleCount, 10);
    if (!Number.isInteger(count) || count < 0) errors.push("sampleCountBad");
    else data.sampleCount = count;
  } else {
    data.sampleCount = null;
  }

  if (errors.length) return { errorKeys: errors };
  return { data };
}

async function loadLocations(req, includeId = null) {
  return locationSvc.getSelectableOptions(req.user, req.lang || "ru", {
    includeIds: includeId ? [includeId] : [],
  });
}

function renderForm(res, { item, locations, error, status = 200 }) {
  return res.status(status).render("cell-cultures/form", { item, locations, error });
}

// ── GET /cell-cultures ────────────────────────────────────

router.get("/", async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const search = String(req.query.search || "").trim();
    const sort = String(req.query.sort || "");
    const dir = String(req.query.dir || "");
    const result = await svc.findMany({ page, limit: 30, search, sort, dir }, req.user);
    res.render("cell-cultures/index", { ...result, query: req.query });
  } catch (err) { next(err); }
});

// ── GET /cell-cultures/new ────────────────────────────────

router.get("/new", async (req, res, next) => {
  try {
    const locations = await loadLocations(req);
    renderForm(res, { item: null, locations, error: null });
  } catch (err) { next(err); }
});

// ── POST /cell-cultures ───────────────────────────────────

router.post("/", async (req, res, next) => {
  try {
    const { data, errorKeys } = buildPayload(req.body);
    const locations = await loadLocations(req, req.body?.locationId);
    const error = errorKeys
      ? errorKeys.map((key) => res.locals.t(`cellCultures.error.${key}`)).join("; ")
      : null;
    if (error) return renderForm(res, { item: req.body, locations, error, status: 400 });

    const item = await svc.create({ ...data, createdBy: req.user.id }, req.user);
    await logAudit(req.user.id, "cell_culture", item.id, "CREATE", data);
    res.redirect(`/cell-cultures/${item.id}`);
  } catch (err) { next(err); }
});

// ── GET /cell-cultures/:id ────────────────────────────────

router.get("/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const item = await svc.findById(id, req.user);
    if (!item) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    res.render("cell-cultures/show", { item });
  } catch (err) { next(err); }
});

// ── GET /cell-cultures/:id/edit ───────────────────────────

router.get("/:id/edit", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const item = await svc.findById(id, req.user);
    if (!item) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    assertEditAccess(item, req.user);
    const locations = await loadLocations(req, item.locationId);
    renderForm(res, { item, locations, error: null });
  } catch (err) { next(err); }
});

// ── POST /cell-cultures/:id ───────────────────────────────

router.post("/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const before = await svc.findById(id, req.user);
    if (!before) return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
    assertEditAccess(before, req.user);

    const { data, errorKeys } = buildPayload(req.body);
    const locations = await loadLocations(req, req.body?.locationId || before.locationId);
    const error = errorKeys
      ? errorKeys.map((key) => res.locals.t(`cellCultures.error.${key}`)).join("; ")
      : null;
    if (error) return renderForm(res, { item: { ...before, ...req.body, id }, locations, error, status: 400 });

    const item = await svc.update(id, data, req.user);
    await logAudit(req.user.id, "cell_culture", id, "UPDATE", { before, after: data });
    res.redirect(`/cell-cultures/${item.id}`);
  } catch (err) { next(err); }
});

// ── POST /cell-cultures/:id/delete ────────────────────────

router.post("/:id/delete", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    await svc.softDelete(id, req.user);
    await logAudit(req.user.id, "cell_culture", id, "DELETE", null);
    res.redirect("/cell-cultures");
  } catch (err) { next(err); }
});

module.exports = router;
