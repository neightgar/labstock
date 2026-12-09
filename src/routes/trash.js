const { createRouter } = require("../utils/router");
const path    = require("path");
const fs      = require("fs");

const prisma        = require("../utils/prisma");
const reagentSvc    = require("../services/reagentService");
const consumableSvc = require("../services/consumableService");
const equipmentSvc  = require("../services/equipmentService");
const { logAudit }  = require("../middleware/audit");
const { uploadDir } = require("../utils/upload");

const router = createRouter();

const SERVICES = {
  reagent:    reagentSvc,
  consumable: consumableSvc,
  equipment:  equipmentSvc,
};

function renderNotFound(res) {
  return res.status(404).render("error", { code: 404, message: res.locals.t("error.404") });
}

// ── GET /trash ────────────────────────────────────────────

router.get("/", async (req, res, next) => {
  try {
    const [reagents, consumables, equipment] = await Promise.all([
      reagentSvc.findDeleted(req.user),
      consumableSvc.findDeleted(req.user),
      equipmentSvc.findDeleted(req.user),
    ]);
    res.render("trash", { reagents, consumables, equipment });
  } catch (err) { next(err); }
});

// ── POST /trash/:type/:id/restore ─────────────────────────

router.post("/:type/:id/restore", async (req, res, next) => {
  try {
    const id   = parseInt(req.params.id);
    const type = req.params.type;
    const svc  = SERVICES[type];

    if (!svc || !Number.isInteger(id)) return renderNotFound(res);

    // findAnyById() enforces workspace access for non-admin users
    const item = await svc.findAnyById(id, req.user);
    if (!item) return renderNotFound(res);

    await svc.restore(id, req.user);
    await logAudit(req.user.id, type, id, "RESTORE", null);
    res.redirect("/trash");
  } catch (err) { next(err); }
});

// ── POST /trash/:type/:id/force-delete ───────────────────

router.post("/:type/:id/force-delete", async (req, res, next) => {
  try {
    const id   = parseInt(req.params.id);
    const type = req.params.type;
    const svc  = SERVICES[type];

    if (!svc || !Number.isInteger(id)) return renderNotFound(res);

    // Access check must happen before any files or rows are destroyed
    const item = await svc.findAnyById(id, req.user);
    if (!item) return renderNotFound(res);

    const attachments = await prisma.attachment.findMany({
      where: { entityType: type, entityId: id },
    });
    for (const att of attachments) {
      fs.unlink(path.join(uploadDir, att.filepath), () => {});
    }
    await prisma.attachment.deleteMany({ where: { entityType: type, entityId: id } });

    await svc.forceDelete(id, req.user);
    await logAudit(req.user.id, type, id, "FORCE_DELETE", { nameRu: item.nameRu });
    res.redirect("/trash");
  } catch (err) { next(err); }
});

module.exports = router;
