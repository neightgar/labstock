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

/** Drop the unfinished request of a chat (/cancel). Rows are kept for rate limiting. */
async function cancelRequest(chatId) {
  await prisma.registrationRequest.updateMany({
    where: { telegramChatId: String(chatId), status: "EMAIL_PENDING" },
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

  // Self-registration enabled → the confirmed e-mail code is enough:
  // the account is created immediately, without an administrator decision.
  if ((await getSetting("REG_ENABLED")) === "true") {
    try {
      const created = await activateAccount(updated, {
        workspaceIds: await getRegistrationWorkspaceIds(),
        notifyUser:   false,
      });

      await notifyAdminsCreated(created.user, updated);
      return { ok: true, request: created.request, autoApproved: true, user: created.user };
    } catch (err) {
      console.error("[registration] auto-activation failed:", err.message);
      // fall through: keep the request for a manual decision
    }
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

/** Inform administrators that an account was created automatically after verification. */
async function notifyAdminsCreated(user, request) {
  const admins = await prisma.user.findMany({
    where: { role: "admin", telegramChatId: { not: null } },
    select: { telegramChatId: true, language: true },
  });

  for (const admin of admins) {
    await sendTelegramMessage(
      admin.telegramChatId,
      bt(admin.language || "ru", "bot.reg.adminCreated", {
        username: user.username,
        email:    request.email,
      }),
    );
  }
}

// ── Admin decision / automatic activation ─────────────────

/**
 * Workspaces for accounts created by /join: REG_WORKSPACE_ID when it points at
 * an existing workspace, otherwise the first workspace.
 */
async function getRegistrationWorkspaceIds() {
  const configured = parseInt(await getSetting("REG_WORKSPACE_ID"), 10);
  const workspaces = await prisma.workspace.findMany({ orderBy: { id: "asc" }, select: { id: true } });

  if (workspaces.length === 0) return [];
  if (Number.isInteger(configured) && workspaces.some((ws) => ws.id === configured)) return [configured];
  return [workspaces[0].id];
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
    await sendTelegramMessage(
      request.telegramChatId,
      bt(request.language || "ru", mailSent ? "bot.reg.approvedTg" : "bot.reg.approvedTgNoMail", {
        username: user.username,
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

/** Approve: create the user, assign workspaces, send credentials by e-mail. */
async function approve(requestId, adminId, { role = "user", workspaceIds = [], password = "" } = {}) {
  const request = await prisma.registrationRequest.findUnique({ where: { id: requestId } });
  if (!request || request.status !== "PENDING") return { ok: false, error: "not_pending" };

  const existing = await prisma.user.findUnique({ where: { username: request.username } });
  if (existing) return { ok: false, error: "username_taken" };

  return activateAccount(request, { adminId, role, workspaceIds, password });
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
  approve,
  reject,
  generatePassword,
  getRegistrationWorkspaceIds,
};
