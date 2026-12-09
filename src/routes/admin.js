const { createRouter } = require("../utils/router");
const cron    = require("node-cron");
const bcrypt  = require("bcrypt");
const prisma  = require("../utils/prisma");
const { requireAdmin } = require("../middleware/auth");
const { logAudit }     = require("../middleware/audit");
const { getSetting, setSetting, invalidateSettingsCache } = require("../services/settings");
const updates = require("../services/updates");
const { sendTelegramMessage } = require("../services/telegram");
const mailer = require("../services/mailer");
const registrationSvc = require("../services/registration");
const { syncChatCommands } = require("../services/botCommands");
const { startInventoryCheckJob } = require("../jobs/checkInventory");
const {
  startTelegramBotPolling,
  stopTelegramBotPolling,
  isBotPolling,
} = require("../services/telegramBot");

const router = createRouter();
const SALT_ROUNDS = process.env.NODE_ENV === "production" ? 12 : 10;

// All /admin routes require admin role
router.use(requireAdmin);

// ── Helpers ───────────────────────────────────────────────

async function loadAdminData() {
  const [users, workspaces, botToken, botActive, updateStatus, linkedUsers, notifyCron, notifyEnabledRaw] = await Promise.all([
    prisma.user.findMany({ orderBy: { id: "asc" } }),
    prisma.workspace.findMany({
      orderBy: { id: "asc" },
      include: {
        _count: {
          select: {
            members:     true,
            reagents:    true,
            consumables: true,
            equipment:   true,
            protocols:   true,
            orderItems:  true,
          },
        },
      },
    }),
    getSetting("BOT_TOKEN"),
    getSetting("BOT_ACTIVE"),
    updates.getStatus(),
    prisma.user.findMany({
      where: { telegramChatId: { not: null } },
      select: {
        id: true, username: true, displayName: true,
        telegramChatId: true, language: true, role: true,
      },
      orderBy: { id: "asc" },
    }),
    getSetting("BOT_NOTIFY_CRON"),
    getSetting("BOT_NOTIFY_ENABLED"),
  ]);

  const [
    registrations,
    regEnabled,
    regDomains,
    smtpHost,
    smtpPort,
    smtpSecure,
    smtpUser,
    smtpFrom,
    smtpPassword,
  ] = await Promise.all([
    registrationSvc.listByStatus("PENDING"),
    getSetting("REG_ENABLED"),
    getSetting("REG_EMAIL_DOMAINS"),
    getSetting("SMTP_HOST"),
    getSetting("SMTP_PORT"),
    getSetting("SMTP_SECURE"),
    getSetting("SMTP_USER"),
    getSetting("SMTP_FROM"),
    getSetting("SMTP_PASSWORD"),
  ]);

  const registration = {
    enabled: regEnabled === "true",
    domains: regDomains || "",
    smtp: {
      host:        smtpHost || "",
      port:        smtpPort || "",
      secure:      smtpSecure === "true",
      user:        smtpUser || "",
      from:        smtpFrom || "",
      passwordSet: Boolean(smtpPassword),
    },
  };

  return {
    users, workspaces, botToken, botActive, updateStatus, linkedUsers, notifyCron,
    notifyEnabled: notifyEnabledRaw === "true",
    registrations, registration,
  };
}

async function loadUserFormRefs() {
  return prisma.workspace.findMany({ orderBy: { nameRu: "asc" } });
}

/** Sync workspace_members for a user. workspaceIds is an array of numbers (may be empty). */
async function syncUserWorkspaces(userId, workspaceIds) {
  const ids = Array.isArray(workspaceIds) ? workspaceIds.map(Number).filter(Boolean) : [];
  // Delete all existing memberships then recreate
  await prisma.workspaceMember.deleteMany({ where: { userId } });
  if (ids.length) {
    await prisma.workspaceMember.createMany({
      data: ids.map((wid) => ({ userId, workspaceId: wid })),
    });
  }
}

// ── GET /admin ────────────────────────────────────────────
router.get("/", async (req, res) => {
  const {
    users, workspaces, botToken, botActive, updateStatus,
    linkedUsers, notifyCron, notifyEnabled, registrations, registration,
  } = await loadAdminData();

  res.render("admin/index", {
    users,
    workspaces,
    botToken:  botToken  || "",
    botActive: botActive === "true",
    botRunning: isBotPolling(),
    update:    updateStatus,
    linkedUsers,
    notifyCron: notifyCron || "",
    notifyEnabled,
    registrations,
    registration,
    success: req.query.success || null,
    error:   req.query.error   || null,
  });
});

// ── GET /admin/users/new ─────────────────────────────────
router.get("/users/new", async (req, res) => {
  const workspaces = await loadUserFormRefs();
  res.render("admin/user-form", {
    mode: "new",
    user: null,
    userWorkspaceIds: [],
    workspaces,
    error: null,
  });
});

// ── POST /admin/users ─────────────────────────────────────
router.post("/users", async (req, res) => {
  const { username, displayName, password, role, language } = req.body || {};
  const workspaces = await loadUserFormRefs();

  if (!username?.trim() || !displayName?.trim() || !password) {
    return res.render("admin/user-form", {
      mode: "new",
      user: req.body,
      userWorkspaceIds: [],
      workspaces,
      error: res.locals.t("admin.error.requiredFields"),
    });
  }

  const existing = await prisma.user.findUnique({ where: { username: username.trim() } });
  if (existing) {
    return res.render("admin/user-form", {
      mode: "new",
      user: req.body,
      userWorkspaceIds: [],
      workspaces,
      error: res.locals.t("auth.register.error"),
    });
  }

  const finalRole = ["admin", "user"].includes(role) ? role : "user";
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const newUser = await prisma.user.create({
    data: {
      username:    username.trim(),
      displayName: displayName.trim(),
      passwordHash,
      role:     finalRole,
      language: ["ru", "en"].includes(language) ? language : "ru",
      notifyBot: req.body.notifyBot === "1" || req.body.notifyBot === "on",
    },
  });

  // Assign workspaces (only relevant for non-admin users)
  if (finalRole !== "admin") {
    const wsIds = req.body.workspaceIds;
    await syncUserWorkspaces(newUser.id, Array.isArray(wsIds) ? wsIds : wsIds ? [wsIds] : []);
  }

  await logAudit(req.user.id, "user", newUser.id, "CREATE", { username: newUser.username, role: newUser.role });

  res.redirect("/admin?success=created");
});

// ── GET /admin/users/:id/edit ─────────────────────────────
router.get("/users/:id/edit", async (req, res) => {
  const id = parseInt(req.params.id);
  const [user, workspaces, memberships] = await Promise.all([
    prisma.user.findUnique({ where: { id } }),
    loadUserFormRefs(),
    prisma.workspaceMember.findMany({ where: { userId: id } }),
  ]);
  if (!user) return res.redirect("/admin");

  const userWorkspaceIds = memberships.map((m) => m.workspaceId);
  res.render("admin/user-form", { mode: "edit", user, workspaces, userWorkspaceIds, error: null });
});

// ── POST /admin/users/:id/update ─────────────────────────
router.post("/users/:id/update", async (req, res) => {
  const id = parseInt(req.params.id);
  const { displayName, role, language } = req.body || {};

  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) return res.redirect("/admin");

  const data = {};
  if (displayName?.trim()) data.displayName = displayName.trim();
  if (["admin", "user"].includes(role))    data.role     = role;
  if (["ru", "en"].includes(language))     data.language = language;

  // The user form always submits this checkbox, so an absent value means "off"
  data.notifyBot = req.body.notifyBot === "1" || req.body.notifyBot === "on";

  await prisma.user.update({ where: { id }, data });

  // Sync workspace memberships
  const finalRole = data.role || target.role;
  if (finalRole !== "admin") {
    const wsIds = req.body.workspaceIds;
    await syncUserWorkspaces(id, Array.isArray(wsIds) ? wsIds : wsIds ? [wsIds] : []);
  } else {
    // Admins have no workspace memberships
    await prisma.workspaceMember.deleteMany({ where: { userId: id } });
  }

  await logAudit(req.user.id, "user", id, "UPDATE", data);

  // A role or language change also changes the bot command menu of that chat
  if (target.telegramChatId) {
    await syncChatCommands(target.telegramChatId, {
      language: data.language || target.language,
      role: finalRole,
    }).catch(() => {});
  }

  res.redirect("/admin?success=updated");
});

// ── POST /admin/users/:id/delete ─────────────────────────
router.post("/users/:id/delete", async (req, res) => {
  const id = parseInt(req.params.id);

  if (id === req.user.id) {
    return res.redirect("/admin?error=self_delete");
  }

  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) return res.redirect("/admin");

  try {
    // Workspace memberships block the FK; drop them before the account itself
    await prisma.workspaceMember.deleteMany({ where: { userId: id } });
    await prisma.user.delete({ where: { id } });
  } catch (err) {
    // Users referenced by inventory rows / audit logs cannot be hard-deleted
    console.error("[admin] user delete failed:", err.message);
    return res.redirect("/admin?error=user_in_use");
  }

  await logAudit(req.user.id, "user", id, "DELETE", { username: target.username });

  res.redirect("/admin?success=deleted");
});

// ── POST /admin/users/:id/reset-password ─────────────────
router.post("/users/:id/reset-password", async (req, res) => {
  const id = parseInt(req.params.id);
  const { newPassword } = req.body || {};

  if (!newPassword || newPassword.length < 4) {
    return res.redirect(`/admin/users/${id}/edit?error=weak_password`);
  }

  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) return res.redirect("/admin");

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await prisma.user.update({ where: { id }, data: { passwordHash } });
  await logAudit(req.user.id, "user", id, "RESET_PASSWORD", { target: target.username });

  res.redirect("/admin?success=password_reset");
});

// ── POST /admin/workspaces  (create) ─────────────────────
router.post("/workspaces", async (req, res) => {
  const nameRu = req.body.nameRu?.trim();
  const nameEn = req.body.nameEn?.trim() || nameRu;

  if (!nameRu) return res.redirect("/admin?error=ws_name_required");

  const ws = await prisma.workspace.create({ data: { nameRu, nameEn } });
  await logAudit(req.user.id, "workspace", ws.id, "CREATE", { nameRu });

  res.redirect("/admin?success=ws_created");
});

// ── POST /admin/workspaces/:id/update ────────────────────
router.post("/workspaces/:id/update", async (req, res) => {
  const id = parseInt(req.params.id);
  const nameRu = req.body.nameRu?.trim();
  const nameEn = req.body.nameEn?.trim() || nameRu;

  if (!nameRu) return res.redirect("/admin?error=ws_name_required");

  await prisma.workspace.update({ where: { id }, data: { nameRu, nameEn } });
  await logAudit(req.user.id, "workspace", id, "UPDATE", { nameRu });

  res.redirect("/admin?success=ws_updated");
});

// ── POST /admin/workspaces/:id/delete ────────────────────
router.post("/workspaces/:id/delete", async (req, res) => {
  const id = parseInt(req.params.id);

  if (id === 1) return res.redirect("/admin?error=ws_default_delete");

  try {
    await prisma.workspace.delete({ where: { id } });
    await logAudit(req.user.id, "workspace", id, "DELETE", null);
    res.redirect("/admin?success=ws_deleted");
  } catch (err) {
    // Foreign key constraint — workspace still has records
    res.redirect("/admin?error=ws_not_empty");
  }
});

// ── POST /admin/bot ───────────────────────────────────────
router.post("/bot", async (req, res) => {
  const { botToken, botActive, notifyCron, notifyEnabled } = req.body || {};
  const isActive   = botActive === "1" || botActive === "true";
  const notifyOn   = notifyEnabled === "1" || notifyEnabled === "true";
  const cronValue  = (notifyCron || "").trim();

  // Empty = default schedule; anything else must be a valid cron expression
  if (cronValue && !cron.validate(cronValue)) {
    return res.redirect("/admin?error=invalid_cron");
  }

  try {
    await setSetting("BOT_TOKEN",  botToken?.trim() || "");
    await setSetting("BOT_ACTIVE", isActive ? "true" : "false");
    await setSetting("BOT_NOTIFY_CRON", cronValue || null);
    // Master switch: unchecked = no scheduled notifications at all
    await setSetting("BOT_NOTIFY_ENABLED", notifyOn ? "true" : "false");
    invalidateSettingsCache();

    // Restart bot and reschedule daily notifications with the new settings
    stopTelegramBotPolling();
    if (isActive && botToken?.trim()) {
      await startTelegramBotPolling();
    }
    await startInventoryCheckJob();

    res.redirect("/admin?success=bot_saved");
  } catch (err) {
    console.error("[admin] bot settings save failed:", err);
    res.redirect("/admin?error=bot_save_failed");
  }
});

// ── POST /admin/bot/test ──────────────────────────────────
// Sends a test message to the administrator's own linked chat.
router.post("/bot/test", async (req, res) => {
  if (!req.user.telegramChatId) return res.redirect("/admin?error=bot_not_linked");
  if (!(await getSetting("BOT_TOKEN"))) return res.redirect("/admin?error=bot_not_configured");

  try {
    await sendTelegramMessage(req.user.telegramChatId, res.locals.t("admin.bot.testMessage"));
    await logAudit(req.user.id, "settings", 0, "BOT_TEST_MESSAGE", { chatId: req.user.telegramChatId });
    res.redirect("/admin?success=bot_test_sent");
  } catch (err) {
    console.error("[admin] test message failed:", err);
    res.redirect("/admin?error=bot_test_failed");
  }
});

// ── POST /admin/bot/restart ───────────────────────────────
router.post("/bot/restart", async (req, res) => {
  if ((await getSetting("BOT_ACTIVE")) !== "true") return res.redirect("/admin?error=bot_disabled");

  try {
    stopTelegramBotPolling();
    await startTelegramBotPolling();
    await logAudit(req.user.id, "settings", 0, "BOT_RESTART", null);
    res.redirect("/admin?success=bot_restarted");
  } catch (err) {
    console.error("[admin] bot restart failed:", err);
    res.redirect("/admin?error=bot_save_failed");
  }
});

// ── POST /admin/users/:id/telegram-unlink ─────────────────
router.post("/users/:id/telegram-unlink", async (req, res) => {
  const id = parseInt(req.params.id);
  const target = await prisma.user.findUnique({
    where: { id },
    select: { username: true, telegramChatId: true },
  });
  if (!target) return res.redirect("/admin");

  await prisma.user.update({
    where: { id },
    data: { telegramChatId: null, telegramLinkCode: null, telegramLinkCodeExpiresAt: null },
  });
  await logAudit(req.user.id, "user", id, "TELEGRAM_UNLINK", { byAdmin: true, username: target.username });

  res.redirect("/admin?success=telegram_unlinked");
});

// ── POST /admin/check-updates ────────────────────────────

router.post("/check-updates", async (req, res) => {
  try {
    const result = await updates.check();
    await logAudit(req.user.id, "settings", 0, "CHECK_UPDATES", {
      available: result.updateAvailable,
      version:   result.version,
      digest:    result.digest,
    });
    res.redirect("/admin?success=" + (result.updateAvailable ? "update_available" : "update_checked"));
  } catch (err) {
    console.error("[admin] update check failed:", err);
    res.redirect("/admin?error=update_check_failed");
  }
});

// ── POST /admin/registration ──────────────────────────────
// Registration switch, allowed e-mail domains and SMTP connection.
router.post("/registration", async (req, res) => {
  const body    = req.body || {};
  const port    = parseInt(body.smtpPort, 10);
  const enabled = body.regEnabled === "1" || body.regEnabled === "true";

  try {
    await setSetting("REG_ENABLED", enabled ? "true" : "false");
    await setSetting("REG_EMAIL_DOMAINS", String(body.regDomains || "").trim() || null);
    await setSetting("SMTP_HOST",   String(body.smtpHost || "").trim() || null);
    await setSetting("SMTP_PORT",   Number.isInteger(port) && port > 0 ? String(port) : null);
    await setSetting("SMTP_SECURE", body.smtpSecure === "1" || body.smtpSecure === "true" ? "true" : "false");
    await setSetting("SMTP_USER",   String(body.smtpUser || "").trim() || null);
    await setSetting("SMTP_FROM",   String(body.smtpFrom || "").trim() || null);

    // Password is write-only: an empty field keeps the current value
    const password = String(body.smtpPassword || "").trim();
    if (password) await setSetting("SMTP_PASSWORD", password);
    if (body.smtpPasswordClear === "1") await setSetting("SMTP_PASSWORD", null);

    invalidateSettingsCache();
    await logAudit(req.user.id, "settings", 0, "REGISTRATION_SETTINGS", {
      enabled,
      domains:  String(body.regDomains || "").trim() || null,
      smtpHost: String(body.smtpHost || "").trim() || null,
    });

    res.redirect("/admin?success=registration_saved");
  } catch (err) {
    console.error("[admin] registration settings save failed:", err);
    res.redirect("/admin?error=registration_save_failed");
  }
});

// ── POST /admin/registration/test ─────────────────────────
router.post("/registration/test", async (req, res) => {
  const to = String(req.body?.testTo || "").trim();
  if (!to) return res.redirect("/admin?error=smtp_no_recipient");

  try {
    await mailer.verify();
    await mailer.sendMail({
      to,
      subject: res.locals.t("admin.registration.testSubject"),
      text:    res.locals.t("admin.registration.testBody"),
    });
    res.redirect("/admin?success=smtp_test_sent");
  } catch (err) {
    console.error("[admin] SMTP test failed:", err.message);
    res.redirect("/admin?error=smtp_test_failed");
  }
});

// ── GET /admin/registrations/:id ──────────────────────────
router.get("/registrations/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const request = await registrationSvc.getRequestById(id);
  if (!request) return res.redirect("/admin?error=registration_not_found");

  const workspaces = await prisma.workspace.findMany({ orderBy: { nameRu: "asc" } });
  res.render("admin/registration-review", {
    request,
    workspaces,
    result: null,
    error:  req.query.error ? res.locals.t("admin.registration.notPending") : null,
  });
});

// ── POST /admin/registrations/:id/approve ─────────────────
router.post("/registrations/:id/approve", async (req, res) => {
  const id = parseInt(req.params.id);
  const workspaces = await prisma.workspace.findMany({ orderBy: { nameRu: "asc" } });

  const result = await registrationSvc.approve(id, req.user.id, {
    role:            req.body.role,
    workspaceIds:    req.body.workspaceIds || [],
    password:        req.body.password || "",
    newWorkspaceName: req.body.newWorkspaceName || null,
  });

  const request = await registrationSvc.getRequestById(id);

  if (!result.ok) {
    const key = result.error === "username_taken"
      ? "admin.registration.errUsernameTaken"
      : result.error === "workspace_required" || result.error === "bad_workspace"
        ? "admin.registration.errWorkspaceRequired"
        : "admin.registration.notPending";

    return res.status(400).render("admin/registration-review", {
      request, workspaces, result: null, error: res.locals.t(key),
    });
  }

  res.render("admin/registration-review", { request, workspaces, result, error: null });
});

// ── POST /admin/registrations/:id/reject ──────────────────
router.post("/registrations/:id/reject", async (req, res) => {
  const id = parseInt(req.params.id);
  const result = await registrationSvc.reject(id, req.user.id, req.body.reason || "");

  if (!result.ok) return res.redirect(`/admin/registrations/${id}?error=not_pending`);
  res.redirect("/admin?success=registration_rejected");
});

module.exports = router;
