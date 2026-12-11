/**
 * Self-registration through the Telegram bot (variant B):
 *
 *   /join → username → display name → e-mail → 6-digit code by e-mail
 *         → request PENDING → admin approves in /admin (role, workspaces, password)
 *
 * Spam protection: registration switch, allowed e-mail domains, e-mail
 * verification, one pending request per chat, 3 codes/hour, 5 code attempts,
 * and the final manual approval by an administrator.
 */
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const prisma = require("../utils/prisma");
const { getSetting } = require("./settings");
const mailer = require("./mailer");
const { bt } = require("./botI18n");
const { sendTelegramMessage } = require("./telegram");
const { logAudit } = require("../middleware/audit");
const { syncChatCommands } = require("./botCommands");
const { appUrl } = require("../utils/appUrl");

const CODE_TTL_MS         = 10 * 60 * 1000;
const MAX_EMAIL_ATTEMPTS  = 5;
const MAX_CODES_PER_HOUR  = 3;
const SALT_ROUNDS         = process.env.NODE_ENV === "production" ? 12 : 10;
const USERNAME_RE         = /^[A-Za-z0-9_.-]{3,32}$/;
const EMAIL_RE            = /^[^@\s]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;
const PASSWORD_ALPHABET   = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";

// ── Settings ──────────────────────────────────────────────

async function isEnabled() {
  return (await getSetting("REG_ENABLED")) === "true";
}

async function isMailConfigured() {
  return mailer.isConfigured();
}

/** Comma-separated list from the admin panel, e.g. "jinr.ru, jinr.com". */
async function getAllowedDomains() {
  const raw = await getSetting("REG_EMAIL_DOMAINS");
  return String(raw || "")
    .split(",")
    .map((value) => value.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

/** false for malformed addresses; empty allowlist means any domain. */
async function isEmailAllowed(email) {
  const value = String(email || "").trim().toLowerCase();
  const match = value.match(EMAIL_RE);
  if (!match) return false;

  const domains = await getAllowedDomains();
  if (domains.length === 0) return true;

  const domain = value.split("@")[1];
  return domains.includes(domain);
}

// ── Helpers ───────────────────────────────────────────────

function hashCode(code, email) {
  return crypto
    .createHash("sha256")
    .update(`${String(code).trim()}:${String(email).toLowerCase()}`)
    .digest("hex");
}

function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

function generatePassword(length = 12) {
  let password = "";
  for (let i = 0; i < length; i += 1) {
    password += PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)];
  }
  return password;
}

/** Username is free when neither a user nor a pending request uses it. */
async function usernameTaken(username) {
  const value = String(username || "").trim();
  if (!USERNAME_RE.test(value)) return true;

  const [user, request] = await Promise.all([
    prisma.user.findUnique({ where: { username: value }, select: { id: true } }),
    prisma.registrationRequest.findFirst({
      where: { username: value, status: { in: ["EMAIL_PENDING", "PENDING"] } },
      select: { id: true },
    }),
  ]);

  return Boolean(user || request);
}

async function countRecentCodes(chatId) {
  const since = new Date(Date.now() - 60 * 60 * 1000);
  return prisma.registrationRequest.count({
    where: { telegramChatId: String(chatId), createdAt: { gte: since } },
  });
}

async function getPendingForChat(chatId) {
  await expireStale(chatId);

  return prisma.registrationRequest.findFirst({
    where: {
      telegramChatId: String(chatId),
      status: { in: ["EMAIL_PENDING", "PENDING"] },
    },
    orderBy: { id: "desc" },
  });
}

/** Close unfinished requests whose e-mail code has expired. */
async function expireStale(chatId) {
  await prisma.registrationRequest.updateMany({
    where: {
      telegramChatId: String(chatId),
      status: "EMAIL_PENDING",
      emailCodeExpiresAt: { lt: new Date() },
    },
    data: { status: "CANCELLED" },
  });
}

async function getRequestById(id) {
  return prisma.registrationRequest.findUnique({ where: { id } });
}

async function listByStatus(status) {
  return prisma.registrationRequest.findMany({
    where: { status },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Drop the unfinished request of a chat (/cancel): the e-mail code stage and a
 * verified request whose workspace has not been chosen yet.
 * Rows are kept for rate limiting.
 */
async function cancelRequest(chatId) {
  await prisma.registrationRequest.updateMany({
    where: {
      telegramChatId: String(chatId),
      OR: [
        { status: "EMAIL_PENDING" },
        { status: "PENDING", verifiedAt: { not: null }, decidedAt: null },
      ],
    },
    data: { status: "CANCELLED" },
  });
}

// ── Flow: create a request and send the code ──────────────

/**
 * Validate the input, store the request as EMAIL_PENDING and send the code.
 * Returns { ok: true, request } or { ok: false, error: <code> }.
 */
async function startRequest({ chatId, telegramUsername, username, displayName, email, language }) {
  if (!(await isEnabled())) return { ok: false, error: "disabled" };
  if (!(await mailer.isConfigured())) return { ok: false, error: "no_smtp" };

  await expireStale(chatId);

  const uname = String(username || "").trim();
  if (!USERNAME_RE.test(uname)) return { ok: false, error: "bad_username" };
  if (await usernameTaken(uname)) return { ok: false, error: "username_taken" };

  const name = String(displayName || "").trim();
  if (name.length < 2 || name.length > 128) return { ok: false, error: "bad_name" };

  const mail = String(email || "").trim().toLowerCase();
  if (!(await isEmailAllowed(mail))) return { ok: false, error: "bad_email" };

  const pending = await getPendingForChat(chatId);
  if (pending) return { ok: false, error: "already_pending" };

  if ((await countRecentCodes(chatId)) >= MAX_CODES_PER_HOUR) {
    return { ok: false, error: "rate_limited" };
  }

  const code = generateCode();
  const request = await prisma.registrationRequest.create({
    data: {
      telegramChatId:     String(chatId),
      telegramUsername:   telegramUsername ? String(telegramUsername).slice(0, 64) : null,
      username:           uname,
      displayName:        name,
      email:              mail,
      language:           language === "en" ? "en" : "ru",
      status:             "EMAIL_PENDING",
      emailCodeHash:      hashCode(code, mail),
      emailCodeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
    },
  });

  try {
    await mailer.sendMail({
      to:      mail,
      subject: bt(request.language, "bot.reg.emailSubject"),
      text:    bt(request.language, "bot.reg.emailBody", {
        code,
        minutes: Math.round(CODE_TTL_MS / 60000),
        app:     appUrl() || "LabStock",
      }),
    });
  } catch (err) {
    // Keep the row (status CANCELLED) so failed deliveries still count towards the hourly limit
    await prisma.registrationRequest.update({
      where: { id: request.id },
      data: { status: "CANCELLED", emailCodeHash: null, emailCodeExpiresAt: null },
    });
    console.error("[registration] e-mail delivery failed:", err.message);
    return { ok: false, error: "mail_failed" };
  }

  return { ok: true, request };
}

// ── Flow: verify the e-mail code ──────────────────────────

/** Confirm the code; the request becomes PENDING and admins are notified. */
async function confirmCode(chatId, rawCode) {
  const request = await prisma.registrationRequest.findFirst({
    where: { telegramChatId: String(chatId), status: "EMAIL_PENDING" },
    orderBy: { id: "desc" },
  });
  if (!request) return { ok: false, error: "no_request" };

  if (request.emailAttempts >= MAX_EMAIL_ATTEMPTS) {
    return { ok: false, error: "too_many_attempts" };
  }
  if (!request.emailCodeExpiresAt || request.emailCodeExpiresAt < new Date()) {
    return { ok: false, error: "code_expired" };
  }

  const expected = String(request.emailCodeHash || "");
  const actual   = hashCode(rawCode, request.email);
  const valid = expected.length === actual.length &&
    crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));

  if (!valid) {
    await prisma.registrationRequest.update({
      where: { id: request.id },
      data: { emailAttempts: { increment: 1 } },
    });
    return { ok: false, error: "code_invalid" };
  }

  const updated = await prisma.registrationRequest.update({
    where: { id: request.id },
    data: {
      status: "PENDING",
      verifiedAt: new Date(),
      emailCodeHash: null,
      emailCodeExpiresAt: null,
    },
  });

  // Self-registration enabled → the e-mail is verified; the employee now picks
  // a workspace (or creates a new one) and the account is created right away.
  if ((await getSetting("REG_ENABLED")) === "true") {
    return { ok: true, request: updated, needsWorkspace: true };
  }

  await notifyAdmins(updated);
  return { ok: true, request: updated, autoApproved: false };
}

/** Tell every administrator with a linked chat that a request is waiting. */
async function notifyAdmins(request) {
  const admins = await prisma.user.findMany({
    where: { role: "admin", telegramChatId: { not: null } },
    select: { telegramChatId: true, language: true },
  });

  for (const admin of admins) {
    await sendTelegramMessage(
      admin.telegramChatId,
      bt(admin.language || "ru", "bot.reg.adminNotify", {
        username: request.username,
        name:     request.displayName,
        email:    request.email,
      }),
    );
  }
}

/**
 * The registrant needs a workspace that does not exist yet: remember the
 * requested name and ask the administrators to create it.
 */
async function requestWorkspace(requestId, name) {
  const request = await prisma.registrationRequest.findUnique({ where: { id: requestId } });
  if (!request || request.status !== "PENDING" || !request.verifiedAt) {
    return { ok: false, error: "not_pending" };
  }

  const value = String(name || "").trim().slice(0, 64);
  if (value.length < 2) return { ok: false, error: "bad_workspace" };

  const updated = await prisma.registrationRequest.update({
    where: { id: request.id },
    data: { requestedWorkspace: value },
  });

  const admins = await prisma.user.findMany({
    where: { role: "admin", telegramChatId: { not: null } },
    select: { telegramChatId: true, language: true },
  });

  for (const admin of admins) {
    await sendTelegramMessage(
      admin.telegramChatId,
      bt(admin.language || "ru", "bot.reg.adminWorkspaceRequest", {
        username:  updated.username,
        email:     updated.email,
        workspace: value,
      }),
    );
  }

  return { ok: true, request: updated };
}

/** Inform administrators that an account was created automatically after verification. */
async function notifyAdminsCreated(user, request, workspace = null) {
  const admins = await prisma.user.findMany({
    where: { role: "admin", telegramChatId: { not: null } },
    select: { telegramChatId: true, language: true },
  });

  for (const admin of admins) {
    await sendTelegramMessage(
      admin.telegramChatId,
      bt(admin.language || "ru", "bot.reg.adminCreated", {
        username:  user.username,
        email:     request.email,
        workspace: workspace ? ((admin.language === "en" && workspace.nameEn) ? workspace.nameEn : workspace.nameRu) : "\u2014",
      }),
    );
  }
}

// ── Admin decision / automatic activation ─────────────────

/**
 * Workspace picked by the registrant: an existing one by id, or a new one
 * created from the given name (a new lab group may not exist yet).
 */
async function resolveRegistrationWorkspace({ workspaceId = null, newWorkspaceName = null } = {}) {
  if (newWorkspaceName) {
    const name = String(newWorkspaceName).trim().slice(0, 64);
    if (name.length < 2) return { ok: false, error: "bad_workspace" };

    const workspace = await prisma.workspace.create({
      data: { nameRu: name, nameEn: name },
    });
    return { ok: true, workspace, created: true };
  }

  const id = parseInt(workspaceId, 10);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "bad_workspace" };

  const workspace = await prisma.workspace.findUnique({ where: { id } });
  if (!workspace) return { ok: false, error: "bad_workspace" };

  return { ok: true, workspace, created: false };
}

/**
 * Finish a verified self-registration: assign the chosen workspace (existing
 * or newly created) and create the account without an administrator decision.
 */
async function completeRegistration(requestId, { workspaceId = null, newWorkspaceName = null } = {}) {
  const request = await prisma.registrationRequest.findUnique({ where: { id: requestId } });
  if (!request || request.status !== "PENDING" || !request.verifiedAt) {
    return { ok: false, error: "not_pending" };
  }

  const existing = await prisma.user.findUnique({ where: { username: request.username } });
  if (existing) return { ok: false, error: "username_taken" };

  const resolved = await resolveRegistrationWorkspace({ workspaceId, newWorkspaceName });
  if (!resolved.ok) return resolved;

  const created = await activateAccount(request, {
    workspaceIds: [resolved.workspace.id],
    notifyUser:   false,
  });

  if (resolved.created) {
    await logAudit(created.user.id, "workspace", resolved.workspace.id, "CREATE", {
      nameRu:  resolved.workspace.nameRu,
      source:  "telegram_registration",
    });
  }

  await notifyAdminsCreated(created.user, request, resolved.workspace);

  return { ...created, workspace: resolved.workspace, workspaceCreated: resolved.created };
}

/** Create the account for a verified request; used by admin approval and auto-registration. */
async function activateAccount(request, { adminId = null, role = "user", workspaceIds = [], password = "", notifyUser = true } = {}) {
  const finalRole     = role === "admin" ? "admin" : "user";
  const plainPassword = String(password || "").length >= 8 ? String(password) : generatePassword();
  const passwordHash  = await bcrypt.hash(plainPassword, SALT_ROUNDS);

  const user = await prisma.user.create({
    data: {
      username:       request.username,
      displayName:    request.displayName,
      passwordHash,
      role:           finalRole,
      language:       request.language || "ru",
      telegramChatId: request.telegramChatId,
    },
  });

  const ids = (Array.isArray(workspaceIds) ? workspaceIds : [workspaceIds])
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0);

  if (finalRole !== "admin" && ids.length > 0) {
    await prisma.workspaceMember.createMany({
      data: ids.map((workspaceId) => ({ userId: user.id, workspaceId })),
    });
  }

  const updated = await prisma.registrationRequest.update({
    where: { id: request.id },
    data: { status: "APPROVED", decidedAt: new Date(), decidedBy: adminId },
  });

  let mailSent = false;
  try {
    await mailer.sendMail({
      to:      request.email,
      subject: bt(request.language || "ru", "bot.reg.approvedSubject"),
      text:    bt(request.language || "ru", "bot.reg.approvedBody", {
        username: user.username,
        password: plainPassword,
        login:    appUrl() ? `${appUrl()}/login` : "/login",
      }),
    });
    mailSent = true;
  } catch (err) {
    console.error("[registration] credential e-mail failed:", err.message);
  }

  if (notifyUser) {
    // The password is delivered twice: by e-mail and in Telegram. Only the
    // bcrypt hash is stored, so this plaintext exists just for this message.
    await sendTelegramMessage(
      request.telegramChatId,
      bt(request.language || "ru", mailSent ? "bot.reg.approvedTg" : "bot.reg.approvedTgNoMail", {
        username: user.username,
        password: plainPassword,
      }),
    );
  }

  // Publish the ready-made menu commands for the new account
  await syncChatCommands(request.telegramChatId, { language: request.language, role: finalRole }).catch(() => {});

  await logAudit(adminId || user.id, "user", user.id, "CREATE", {
    source: adminId ? "telegram_registration" : "telegram_registration_auto",
    requestId: request.id,
    role: finalRole,
    workspaces: ids,
  });

  return { ok: true, user, request: updated, password: plainPassword, mailSent };
}

/**
 * Approve: create the user, assign workspaces (or a newly created one) and
 * send the credentials by e-mail and Telegram.
 */
async function approve(requestId, adminId, {
  role = "user",
  workspaceIds = [],
  password = "",
  newWorkspaceName = null,
} = {}) {
  const request = await prisma.registrationRequest.findUnique({ where: { id: requestId } });
  if (!request || request.status !== "PENDING") return { ok: false, error: "not_pending" };

  const existing = await prisma.user.findUnique({ where: { username: request.username } });
  if (existing) return { ok: false, error: "username_taken" };

  const finalRole = role === "admin" ? "admin" : "user";
  const ids = (Array.isArray(workspaceIds) ? workspaceIds : [workspaceIds])
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0);

  let createdWorkspace = null;

  if (String(newWorkspaceName || "").trim()) {
    const resolved = await resolveRegistrationWorkspace({ newWorkspaceName });
    if (!resolved.ok) return resolved;
    createdWorkspace = resolved.workspace;
  } else if (finalRole !== "admin" && ids.length === 0) {
    return { ok: false, error: "workspace_required" };
  }

  const result = await activateAccount(request, {
    adminId,
    role: finalRole,
    workspaceIds: createdWorkspace ? [createdWorkspace.id] : ids,
    password,
  });

  if (createdWorkspace) {
    await logAudit(adminId, "workspace", createdWorkspace.id, "CREATE", {
      nameRu: createdWorkspace.nameRu,
      requestId: request.id,
      source: "registration_approval",
    });
  }

  return { ...result, workspace: createdWorkspace };
}

/** Reject the request and tell the requester in Telegram. */
async function reject(requestId, adminId, reason = "") {
  const request = await prisma.registrationRequest.findUnique({ where: { id: requestId } });
  if (!request || request.status !== "PENDING") return { ok: false, error: "not_pending" };

  const updated = await prisma.registrationRequest.update({
    where: { id: request.id },
    data: {
      status: "REJECTED",
      decidedAt: new Date(),
      decidedBy: adminId,
      rejectReason: String(reason || "").trim().slice(0, 500) || null,
    },
  });

  await sendTelegramMessage(
    request.telegramChatId,
    bt(request.language || "ru", "bot.reg.rejectedTg"),
  );

  await logAudit(adminId, "user", 0, "REGISTRATION_REJECTED", {
    requestId: request.id,
    username:  request.username,
    reason:    updated.rejectReason,
  });

  return { ok: true, request: updated };
}

module.exports = {
  isEnabled,
  isMailConfigured,
  getAllowedDomains,
  isEmailAllowed,
  usernameTaken,
  getPendingForChat,
  getRequestById,
  listByStatus,
  cancelRequest,
  startRequest,
  confirmCode,
  completeRegistration,
  requestWorkspace,
  approve,
  reject,
  generatePassword,
};
