const prisma = require("../utils/prisma");
const bcrypt = require("bcrypt");
const { sendTelegramMessage } = require("./telegram");
const { getSetting, setSetting } = require("./settings");
const { bt } = require("./botI18n");
const reagentSvc = require("./reagentService");
const cellCultureSvc = require("./cellCultureService");
const locationSvc = require("./locationService");
const { parseChange, applyChange, normalizeUnit } = require("../utils/unitConverter");
const { logAudit } = require("../middleware/audit");
const { itemLink, pageLink } = require("../utils/appUrl");
const registration = require("./registration");
const { syncChatCommands, syncAllCommands } = require("./botCommands");

const POLLING_INTERVAL_MS = 5000;
const EXPIRY_WINDOW_DAYS  = 30; // /expiring command window
const EDIT_TIMEOUT_MS     = 5 * 60 * 1000; // 5 minutes
const MAX_LIST_ITEMS      = 20; // items listed per command

const UPDATE_OFFSET_KEY = "BOT_LAST_UPDATE_ID"; // survives restarts

const userStates  = new Map(); // chatId -> { step, lang }
const editSessions = new Map(); // chatId -> edit state

let lastUpdateId    = 0;
let pollingTimer    = null;
let isPolling       = false;
let activeToken     = null; // set by startTelegramBotPolling

// ── Helpers ───────────────────────────────────────────────

function formatDate(date) {
  return new Date(date).toISOString().split("T")[0];
}

async function getUserByChatId(chatId) {
  return prisma.user.findFirst({
    where: { telegramChatId: String(chatId) },
    include: {
      workspaceMembers: { include: { workspace: true }, orderBy: { assignedAt: "asc" } },
    },
  });
}

/** Best-effort UI language before the account is linked. */
function langFromMessage(message) {
  return message?.from?.language_code === "en" ? "en" : "ru";
}

function getName(item, lang) {
  return (lang === "en" && item.nameEn) ? item.nameEn : item.nameRu;
}

/** Returns workspace list the user should see. Admin: all workspaces. */
async function getWorkspaces(user) {
  if (user.role === "admin") {
    return prisma.workspace.findMany({ orderBy: { id: "asc" } });
  }
  return (user.workspaceMembers || []).map((m) => m.workspace);
}

/** Build Prisma WHERE clause for workspace filtering. */
function wsBotWhere(workspaces, isAdmin) {
  if (isAdmin) return {};
  const ids = workspaces.map((w) => w.id);
  if (ids.length === 0) return { workspaceId: -1 };
  if (ids.length === 1) return { workspaceId: ids[0] };
  return { workspaceId: { in: ids } };
}

/** Workspace display name in the given lang. */
function wsName(ws, lang) {
  return (lang === "en" && ws.nameEn) ? ws.nameEn : ws.nameRu;
}

/** Case-insensitive substring match (works for Cyrillic, unlike SQLite LIKE). */
function matchesQuery(fields, query) {
  const q = String(query || "").toLocaleLowerCase();
  return fields.some((value) => String(value || "").toLocaleLowerCase().includes(q));
}

function distinctExpiryDates(batches) {
  const dates = (batches || [])
    .filter((b) => Number(b.quantity) > 0 && b.expiryDate)
    .map((b) => formatDate(b.expiryDate));
  return [...new Set(dates)].sort();
}

/** Reagent line for bot search: total quantity + workspace + multiple-expiry warning. */
function reagentSearchLine(item, lang) {
  const ws = item.workspace ? wsName(item.workspace, lang) : `#${item.workspaceId}`;
  const dates = distinctExpiryDates(item.batches);
  let line = `\u2014 ${getName(item, lang)}: ${item.quantity}${item.unit ? ` ${item.unit}` : ""} (${ws})`;
  if (dates.length > 1) {
    line += `\n   \u26A0 ${bt(lang, "bot.search.multipleDates", { dates: dates.join(", ") })}`;
  }
  return line;
}

/** Cell culture line for bot search: culture, cell, passage, freeze date + workspace. */
function cellCultureSearchLine(item, lang) {
  const ws = item.workspace ? wsName(item.workspace, lang) : `#${item.workspaceId}`;
  const line = bt(lang, "bot.search.cellCultureLine", {
    culture: item.culture,
    cell: item.cell,
    passage: item.passage,
    frozenAt: item.frozenAt ? formatDate(item.frozenAt) : "\u2014",
    ws,
  });
  return withLink(line, "cellCulture", item.id);
}

/** Group an array of items by workspaceId. */
function groupByWs(items) {
  const map = {};
  for (const item of items) {
    const k = item.workspaceId ?? 0;
    if (!map[k]) map[k] = [];
    map[k].push(item);
  }
  return map;
}

// ── Telegram API ──────────────────────────────────────────

async function telegramRequest(method, body) {
  if (!activeToken) return null;

  try {
    const response = await fetch(`https://api.telegram.org/bot${activeToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const text = await response.text();
      console.error(`[Telegram] ${method} error: ${response.status} ${text}`);
      return null;
    }
    return response.json();
  } catch (err) {
    console.error(`[Telegram] ${method} failed:`, err);
    return null;
  }
}

async function answerCallbackQuery(id) {
  await telegramRequest("answerCallbackQuery", { callback_query_id: id });
}

// ── Telegram linking (one-time code from the web profile) ─

const LINK_MAX_ATTEMPTS = 5;
const PASSWORD_LINK_MAX_ATTEMPTS = 5;

function normalizeLinkCode(raw) {
  return String(raw || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/**
 * Link a Telegram chat to an account using a one-time code generated in the
 * web profile. Codes are case-insensitive and expire after 15 minutes.
 */
async function linkAccountByCode(chatId, rawCode) {
  const code = normalizeLinkCode(rawCode);
  if (code.length < 6 || code.length > 12) return { ok: false, reason: "invalid" };

  const user = await prisma.user.findFirst({
    where: {
      telegramLinkCode: code,
      telegramLinkCodeExpiresAt: { gt: new Date() },
    },
  });

  if (!user) {
    const stale = await prisma.user.findFirst({ where: { telegramLinkCode: code } });
    return { ok: false, reason: stale ? "expired" : "invalid" };
  }

  const linkedUser = await bindChatToUser(chatId, user, "telegram_bot");
  return { ok: true, user: linkedUser };
}

/**
 * Bind a private Telegram chat to an account: one chat belongs to a single
 * account, and an account is linked to a single chat at a time.
 */
async function bindChatToUser(chatId, user, source) {
  await prisma.user.updateMany({
    where: { telegramChatId: String(chatId), id: { not: user.id } },
    data: { telegramChatId: null },
  });

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      telegramChatId: String(chatId),
      telegramLinkCode: null,
      telegramLinkCodeExpiresAt: null,
    },
  });

  await logAudit(user.id, "user", user.id, "TELEGRAM_LINK", { source });
  return updated;
}

/**
 * Link an existing account (for example, one created by an administrator)
 * using its username and web password. Used when /join receives a login that
 * already exists in the database.
 */
async function linkAccountByPassword(chatId, userId, password) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return { ok: false, reason: "missing" };

  const valid = await bcrypt.compare(String(password || ""), user.passwordHash);
  if (!valid) return { ok: false, reason: "password" };

  const updated = await bindChatToUser(chatId, user, "telegram_bot_password");
  return { ok: true, user: updated };
}

/** Remove the Telegram link from the current account. */
async function unlinkAccount(chatId, user) {
  if (!user || !user.telegramChatId) return false;

  await prisma.user.update({
    where: { id: user.id },
    data: { telegramChatId: null, telegramLinkCode: null, telegramLinkCodeExpiresAt: null },
  });

  await logAudit(user.id, "user", user.id, "TELEGRAM_UNLINK", { chatId: String(chatId) });
  return true;
}

function linkErrorKey(reason) {
  return reason === "expired" ? "bot.link.expired" : "bot.link.invalid";
}

// ── /join (self-registration) ─────────────────────────────

function regErrorKey(error) {
  return {
    disabled:          "bot.reg.disabled",
    no_smtp:           "bot.reg.noSmtp",
    bad_username:      "bot.reg.badUsername",
    username_taken:    "bot.reg.usernameTaken",
    bad_name:          "bot.reg.badName",
    bad_email:         "bot.reg.badEmail",
    already_pending:   "bot.reg.awaitingAdmin",
    rate_limited:      "bot.reg.rateLimited",
    mail_failed:       "bot.reg.mailFailed",
    no_request:        "bot.reg.noRequest",
    code_invalid:      "bot.reg.codeInvalid",
    code_expired:      "bot.reg.codeExpired",
    too_many_attempts: "bot.reg.tooManyAttempts",
    bad_workspace:     "bot.reg.badWorkspace",
    not_pending:       "bot.reg.noRequest",
  }[error] || "bot.reg.error";
}

/** "jinr.ru, jinr.com" → "@jinr.ru, @jinr.com" for bot prompts. */
function formatDomains(domains) {
  return domains.map((domain) => `@${domain}`).join(", ");
}

/** Empty string when any domain is allowed; otherwise a hint for prompts. */
async function emailDomainsNote(lang) {
  const domains = await registration.getAllowedDomains();
  if (domains.length === 0) return "";
  return bt(lang, "bot.reg.emailDomains", { domains: formatDomains(domains) });
}

/** Add the allowed-domain hint to a registration prompt when configured. */
async function withEmailDomains(lang, key) {
  const base = bt(lang, key);
  const note = await emailDomainsNote(lang);
  return note ? `${base}\n\n${note}` : base;
}

async function handleJoinStart(chatId, message, lang) {
  const linked = await getUserByChatId(chatId);
  if (linked) {
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.alreadyLinked"));
    return;
  }

  const pending = await registration.getPendingForChat(chatId);
  if (pending && pending.status === "PENDING") {
    // Verified, but the workspace was not chosen yet → resume that step;
    // a requested workspace is already waiting for the administrator
    if (pending.verifiedAt && !pending.requestedWorkspace && (await registration.isEnabled())) {
      await startWorkspaceChoice(chatId, lang, pending);
      return;
    }
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.awaitingAdmin"));
    return;
  }
  if (pending && pending.status === "EMAIL_PENDING") {
    userStates.set(String(chatId), { step: "join_code", lang });
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.askCode", { email: pending.email }));
    return;
  }

  // Registration availability is checked after the username is known: an
  // existing account (created by an administrator) can still be linked by
  // password even when self-registration is disabled.
  userStates.set(String(chatId), { step: "join_username", lang });
  await sendTelegramMessage(chatId, bt(lang, "bot.reg.askUsername"));
}

/** Ask the registrant to pick a workspace or create a new one. */
async function startWorkspaceChoice(chatId, lang, request) {
  const workspaces = await prisma.workspace.findMany({
    orderBy: { id: "asc" },
    take: MAX_LIST_ITEMS,
    select: { id: true, nameRu: true, nameEn: true },
  });

  userStates.set(String(chatId), {
    step: "join_workspace",
    lang,
    requestId: request.id,
    workspaces,
    telegramUsername: request.telegramUsername,
  });

  const lines = [bt(lang, "bot.reg.askWorkspace")];
  workspaces.forEach((workspace, index) => lines.push(`${index + 1}. ${wsName(workspace, lang)}`));
  if (workspaces.length === 0) lines.push(bt(lang, "bot.reg.noWorkspacesYet"));
  lines.push("", bt(lang, "bot.reg.askWorkspaceHint"));

  await sendTelegramMessage(chatId, lines.join("\n"));
}

/** Create the account with the chosen workspace (existing or new). */
async function finishWorkspaceChoice(chatId, lang, requestId, choice) {
  const result = await registration.completeRegistration(requestId, choice);

  if (!result.ok) {
    await sendTelegramMessage(chatId, bt(lang, regErrorKey(result.error)));
    if (result.error === "not_pending") userStates.delete(String(chatId));
    return;
  }

  userStates.delete(String(chatId));
  await sendTelegramMessage(chatId, bt(lang, result.mailSent ? "bot.reg.created" : "bot.reg.createdNoMail", {
    username:  result.user.username,
    password:  result.password,
    email:     result.request.email,
    workspace: wsName(result.workspace, lang),
  }));
}

async function handleJoinStep(chatId, text, state, message) {
  const lang  = state.lang || "ru";
  const value = String(text || "").trim();
  const telegramUsername = state.telegramUsername ||
    (message && message.from && message.from.username) || null;

  // Commands are routed as usual — /cancel is handled before this point
  if (value.startsWith("/")) return false;

  if (state.step === "join_password") {
    state.attempts = (state.attempts || 0) + 1;

    if (state.attempts > PASSWORD_LINK_MAX_ATTEMPTS) {
      userStates.delete(String(chatId));
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.tooManyPassword"));
      return true;
    }

    const result = await linkAccountByPassword(chatId, state.userId, value);

    if (!result.ok) {
      if (result.reason === "missing") {
        userStates.delete(String(chatId));
        await sendTelegramMessage(chatId, bt(lang, "bot.reg.existingNotFound"));
        return true;
      }
      if (state.attempts >= PASSWORD_LINK_MAX_ATTEMPTS) {
        userStates.delete(String(chatId));
        await sendTelegramMessage(chatId, bt(lang, "bot.reg.tooManyPassword"));
        return true;
      }
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.wrongPassword", {
        left: PASSWORD_LINK_MAX_ATTEMPTS - state.attempts,
      }));
      return true;
    }

    userStates.delete(String(chatId));
    const userLang = result.user.language || "ru";
    await sendTelegramMessage(chatId, bt(userLang, "bot.link.success", { name: result.user.displayName }), {
      reply_markup: mainKeyboard(userLang, result.user.role === "admin"),
    });
    await syncChatCommands(chatId, result.user);
    return true;
  }

  if (state.step === "join_username") {
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(value)) {
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.badUsername"));
      return true;
    }

    // Administrators may create accounts manually: link such an account by
    // password instead of treating the login as "already taken".
    const existingUser = await prisma.user.findUnique({
      where: { username: value },
      select: { id: true, username: true },
    });
    if (existingUser) {
      userStates.set(String(chatId), {
        step: "join_password",
        lang,
        userId: existingUser.id,
        username: existingUser.username,
        attempts: 0,
      });
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.existingAskPassword", {
        username: existingUser.username,
      }));
      return true;
    }

    if (!(await registration.isEnabled())) {
      userStates.delete(String(chatId));
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.disabled"));
      return true;
    }
    if (!(await registration.isMailConfigured())) {
      userStates.delete(String(chatId));
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.noSmtp"));
      return true;
    }
    if (await registration.usernameTaken(value)) {
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.usernameTaken"));
      return true;
    }

    userStates.set(String(chatId), { ...state, step: "join_name", username: value, telegramUsername });
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.askName"));
    return true;
  }

  if (state.step === "join_name") {
    if (value.length < 2 || value.length > 64) {
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.badName"));
      return true;
    }

    userStates.set(String(chatId), { ...state, step: "join_email", displayName: value, telegramUsername });
    await sendTelegramMessage(chatId, await withEmailDomains(lang, "bot.reg.askEmail"));
    return true;
  }

  if (state.step === "join_email") {
    const result = await registration.startRequest({
      chatId,
      telegramUsername,
      username:         state.username,
      displayName:      state.displayName,
      email:            value,
      language:         lang,
    });

    if (!result.ok) {
      const errorText = result.error === "bad_email"
        ? await withEmailDomains(lang, "bot.reg.badEmail")
        : bt(lang, regErrorKey(result.error));
      await sendTelegramMessage(chatId, errorText);

      if (["bad_username", "username_taken"].includes(result.error)) {
        userStates.set(String(chatId), { step: "join_username", lang, telegramUsername });
      } else if (["disabled", "no_smtp", "already_pending", "rate_limited", "mail_failed"].includes(result.error)) {
        userStates.delete(String(chatId));
      }
      return true;
    }

    userStates.set(String(chatId), { ...state, step: "join_code", email: value });
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.codeSent", {
      email: value,
      minutes: 10,
    }));
    return true;
  }

  if (state.step === "join_code") {
    const result = await registration.confirmCode(chatId, value);

    if (!result.ok) {
      await sendTelegramMessage(chatId, bt(lang, regErrorKey(result.error)));

      if (["code_expired", "too_many_attempts", "no_request"].includes(result.error)) {
        userStates.delete(String(chatId));
        await registration.cancelRequest(chatId);
      }
      return true;
    }

    // Self-registration: the employee chooses the workspace himself
    if (result.needsWorkspace) {
      await startWorkspaceChoice(chatId, lang, result.request);
      return true;
    }

    userStates.delete(String(chatId));
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.submitted", {
      username: result.request.username,
      email:    result.request.email,
    }));
    return true;
  }

  if (state.step === "join_workspace") {
    const workspaces = state.workspaces || [];
    const index = parseInt(value, 10);
    const isNumber = /^\d+$/.test(value);

    // A number must point at an existing workspace
    if (isNumber) {
      if (index >= 1 && index <= workspaces.length) {
        await finishWorkspaceChoice(chatId, lang, state.requestId, {
          workspaceId: workspaces[index - 1].id,
        });
      } else {
        await sendTelegramMessage(chatId, bt(lang, "bot.reg.badWorkspace"));
      }
      return true;
    }

    // Any other text is a request for a workspace that does not exist yet:
    // an administrator creates it and attaches the employee
    if (value.length >= 2 && value.length <= 64) {
      const result = await registration.requestWorkspace(state.requestId, value);

      if (!result.ok) {
        await sendTelegramMessage(chatId, bt(lang, regErrorKey(result.error)));
        if (result.error === "not_pending") userStates.delete(String(chatId));
        return true;
      }

      userStates.delete(String(chatId));
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.workspaceRequested", { workspace: value }));
      return true;
    }

    await sendTelegramMessage(chatId, bt(lang, "bot.reg.badWorkspace"));
    return true;
  }

  return false;
}

// ── Shared formatting helpers ─────────────────────────────

function typeLabel(entityType, lang) {
  if (entityType === "cellCulture") return bt(lang, "bot.type.cellCulture");
  return bt(lang, "bot.type.reagent");
}

/** "text · https://app/entity/id" — link is omitted when APP_URL is not set. */
function withLink(text, entityType, id) {
  const url = itemLink(entityType, id);
  return url ? `${text} \u00B7 ${url}` : text;
}

/** Link to the web search page for a query, or "" when APP_URL is not set. */
function searchUrl(query) {
  const base = pageLink("search");
  return base ? `${base}?q=${encodeURIComponent(query)}` : "";
}

/** Workspace suffix for edit prompts: " (Workspace)" for admins, "" for users. */
function editWorkspaceSuffix(item, lang, showWorkspace = false) {
  if (!showWorkspace) return "";
  const ws = item.workspace ? wsName(item.workspace, lang) : (item.workspaceId ? `#${item.workspaceId}` : "");
  return ws ? ` (${ws})` : "";
}

/** Template params for the "current state" prompt. */
function stateParams(item, lang, { showWorkspace = false } = {}) {
  const mode = item.trackingMode === "PACKAGE" ? "PACKAGE" : "CONTENT";
  return {
    name: getName(item, lang),
    ws:   editWorkspaceSuffix(item, lang, showWorkspace),
    qty:  item.quantity,
    unit: item.unit,
    mode: bt(lang, `reagents.mode.${mode}`),
    examples: mode === "PACKAGE"
      ? bt(lang, "bot.edit.examples.package", { unit: item.unit })
      : bt(lang, "bot.edit.examples.content"),
  };
}

/** Reagents the user may edit, matched case-insensitively by RU/EN name/CAS. */
async function searchEditableItems(query, wsFilter, limit = 10) {
  const rows = await prisma.reagent.findMany({
    where: { deletedAt: null, ...wsFilter },
    select: {
      id: true, nameRu: true, nameEn: true, casNumber: true, quantity: true, unit: true,
      trackingMode: true, workspaceId: true, expiryDate: true, receivedDate: true,
      workspace: { select: { id: true, nameRu: true, nameEn: true } },
      batches: { orderBy: [{ expiryDate: "asc" }, { id: "asc" }] },
    },
    orderBy: { nameRu: "asc" },
    take: 300,
  });

  return rows
    .filter((r) => matchesQuery([r.nameRu, r.nameEn, r.casNumber], query))
    .slice(0, limit)
    .map((r) => ({ ...r, entityType: "reagent" }));
}

function editBatchesFor(selected) {
  const batches = Array.isArray(selected.batches) ? selected.batches : [];
  if (batches.length > 0) return batches;
  return [{
    id: null,
    quantity: selected.quantity,
    expiryDate: selected.expiryDate || null,
    receivedDate: selected.receivedDate || null,
  }];
}

function batchLine(batch, unit, lang) {
  const qty = `${batch.quantity}${unit ? ` ${unit}` : ""}`;
  if (!batch.expiryDate) return qty;
  return `${qty} \u2014 ${bt(lang, "bot.edit.until")} ${formatDate(batch.expiryDate)}`;
}

function buildBatchChange(selected, batch, parsed, lang = "ru") {
  const oldBatchQty = batch.id == null ? Number(selected.quantity || 0) : Number(batch.quantity || 0);
  const trackingMode = selected.trackingMode === "PACKAGE" ? "PACKAGE" : "CONTENT";
  let newBatchQty;

  if (trackingMode === "PACKAGE") {
    if (normalizeUnit(selected.unit) !== normalizeUnit(parsed.unit)) {
      throw new Error(bt(lang, "bot.edit.packageUnitOnly", { unit: selected.unit }));
    }
    newBatchQty = parseFloat((oldBatchQty + parsed.sign * parsed.value).toFixed(6));
    if (newBatchQty < 0) throw new Error(bt(lang, "bot.edit.negative"));
  } else {
    newBatchQty = applyChange(oldBatchQty, selected.unit, parsed.sign * parsed.value, parsed.unit);
  }

  const oldTotal = Number(selected.quantity || 0);
  const newTotal = parseFloat((oldTotal - oldBatchQty + newBatchQty).toFixed(6));
  if (newTotal < 0) throw new Error(bt(lang, "bot.edit.negative"));
  return { batch, parsed, oldBatchQty, newBatchQty, oldTotal, newTotal };
}

// ── /edit state machine ───────────────────────────────────

function clearEditSession(chatId) {
  const sess = editSessions.get(String(chatId));
  if (sess?.timer) clearTimeout(sess.timer);
  editSessions.delete(String(chatId));
}

function resetEditTimer(chatId, lang) {
  const sess = editSessions.get(String(chatId));
  if (!sess) return;
  if (sess.timer) clearTimeout(sess.timer);
  sess.timer = setTimeout(async () => {
    editSessions.delete(String(chatId));
    await sendTelegramMessage(chatId, bt(lang, "bot.edit.timeout"));
  }, EDIT_TIMEOUT_MS);
}

async function handleEditStart(chatId, lang) {
  clearEditSession(chatId);
  editSessions.set(String(chatId), { step: "search", query: "", candidates: [], selected: null, change: null, timer: null });
  resetEditTimer(chatId, lang);
  await sendTelegramMessage(chatId, bt(lang, "bot.edit.askName"));
}

async function handleEditStep(chatId, text, user, lang) {
  const sess = editSessions.get(String(chatId));
  if (!sess) return false;

  const showWorkspace = user?.role === "admin";

  if (text === "/cancel") {
    clearEditSession(chatId);
    await sendTelegramMessage(chatId, bt(lang, "bot.edit.cancelled"));
    return true;
  }

  resetEditTimer(chatId, lang);

  // ── step: search (reagents and consumables) ───────────
  if (sess.step === "search") {
    const query = text.trim();
    const isAdmin    = user.role === "admin";
    const workspaces = await getWorkspaces(user);
    const wsFilter   = wsBotWhere(workspaces, isAdmin);

    const candidates = await searchEditableItems(query, wsFilter);

    if (candidates.length === 0) {
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.notFound"));
      return true;
    }

    if (candidates.length === 1) {
      sess.selected = candidates[0];
      sess.step = "change";
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.currentState", stateParams(candidates[0], lang, { showWorkspace })));
      return true;
    }

    sess.candidates = candidates;
    sess.step = "select";
    const lines = [bt(lang, "bot.edit.multipleFound")];
    candidates.forEach((c, i) => {
      lines.push(`${i + 1}. ${getName(c, lang)} — ${c.quantity} ${c.unit}${editWorkspaceSuffix(c, lang, showWorkspace)}`);
    });
    lines.push(bt(lang, "bot.edit.enterNumber"));
    await sendTelegramMessage(chatId, lines.join("\n"));
    return true;
  }

  // ── step: select ──────────────────────────────────────
  if (sess.step === "select") {
    const n = parseInt(text.trim(), 10);
    if (isNaN(n) || n < 1 || n > sess.candidates.length) {
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.invalidNumber", { max: sess.candidates.length }));
      return true;
    }
    sess.selected = sess.candidates[n - 1];
    sess.step = "change";
    await sendTelegramMessage(chatId, bt(lang, "bot.edit.currentState", stateParams(sess.selected, lang, { showWorkspace })));
    return true;
  }

  // ── step: change ──────────────────────────────────────
  if (sess.step === "change") {
    const parsed = parseChange(text);
    if (!parsed) {
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.badFormat"));
      return true;
    }

    const batches = editBatchesFor(sess.selected);
    if (batches.length > 1) {
      sess.pendingChange = parsed;
      sess.candidates = batches;
      sess.step = "batch_select";
      const lines = [bt(lang, "bot.edit.selectBatch", { name: getName(sess.selected, lang) })];
      batches.forEach((batch, i) => {
        lines.push(`${i + 1}. ${batchLine(batch, sess.selected.unit, lang)}`);
      });
      lines.push(bt(lang, "bot.edit.enterNumber"));
      await sendTelegramMessage(chatId, lines.join("\n"));
      return true;
    }

    try {
      sess.change = buildBatchChange(sess.selected, batches[0], parsed, lang);
      sess.step   = "confirm";
      const ch = sess.change;
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.confirmBatch", {
        name:      getName(sess.selected, lang),
        oldBatch: ch.oldBatchQty,
        newBatch: ch.newBatchQty,
        expiry:   ch.batch.expiryDate ? formatDate(ch.batch.expiryDate) : "\u2014",
        oldQty:   ch.oldTotal,
        newQty:   ch.newTotal,
        unit:     sess.selected.unit,
      }));
    } catch (err) {
      await sendTelegramMessage(chatId, err.message + "\n" + bt(lang, "bot.edit.currentState", stateParams(sess.selected, lang, { showWorkspace })));
    }
    return true;
  }

  // ── step: choose batch when expiry dates differ ───────
  if (sess.step === "batch_select") {
    const n = parseInt(text.trim(), 10);
    const batches = sess.candidates || [];
    if (isNaN(n) || n < 1 || n > batches.length) {
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.invalidNumber", { max: batches.length }));
      return true;
    }
    try {
      sess.change = buildBatchChange(sess.selected, batches[n - 1], sess.pendingChange, lang);
      sess.step = "confirm";
      const ch = sess.change;
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.confirmBatch", {
        name:      getName(sess.selected, lang),
        oldBatch: ch.oldBatchQty,
        newBatch: ch.newBatchQty,
        expiry:   ch.batch.expiryDate ? formatDate(ch.batch.expiryDate) : "\u2014",
        oldQty:   ch.oldTotal,
        newQty:   ch.newTotal,
        unit:     sess.selected.unit,
      }));
    } catch (err) {
      await sendTelegramMessage(chatId, err.message);
      sess.step = "change";
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.currentState", stateParams(sess.selected, lang, { showWorkspace })));
    }
    return true;
  }

  // ── step: confirm ─────────────────────────────────────
  if (sess.step === "confirm") {
    const answer = text.trim().toLowerCase();
    const isYes  = answer === "да" || answer === "yes";
    const isNo   = answer === "нет" || answer === "no";

    if (!isYes && !isNo) {
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.confirmHint"));
      return true;
    }

    if (isNo) {
      clearEditSession(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.cancelled"));
      return true;
    }

    const { selected, change } = sess;
    clearEditSession(chatId);

    try {
      if (change.batch.id == null) {
        // Legacy reagent without batch rows: create one with the new quantity.
        await reagentSvc.update(selected.id, { quantity: change.newBatchQty }, user);
      } else {
        await reagentSvc.updateBatchQuantity({
          reagentId: selected.id,
          batchId: change.batch.id,
          quantity: change.newBatchQty,
        });
      }
    } catch (err) {
      await sendTelegramMessage(chatId, err.message || "Ошибка обновления");
      return true;
    }

    await logAudit(user.id, "reagent", selected.id, "UPDATE", {
      quantity: { from: change.oldTotal, to: change.newTotal },
      batchId: change.batch.id,
      batchQuantity: { from: change.oldBatchQty, to: change.newBatchQty },
      source: "telegram_bot",
    });

    await sendTelegramMessage(chatId, bt(lang, "bot.edit.done", {
      name:   getName(selected, lang),
      newQty: change.newTotal,
      unit:   selected.unit,
    }));
    return true;
  }

  return false;
}

// ── Menu (reply keyboard) ─────────────────────────────────
//
// The bot is operated with buttons instead of commands. Button labels are
// localized; `menuAction()` maps a tapped label back to an internal action.
// Unlinked chats only see the “/join” button.

const SALT_ROUNDS      = process.env.NODE_ENV === "production" ? 12 : 10;
const MENU_TIMEOUT_MS  = 10 * 60 * 1000;

const MENU_LABELS = [
  "join", "search", "add", "addReagent", "addCellCulture", "edit",
  "orders", "ordersActive", "ordersNew", "stats", "users",
  "usersList", "usersAdd", "usersDelete", "usersRoleUser", "usersRoleAdmin",
  "help", "back", "hide",
];

const menuStates = new Map(); // chatId -> { step, lang, data, timer }

/** Localized button label → internal action name (or null for free text). */
function menuAction(text) {
  const value = String(text || "").trim();
  if (!value) return null;

  for (const key of MENU_LABELS) {
    for (const lang of ["ru", "en"]) {
      if (bt(lang, `bot.menu.${key}`) === value) return key;
    }
  }
  return null;
}

function replyKeyboard(rows) {
  return {
    keyboard: rows.map((row) => row.map((label) => ({ text: label }))),
    resize_keyboard: true,
    // Do not set `is_persistent`: Telegram then keeps its keyboard toggle icon
    // available, so the panel can be expanded and collapsed, like home-apothecary.
  };
}

function joinKeyboard() {
  return replyKeyboard([["/join"]]);
}

function mainKeyboard(lang, isAdmin) {
  const rows = [
    [bt(lang, "bot.menu.search"), bt(lang, "bot.menu.add")],
    [bt(lang, "bot.menu.edit"),   bt(lang, "bot.menu.orders")],
    [bt(lang, "bot.menu.stats"),  bt(lang, "bot.menu.help")],
  ];
  if (isAdmin) rows.push([bt(lang, "bot.menu.users")]);
  rows.push([bt(lang, "bot.menu.hide")]);
  return replyKeyboard(rows);
}

function addKeyboard(lang) {
  return replyKeyboard([
    [bt(lang, "bot.menu.addReagent")],
    [bt(lang, "bot.menu.addCellCulture")],
    [bt(lang, "bot.menu.back")],
  ]);
}

function ordersKeyboard(lang) {
  return replyKeyboard([
    [bt(lang, "bot.menu.ordersActive"), bt(lang, "bot.menu.ordersNew")],
    [bt(lang, "bot.menu.back")],
  ]);
}

function usersKeyboard(lang) {
  return replyKeyboard([
    [bt(lang, "bot.menu.usersList"), bt(lang, "bot.menu.usersAdd")],
    [bt(lang, "bot.menu.usersDelete"), bt(lang, "bot.menu.back")],
  ]);
}

function clearMenuState(chatId) {
  const state = menuStates.get(String(chatId));
  if (state?.timer) clearTimeout(state.timer);
  menuStates.delete(String(chatId));
}

function setMenuState(chatId, lang, step, data = {}) {
  clearMenuState(chatId);
  menuStates.set(String(chatId), { step, lang, data, timer: null });
  resetMenuTimer(chatId, lang);
}

function resetMenuTimer(chatId, lang) {
  const state = menuStates.get(String(chatId));
  if (!state) return;

  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(async () => {
    menuStates.delete(String(chatId));
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.timeout"));
  }, MENU_TIMEOUT_MS);
}

/** Commands published in the “/” menu for a linked account. */
async function syncTelegramCommands() {
  return syncAllCommands();
}

// ── Menu screens and wizards ──────────────────────────────

async function handleMenu(chatId, user, lang) {
  if (!user) {
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.needJoin"), { reply_markup: joinKeyboard() });
    return;
  }

  await sendTelegramMessage(chatId, bt(lang, "bot.menu.title", { name: user.displayName }), {
    reply_markup: mainKeyboard(lang, user.role === "admin"),
  });
}

function parseNumber(raw) {
  const value = Number(String(raw || "").replace(",", ".").trim());
  return Number.isFinite(value) ? value : NaN;
}

function workspacesLine(workspaces, lang) {
  const lines = [bt(lang, "bot.menu.askWs")];
  workspaces.forEach((ws, i) => lines.push(`${i + 1}. ${wsName(ws, lang)}`));
  return lines.join("\n");
}

// ── /add wizard (reagent / cell culture) ──────────────────

function parseBotDate(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;

  let year, month, day;
  let match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    match = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
    if (!match) return null;
    day = Number(match[1]);
    month = Number(match[2]);
    year = Number(match[3]);
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day) {
    return null;
  }
  return date;
}

function isSkipToken(value) {
  return ["-", "—", "skip", "none", "пропустить", "нет"].includes(String(value || "").trim().toLowerCase());
}

function locationsLine(locations, lang) {
  const lines = [bt(lang, "bot.menu.cellAskLocation")];
  locations.forEach((loc, i) => lines.push(`${i + 1}. ${loc.label || loc.name || loc.nameRu}`));
  return lines.join("\n");
}

async function promptAddWorkspace(chatId, user, lang, state) {
  const isAdmin = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  if (workspaces.length === 0) {
    clearMenuState(chatId);
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.noWorkspace"), {
      reply_markup: mainKeyboard(lang, isAdmin),
    });
    return;
  }
  if (workspaces.length === 1) {
    state.data.workspaceId = workspaces[0].id;
    await finishAdd(chatId, user, lang, state);
    return;
  }
  state.workspaces = workspaces;
  state.step = "add_ws";
  await sendTelegramMessage(chatId, workspacesLine(workspaces, lang));
}

function memberWorkspaceIds(user) {
  return [...new Set((user.workspaceMembers || [])
    .map((m) => Number(m.workspaceId ?? m.workspace?.id))
    .filter((id) => Number.isInteger(id) && id > 0))];
}

/** Regular-user cell culture workspace: automatically selected from membership. */
async function resolveCellCultureWorkspace(user, preferredId = null) {
  const memberIds = memberWorkspaceIds(user);
  const preferred = Number(preferredId);
  if (Number.isInteger(preferred) && preferred > 0 &&
      (user.role === "admin" || memberIds.includes(preferred))) {
    return preferred;
  }
  if (memberIds.length > 0) return memberIds[0];
  if (user.role === "admin") {
    const first = await prisma.workspace.findFirst({ orderBy: { id: "asc" } });
    return first ? first.id : null;
  }
  return null;
}

async function finishCellCultureWithWorkspace(chatId, user, lang, state) {
  if (user.role === "admin") {
    const workspaces = await getWorkspaces(user);
    if (workspaces.length === 0) {
      clearMenuState(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.noWorkspace"), {
        reply_markup: mainKeyboard(lang, true),
      });
      return;
    }
    if (workspaces.length === 1) {
      state.data.workspaceId = workspaces[0].id;
      await finishCellCultureAdd(chatId, user, lang, state);
      return;
    }
    state.workspaces = workspaces;
    state.step = "add_ws";
    await sendTelegramMessage(chatId, workspacesLine(workspaces, lang));
    return;
  }

  const workspaceId = await resolveCellCultureWorkspace(user, state.data.locationWorkspaceId);
  if (!workspaceId) {
    clearMenuState(chatId);
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.noWorkspace"), {
      reply_markup: mainKeyboard(lang, false),
    });
    return;
  }
  state.data.workspaceId = workspaceId;
  await finishCellCultureAdd(chatId, user, lang, state);
}

async function startAdd(chatId, lang, kind = "reagent") {
  setMenuState(chatId, lang, "add_name", { kind });
  const promptKey = kind === "cellCulture" ? "bot.menu.cellAskCulture" : "bot.menu.addAskName";
  const params = kind === "cellCulture" ? {} : { type: typeLabel("reagent", lang) };
  await sendTelegramMessage(chatId, bt(lang, promptKey, params), { reply_markup: addKeyboard(lang) });
}

async function finishAdd(chatId, user, lang, state) {
  const { name, quantity, unit, workspaceId } = state.data;
  const workspaces = await getWorkspaces(user);
  const ws = workspaces.find((w) => w.id === workspaceId);

  const record = await reagentSvc.create({
    nameRu: name,
    nameEn: name,
    quantity,
    unit,
    createdBy: user.id,
    workspaceId,
  }, user);

  await logAudit(user.id, "reagent", record.id, "CREATE", {
    nameRu: name,
    quantity,
    unit,
    workspaceId,
    source: "telegram_bot",
  });

  clearMenuState(chatId);
  const doneText = withLink(bt(lang, "bot.menu.addDone", {
    name,
    qty: quantity,
    unit,
    ws: ws ? wsName(ws, lang) : `#${workspaceId}`,
  }), "reagent", record.id);
  await sendTelegramMessage(chatId, doneText + "\n\n" + bt(lang, "bot.menu.addDoneHint"), {
    reply_markup: mainKeyboard(lang, user.role === "admin"),
  });
}

async function finishCellCultureAdd(chatId, user, lang, state) {
  const { culture, cell, passage, frozenAt, suppliedAt, sampleCount, locationId, workspaceId } = state.data;
  const workspaces = await getWorkspaces(user);
  const ws = workspaces.find((w) => w.id === workspaceId);

  const record = await cellCultureSvc.create({
    locationId,
    cell,
    culture,
    passage,
    frozenAt,
    suppliedAt: suppliedAt || null,
    sampleCount: sampleCount ?? null,
    createdBy: user.id,
    workspaceId,
  }, user);

  await logAudit(user.id, "cell_culture", record.id, "CREATE", {
    culture,
    cell,
    passage,
    locationId,
    workspaceId,
    source: "telegram_bot",
  });

  clearMenuState(chatId);
  await sendTelegramMessage(chatId, withLink(bt(lang, "bot.menu.cellAddDone", {
    culture,
    cell,
    ws: ws ? wsName(ws, lang) : `#${workspaceId}`,
  }), "cellCulture", record.id), { reply_markup: mainKeyboard(lang, user.role === "admin") });
}

// ── /orders → new order wizard ────────────────────────────

async function startNewOrder(chatId, lang) {
  setMenuState(chatId, lang, "order_name", {});
  await sendTelegramMessage(chatId, bt(lang, "bot.menu.orderAskName"), {
    reply_markup: ordersKeyboard(lang),
  });
}

async function finishOrder(chatId, user, lang, state) {
  const { name, quantity, unit, supplier, workspaceId } = state.data;
  const workspaces = await getWorkspaces(user);
  const ws = workspaces.find((w) => w.id === workspaceId);

  const record = await prisma.orderItem.create({
    data: {
      nameRu: name,
      nameEn: name,
      entityType: "manual",
      quantity,
      unit: unit || "",
      supplier: supplier || null,
      status: "ACTIVE",
      createdBy: user.id,
      workspaceId,
    },
  });

  await logAudit(user.id, "order_item", record.id, "CREATE", {
    nameRu: name,
    quantity,
    unit: unit || "",
    workspaceId,
    source: "telegram_bot",
  });

  clearMenuState(chatId);
  await sendTelegramMessage(chatId, bt(lang, "bot.menu.orderDone", {
    name,
    qty: quantity,
    unit: unit || "\u2014",
    ws: ws ? wsName(ws, lang) : `#${workspaceId}`,
  }), { reply_markup: mainKeyboard(lang, user.role === "admin") });
}

// ── /users (administrators only) ──────────────────────────

function roleKeyboard(lang) {
  return replyKeyboard([
    [bt(lang, "bot.menu.usersRoleUser"), bt(lang, "bot.menu.usersRoleAdmin")],
    [bt(lang, "bot.menu.back")],
  ]);
}

function userLine(user, lang) {
  const workspaces = user.role === "admin"
    ? bt(lang, "bot.menu.usersAllWs")
    : (user.workspaceMembers.map((m) => wsName(m.workspace, lang)).join(", ") || "\u2014");
  return `${user.displayName} (@${user.username}, ${user.role}) \u00B7 ${workspaces}`;
}

async function listUsers(chatId, lang) {
  const users = await prisma.user.findMany({
    orderBy: { id: "asc" },
    take: MAX_LIST_ITEMS,
    select: {
      id: true, username: true, displayName: true, role: true,
      workspaceMembers: { select: { workspace: { select: { nameRu: true, nameEn: true } } } },
    },
  });

  if (users.length === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersListEmpty"), { reply_markup: usersKeyboard(lang) });
    return;
  }

  const lines = [bt(lang, "bot.menu.usersListTitle")];
  users.forEach((user, i) => lines.push(`${i + 1}. ${userLine(user, lang)}`));
  await sendTelegramMessage(chatId, lines.join("\n"), { reply_markup: usersKeyboard(lang) });
}

async function startUsersDelete(chatId, adminUser, lang) {
  const users = await prisma.user.findMany({
    where: { id: { not: adminUser.id } },
    orderBy: { id: "asc" },
    take: MAX_LIST_ITEMS,
    select: {
      id: true, username: true, displayName: true, role: true,
      workspaceMembers: { select: { workspace: { select: { nameRu: true, nameEn: true } } } },
    },
  });

  if (users.length === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersListEmpty"), { reply_markup: usersKeyboard(lang) });
    return;
  }

  setMenuState(chatId, lang, "users_delete_pick", {
    users: users.map((user) => ({ id: user.id, username: user.username })),
  });

  const lines = [bt(lang, "bot.menu.usersDeletePick")];
  users.forEach((user, i) => lines.push(`${i + 1}. ${userLine(user, lang)}`));
  await sendTelegramMessage(chatId, lines.join("\n"), { reply_markup: usersKeyboard(lang) });
}

async function createBotUser(chatId, adminUser, lang, state) {
  const { username, displayName, role, workspaceIds = [] } = state.data;
  const password = registration.generatePassword();
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const created = await prisma.user.create({
    data: {
      username,
      displayName,
      passwordHash,
      role,
      language: lang,
    },
  });

  if (role !== "admin" && workspaceIds.length > 0) {
    await prisma.workspaceMember.createMany({
      data: workspaceIds.map((workspaceId) => ({ userId: created.id, workspaceId })),
    });
  }

  await logAudit(adminUser.id, "user", created.id, "CREATE", {
    username,
    role,
    workspaceIds,
    source: "telegram_bot",
  });

  clearMenuState(chatId);
  await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersCreated", {
    username,
    password,
    role: bt(lang, role === "admin" ? "bot.menu.roleAdmin" : "bot.menu.roleUser"),
  }), { reply_markup: mainKeyboard(lang, true) });
}

async function deleteBotUser(chatId, adminUser, lang, target) {
  try {
    // Workspace memberships block the FK; drop them before the account itself
    await prisma.workspaceMember.deleteMany({ where: { userId: target.id } });
    await prisma.user.delete({ where: { id: target.id } });
  } catch (err) {
    console.error("[Telegram] user delete failed:", err.message);
    clearMenuState(chatId);
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersDeleteFailed"), {
      reply_markup: mainKeyboard(lang, true),
    });
    return;
  }

  await logAudit(adminUser.id, "user", target.id, "DELETE", {
    username: target.username,
    source: "telegram_bot",
  });

  clearMenuState(chatId);
  await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersDeleted", { username: target.username }), {
    reply_markup: mainKeyboard(lang, true),
  });
}


// ── Menu routing ──────────────────────────────────────────

const ADMIN_ACTIONS = ["users", "usersList", "usersAdd", "usersDelete", "usersRoleUser", "usersRoleAdmin"];

/** Execute a tapped menu button. Returns true when the action was handled. */
async function handleMenuAction(action, chatId, user, lang) {
  if (!user) {
    if (action === "join") {
      await handleJoinStart(chatId, null, lang);
      return true;
    }
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.needJoin"), { reply_markup: joinKeyboard() });
    return true;
  }

  const isAdmin = user.role === "admin";

  // A menu button always starts a new context
  clearEditSession(chatId);

  if (ADMIN_ACTIONS.includes(action) && !isAdmin) {
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersForbidden"), {
      reply_markup: mainKeyboard(lang, false),
    });
    return true;
  }

  switch (action) {
    case "back":
      clearMenuState(chatId);
      await handleMenu(chatId, user, lang);
      return true;

    case "hide":
      clearMenuState(chatId);
      clearEditSession(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.hidden"), {
        reply_markup: { remove_keyboard: true },
      });
      return true;

    case "search":
      setMenuState(chatId, lang, "search_query");
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.searchPrompt"), {
        reply_markup: mainKeyboard(lang, isAdmin),
      });
      return true;

    case "add":
      clearMenuState(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.addPrompt"), { reply_markup: addKeyboard(lang) });
      return true;

    case "addReagent":
      await startAdd(chatId, lang, "reagent");
      return true;

    case "addCellCulture":
      await startAdd(chatId, lang, "cellCulture");
      return true;

    case "edit":
      clearMenuState(chatId);
      await handleEditStart(chatId, lang);
      return true;

    case "orders":
      clearMenuState(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.ordersPrompt"), {
        reply_markup: ordersKeyboard(lang),
      });
      return true;

    case "ordersActive":
      clearMenuState(chatId);
      await handleOrders(chatId, user, lang);
      return true;

    case "ordersNew":
      await startNewOrder(chatId, lang);
      return true;

    case "stats":
      clearMenuState(chatId);
      await handleStats(chatId, user, lang);
      return true;

    case "help":
      clearMenuState(chatId);
      await handleHelp(chatId, lang);
      return true;

    case "users":
      clearMenuState(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersPrompt"), {
        reply_markup: usersKeyboard(lang),
      });
      return true;

    case "usersList":
      await listUsers(chatId, lang);
      return true;

    case "usersAdd":
      setMenuState(chatId, lang, "user_username", {});
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersAskUsername"), {
        reply_markup: usersKeyboard(lang),
      });
      return true;

    case "usersDelete":
      await startUsersDelete(chatId, user, lang);
      return true;

    case "usersRoleUser":
    case "usersRoleAdmin": {
      const state = menuStates.get(String(chatId));
      if (!state || state.step !== "user_role") {
        await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersPrompt"), {
          reply_markup: usersKeyboard(lang),
        });
        return true;
      }

      const role = action === "usersRoleAdmin" ? "admin" : "user";
      state.data.role = role;

      if (role === "admin") {
        await createBotUser(chatId, user, lang, state);
        return true;
      }

      const workspaces = await getWorkspaces(user);
      if (workspaces.length === 0) {
        clearMenuState(chatId);
        await sendTelegramMessage(chatId, bt(lang, "bot.menu.noWorkspace"), {
          reply_markup: mainKeyboard(lang, true),
        });
        return true;
      }

      state.workspaces = workspaces;
      state.step = "user_ws";
      resetMenuTimer(chatId, lang);
      await sendTelegramMessage(chatId, workspacesLine(workspaces, lang), {
        reply_markup: usersKeyboard(lang),
      });
      return true;
    }

    default:
      return false;
  }
}

// ── Menu wizard steps (free text after a menu action) ─────

async function handleMenuStep(chatId, text, user, lang) {
  const state = menuStates.get(String(chatId));
  if (!state) return false;

  const value = String(text || "").trim();
  if (value.startsWith("/")) return false; // commands keep working

  resetMenuTimer(chatId, lang);
  const isAdmin = user.role === "admin";

  // ── search ────────────────────────────────────────────
  if (state.step === "search_query") {
    clearMenuState(chatId);
    await handleSearch(chatId, value, user, lang);
    return true;
  }

  // ── add: reagent / cell culture ───────────────────────
  if (state.step === "add_name") {
    if (value.length < 2 || value.length > 200) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.badName"));
      return true;
    }
    if (state.data.kind === "cellCulture") {
      state.data.culture = value;
      state.step = "add_cc_cell";
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellAskCell"));
      return true;
    }
    state.data.name = value;
    state.step = "add_qty";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.addAskQty"));
    return true;
  }

  if (state.step === "add_qty") {
    const quantity = parseNumber(value);
    if (!(quantity > 0)) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.addBadQty"));
      return true;
    }
    state.data.quantity = quantity;
    state.step = "add_unit";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.addAskUnit"));
    return true;
  }

  if (state.step === "add_unit") {
    if (!value || value.length > 16) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.addAskUnit"));
      return true;
    }
    state.data.unit = value;
    await promptAddWorkspace(chatId, user, lang, state);
    return true;
  }

  if (state.step === "add_ws") {
    const index = parseInt(value, 10);
    const workspaces = state.workspaces || [];
    if (isNaN(index) || index < 1 || index > workspaces.length) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.badWs"));
      return true;
    }
    state.data.workspaceId = workspaces[index - 1].id;
    if (state.data.kind === "cellCulture") await finishCellCultureAdd(chatId, user, lang, state);
    else await finishAdd(chatId, user, lang, state);
    return true;
  }

  // ── add: cell culture wizard steps ────────────────────
  if (state.step === "add_cc_cell") {
    if (!value || value.length > 100) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellBadCell"));
      return true;
    }
    state.data.cell = value;
    state.step = "add_cc_passage";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellAskPassage"));
    return true;
  }

  if (state.step === "add_cc_passage") {
    if (!value || value.length > 50) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellBadPassage"));
      return true;
    }
    state.data.passage = value;
    state.step = "add_cc_frozen";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellAskFrozenAt"));
    return true;
  }

  if (state.step === "add_cc_frozen") {
    const date = parseBotDate(value);
    if (!date) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellBadDate"));
      return true;
    }
    state.data.frozenAt = date;
    state.step = "add_cc_supplied";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellAskSuppliedAt"));
    return true;
  }

  if (state.step === "add_cc_supplied") {
    let date = null;
    if (!isSkipToken(value)) {
      date = parseBotDate(value);
      if (!date) {
        await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellBadDate"));
        return true;
      }
    }
    state.data.suppliedAt = date;
    state.step = "add_cc_samples";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellAskSampleCount"));
    return true;
  }

  if (state.step === "add_cc_samples") {
    let sampleCount = null;
    if (!isSkipToken(value)) {
      if (!/^\d+$/.test(value)) {
        await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellBadSampleCount"));
        return true;
      }
      sampleCount = Number(value);
    }
    state.data.sampleCount = sampleCount;

    const locations = await locationSvc.getSelectableOptions(user, lang);
    if (locations.length === 0) {
      clearMenuState(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellNoLocations"), {
        reply_markup: mainKeyboard(lang, isAdmin),
      });
      return true;
    }
    if (locations.length === 1) {
      state.data.locationId = locations[0].id;
      state.data.locationWorkspaceId = locations[0].workspaceId ?? null;
      await finishCellCultureWithWorkspace(chatId, user, lang, state);
      return true;
    }
    state.locations = locations;
    state.step = "add_cc_location";
    await sendTelegramMessage(chatId, locationsLine(locations, lang));
    return true;
  }

  if (state.step === "add_cc_location") {
    const index = parseInt(value, 10);
    const locations = state.locations || [];
    if (isNaN(index) || index < 1 || index > locations.length) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cellBadLocation"));
      return true;
    }
    const location = locations[index - 1];
    state.data.locationId = location.id;
    state.data.locationWorkspaceId = location.workspaceId ?? null;
    await finishCellCultureWithWorkspace(chatId, user, lang, state);
    return true;
  }

  // ── orders: create a new one ──────────────────────────
  if (state.step === "order_name") {
    if (value.length < 2 || value.length > 200) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.badName"));
      return true;
    }
    state.data.name = value;
    state.step = "order_qty";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.orderAskQty"));
    return true;
  }

  if (state.step === "order_qty") {
    const quantity = parseNumber(value);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.orderBadQty"));
      return true;
    }
    state.data.quantity = quantity;
    state.step = "order_unit";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.orderAskUnit"));
    return true;
  }

  if (state.step === "order_unit") {
    if (value !== "-" && (!value || value.length > 16)) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.orderAskUnit"));
      return true;
    }
    state.data.unit = value === "-" ? "" : value;
    state.step = "order_supplier";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.orderAskSupplier"));
    return true;
  }

  if (state.step === "order_supplier") {
    state.data.supplier = value === "-" ? "" : value.slice(0, 128);

    const workspaces = await getWorkspaces(user);
    if (workspaces.length === 0) {
      clearMenuState(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.noWorkspace"), {
        reply_markup: mainKeyboard(lang, isAdmin),
      });
      return true;
    }
    if (workspaces.length === 1) {
      state.data.workspaceId = workspaces[0].id;
      await finishOrder(chatId, user, lang, state);
      return true;
    }

    state.workspaces = workspaces;
    state.step = "order_ws";
    await sendTelegramMessage(chatId, workspacesLine(workspaces, lang));
    return true;
  }

  if (state.step === "order_ws") {
    const index = parseInt(value, 10);
    const workspaces = state.workspaces || [];
    if (isNaN(index) || index < 1 || index > workspaces.length) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.badWs"));
      return true;
    }
    state.data.workspaceId = workspaces[index - 1].id;
    await finishOrder(chatId, user, lang, state);
    return true;
  }

  // ── users: create ─────────────────────────────────────
  if (state.step === "user_username") {
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(value)) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.badUsername"));
      return true;
    }
    const existing = await prisma.user.findUnique({ where: { username: value }, select: { id: true } });
    if (existing) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.usernameTaken"));
      return true;
    }
    state.data.username = value;
    state.step = "user_name";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersAskName"));
    return true;
  }

  if (state.step === "user_name") {
    if (value.length < 2 || value.length > 64) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.badName"));
      return true;
    }
    state.data.displayName = value;
    state.step = "user_role";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersAskRole"), {
      reply_markup: roleKeyboard(lang),
    });
    return true;
  }

  if (state.step === "user_ws") {
    const workspaces = state.workspaces || [];
    const picked = value
      .split(/[\s,;]+/)
      .map((part) => parseInt(part, 10))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= workspaces.length);

    const unique = [...new Set(picked)];
    if (unique.length === 0) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.badWs"));
      return true;
    }

    state.data.workspaceIds = unique.map((n) => workspaces[n - 1].id);
    await createBotUser(chatId, user, lang, state);
    return true;
  }

  // ── users: delete ─────────────────────────────────────
  if (state.step === "users_delete_pick") {
    const index = parseInt(value, 10);
    const users = state.data.users || [];
    if (isNaN(index) || index < 1 || index > users.length) {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersBadNumber"));
      return true;
    }

    const target = users[index - 1];
    state.data.target = target;
    state.step = "users_delete_confirm";
    await sendTelegramMessage(chatId, bt(lang, "bot.menu.usersDeleteConfirm", {
      username: target.username,
    }));
    return true;
  }

  if (state.step === "users_delete_confirm") {
    const answer = value.toLowerCase();
    const isYes = ["\u0434\u0430", "yes"].includes(answer);
    const isNo  = ["\u043d\u0435\u0442", "no"].includes(answer);

    if (!isYes && !isNo) {
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.confirmHint"));
      return true;
    }

    if (isNo) {
      clearMenuState(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cancelled"), {
        reply_markup: mainKeyboard(lang, true),
      });
      return true;
    }

    await deleteBotUser(chatId, user, lang, state.data.target);
    return true;
  }


  return false;
}

// ── Command handlers ──────────────────────────────────────

async function handleStart(chatId, message) {
  const user = await getUserByChatId(chatId);
  const lang = user ? (user.language || "ru") : langFromMessage(message);

  if (user) {
    userStates.delete(String(chatId));
    await sendTelegramMessage(chatId, bt(lang, "bot.start.welcome", { name: user.displayName }), {
      reply_markup: mainKeyboard(lang, user.role === "admin"),
    });
    await syncChatCommands(chatId, user);
    return;
  }

  const regEnabled = await registration.isEnabled();
  const domainsNote = regEnabled ? await emailDomainsNote(lang) : "";
  userStates.set(String(chatId), { step: "awaiting_link_code", lang, attempts: 0 });
  await sendTelegramMessage(
    chatId,
    bt(lang, regEnabled ? "bot.start.askCode" : "bot.start.askCodeNoReg") + (domainsNote ? `\n\n${domainsNote}` : ""),
    { reply_markup: joinKeyboard() },
  );
}

async function handleLow(chatId, user, lang) {
  const isAdmin  = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  const wmap     = Object.fromEntries(workspaces.map((w) => [w.id, w]));
  const multiWs  = workspaces.length > 1 || isAdmin;
  const where    = wsBotWhere(workspaces, isAdmin);

  const reagents = await prisma.reagent.findMany({
    where: { deletedAt: null, minQuantity: { not: null }, ...where },
    select: { id: true, nameRu: true, nameEn: true, quantity: true, minQuantity: true, unit: true, workspaceId: true },
    orderBy: { nameRu: "asc" },
  });

  const lowReagents = reagents.filter((r) => r.quantity <= r.minQuantity);

  if (lowReagents.length === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.low.title") + "\n\n" + bt(lang, "bot.low.empty"));
    return;
  }

  const lines = [bt(lang, "bot.low.title")];

  if (multiWs) {
    const groups = groupByWs(lowReagents);
    for (const wsId of Object.keys(groups)) {
      const ws = wmap[Number(wsId)];
      lines.push("\n\u{1F4C1} " + (ws ? wsName(ws, lang) : `#${wsId}`));
      lines.push(bt(lang, "bot.low.reagents"));
      for (const r of groups[wsId]) {
        lines.push(withLink(`\u2014 ${getName(r, lang)}: ${r.quantity} / ${bt(lang, "bot.notify.min")} ${r.minQuantity} ${r.unit}`, "reagent", r.id));
      }
    }
  } else {
    lines.push("\n" + bt(lang, "bot.low.reagents"));
    for (const r of lowReagents) {
      lines.push(withLink(`\u2014 ${getName(r, lang)}: ${r.quantity} / ${bt(lang, "bot.notify.min")} ${r.minQuantity} ${r.unit}`, "reagent", r.id));
    }
  }

  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function handleExpiring(chatId, user, lang) {
  const isAdmin  = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  const wmap     = Object.fromEntries(workspaces.map((w) => [w.id, w]));
  const multiWs  = workspaces.length > 1 || isAdmin;
  const where    = wsBotWhere(workspaces, isAdmin);
  const limit    = new Date(Date.now() + EXPIRY_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const reagents = await prisma.reagent.findMany({
    where: { deletedAt: null, expiryDate: { not: null, lte: limit }, ...where },
    select: { id: true, nameRu: true, nameEn: true, expiryDate: true, workspaceId: true },
    orderBy: { expiryDate: "asc" },
  });

  if (reagents.length === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.expiring.title") + "\n\n" + bt(lang, "bot.expiring.empty"));
    return;
  }

  const lines = [bt(lang, "bot.expiring.title")];

  if (multiWs) {
    const groups = groupByWs(reagents);
    for (const wsId of Object.keys(groups)) {
      const ws = wmap[Number(wsId)];
      lines.push("\n\u{1F4C1} " + (ws ? wsName(ws, lang) : `#${wsId}`));
      lines.push(bt(lang, "bot.expiring.reagents"));
      for (const r of groups[wsId]) {
        lines.push(withLink(`\u2014 ${getName(r, lang)}: ${bt(lang, "bot.notify.until")} ${formatDate(r.expiryDate)}`, "reagent", r.id));
      }
    }
  } else {
    lines.push("\n" + bt(lang, "bot.expiring.reagents"));
    for (const r of reagents) {
      lines.push(withLink(`\u2014 ${getName(r, lang)}: ${bt(lang, "bot.notify.until")} ${formatDate(r.expiryDate)}`, "reagent", r.id));
    }
  }

  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function handleSearch(chatId, query, user, lang) {
  const q = String(query || "").trim();
  if (q.length < 2) {
    await sendTelegramMessage(chatId, bt(lang, "bot.search.usage"));
    return;
  }

  const isAdmin    = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  const where      = wsBotWhere(workspaces, isAdmin);

  const [reagentRows, cellCultureRows, protocolRows] = await Promise.all([
    prisma.reagent.findMany({
      where: { deletedAt: null, ...where },
      select: {
        id: true, nameRu: true, nameEn: true, casNumber: true, formula: true, notes: true,
        quantity: true, unit: true, workspaceId: true,
        workspace: { select: { id: true, nameRu: true, nameEn: true } },
        batches: { select: { quantity: true, expiryDate: true }, orderBy: { expiryDate: "asc" } },
      },
      orderBy: { nameRu: "asc" },
      take: 500,
    }),
    prisma.cellCulture.findMany({
      where: { deletedAt: null, ...where },
      select: {
        id: true, culture: true, cell: true, passage: true, frozenAt: true, workspaceId: true,
        workspace: { select: { id: true, nameRu: true, nameEn: true } },
      },
      orderBy: { frozenAt: "desc" },
      take: 300,
    }),
    prisma.protocol.findMany({
      where: { deletedAt: null, ...where },
      select: { id: true, titleRu: true, titleEn: true, category: true, notes: true },
      orderBy: { updatedAt: "desc" },
      take: 200,
    }),
  ]);

  const results = {
    reagents: reagentRows
      .filter((r) => matchesQuery([r.nameRu, r.nameEn, r.casNumber, r.formula, r.notes], q))
      .slice(0, 8),
    cellCultures: cellCultureRows
      .filter((c) => matchesQuery([c.culture, c.cell, c.passage], q))
      .slice(0, 8),
    protocols: protocolRows
      .filter((p) => matchesQuery([p.titleRu, p.titleEn, p.category, p.notes], q))
      .slice(0, 8),
  };

  const total = results.reagents.length + results.cellCultures.length + results.protocols.length;

  if (total === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.search.title", { query }) + "\n\n" + bt(lang, "bot.search.empty"));
    return;
  }

  const lines = [bt(lang, "bot.search.title", { query })];

  if (results.reagents.length > 0) {
    for (const r of results.reagents) lines.push(reagentSearchLine(r, lang));
  }
  if (results.cellCultures.length > 0) {
    lines.push("\n" + bt(lang, "bot.search.cellCultures"));
    for (const c of results.cellCultures) lines.push(cellCultureSearchLine(c, lang));
  }
  if (results.protocols.length > 0) {
    lines.push("\n" + bt(lang, "bot.search.protocols"));
    for (const p of results.protocols) {
      lines.push(`\u2014 ${lang === "en" && p.titleEn ? p.titleEn : p.titleRu}`);
    }
  }

  const webSearch = searchUrl(query.trim());
  if (webSearch) lines.push("", webSearch);

  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function handleOrders(chatId, user, lang) {
  const isAdmin    = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  const wmap       = Object.fromEntries(workspaces.map((w) => [w.id, w]));
  const multiWs    = workspaces.length > 1 || isAdmin;
  // Received orders are history — the bot reports only active ones
  const where      = { status: "ACTIVE", ...wsBotWhere(workspaces, isAdmin) };

  const items = await prisma.orderItem.findMany({
    where,
    select: {
      nameRu: true, nameEn: true, quantity: true, unit: true,
      supplier: true, invoiceNumber: true, comment: true, workspaceId: true,
    },
    orderBy: { createdAt: "asc" },
    take: MAX_LIST_ITEMS + 1,
  });

  if (items.length === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.orders.title") + "\n\n" + bt(lang, "bot.orders.empty"));
    return;
  }

  const shown = items.slice(0, MAX_LIST_ITEMS);
  const lines = [bt(lang, "bot.orders.title")];

  const renderItem = (item) => {
    const parts = [`\u2014 ${getName(item, lang)}: ${item.quantity}${item.unit ? ` ${item.unit}` : ""}`];
    if (item.supplier) parts.push(item.supplier);
    if (item.invoiceNumber) parts.push(`№${item.invoiceNumber}`);
    if (item.comment) parts.push(`\u{1F4AC} ${String(item.comment).slice(0, 40)}`);
    return parts.join(" \u00B7 ");
  };

  if (multiWs) {
    const groups = groupByWs(shown);
    for (const wsId of Object.keys(groups)) {
      const ws = wmap[Number(wsId)];
      lines.push("\n\u{1F4C1} " + (ws ? wsName(ws, lang) : `#${wsId}`));
      groups[wsId].forEach((item) => lines.push(renderItem(item)));
    }
  } else {
    shown.forEach((item) => lines.push(renderItem(item)));
  }

  if (items.length > MAX_LIST_ITEMS) {
    lines.push("\n" + bt(lang, "bot.list.more", { count: items.length - MAX_LIST_ITEMS }));
  }

  const ordersUrl = pageLink("orders");
  if (ordersUrl) lines.push("", ordersUrl);

  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function handleStats(chatId, user, lang) {
  const isAdmin    = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  const where      = wsBotWhere(workspaces, isAdmin);
  const limitDate  = new Date(Date.now() + EXPIRY_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const [reagents, protocols, orders] = await Promise.all([
    prisma.reagent.findMany({
      where: { deletedAt: null, ...where },
      select: { quantity: true, minQuantity: true, expiryDate: true },
    }),
    prisma.protocol.count({ where: { deletedAt: null, ...where } }),
    prisma.orderItem.count({ where: { status: "ACTIVE", ...where } }),
  ]);

  const low      = reagents.filter((i) => i.minQuantity != null && i.quantity <= i.minQuantity).length;
  const expiring = reagents.filter((i) => i.expiryDate && new Date(i.expiryDate) <= limitDate).length;

  const lines = [
    bt(lang, "bot.stats.title"),
    "",
    bt(lang, "bot.stats.reagents",    { count: reagents.length }),
    bt(lang, "bot.stats.protocols",   { count: protocols }),
    bt(lang, "bot.stats.orders",      { count: orders }),
    "",
    bt(lang, "bot.stats.low",      { count: low }),
    bt(lang, "bot.stats.expiring", { count: expiring }),
  ];

  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function handleFind(chatId, query, user, lang) {
  const q = String(query || "").trim();

  if (q.length < 2) {
    await sendTelegramMessage(chatId, bt(lang, "bot.find.usage"));
    return;
  }

  const isAdmin    = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  const where      = wsBotWhere(workspaces, isAdmin);

  const [reagentRows, orderRows] = await Promise.all([
    prisma.reagent.findMany({
      where: { deletedAt: null, ...where },
      select: {
        id: true, nameRu: true, nameEn: true, casNumber: true, formula: true, notes: true,
        catalogNumber: true, supplierCatalogNumber: true,
        quantity: true, unit: true, workspaceId: true,
        manufacturer: { select: { name: true } },
        supplier: { select: { name: true } },
        workspace: { select: { id: true, nameRu: true, nameEn: true } },
        batches: { select: { quantity: true, expiryDate: true }, orderBy: { expiryDate: "asc" } },
      },
      take: 500,
    }),
    prisma.orderItem.findMany({
      where: { status: "ACTIVE", ...where },
      select: {
        nameRu: true, nameEn: true, quantity: true, unit: true,
        supplier: true, invoiceNumber: true, catalogNumber: true,
      },
      take: 200,
    }),
  ]);

  const reagents = reagentRows
    .filter((r) => matchesQuery([
      r.nameRu, r.nameEn, r.casNumber, r.formula, r.notes, r.catalogNumber, r.supplierCatalogNumber,
      r.manufacturer?.name, r.supplier?.name,
    ], q))
    .slice(0, 8);
  const orders = orderRows
    .filter((o) => matchesQuery([o.nameRu, o.nameEn, o.supplier, o.invoiceNumber, o.catalogNumber], q))
    .slice(0, 8);

  const total = reagents.length + orders.length;

  if (total === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.find.title", { query: q }) + "\n\n" + bt(lang, "bot.find.empty"));
    return;
  }

  const detail = (...parts) => parts.filter(Boolean).join(" \u00B7 ");
  const lines  = [bt(lang, "bot.find.title", { query: q })];

  if (reagents.length > 0) {
    reagents.forEach((r) => {
      lines.push(`${reagentSearchLine(r, lang)}: ${detail(
        r.catalogNumber,
        r.manufacturer && r.manufacturer.name,
        r.supplier && r.supplier.name,
      )}`);
    });
  }

  if (orders.length > 0) {
    lines.push("\n" + bt(lang, "bot.find.orders"));
    orders.forEach((o) => {
      lines.push(`\u2014 ${getName(o, lang)}: ${detail(
        `${o.quantity}${o.unit ? ` ${o.unit}` : ""}`,
        o.supplier,
        o.catalogNumber,
        o.invoiceNumber && `№${o.invoiceNumber}`,
      )}`);
    });
  }

  const webSearch = searchUrl(q);
  if (webSearch) lines.push("", webSearch);

  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function handleHelp(chatId, lang) {
  await sendTelegramMessage(chatId, bt(lang, "bot.help.text"));
}

// ── State machine (account linking) ──────────────────────

async function handleConversationStep(chatId, text, message) {
  const state = userStates.get(String(chatId));
  if (!state) return false;

  if (state.step && state.step.startsWith("join_")) {
    return handleJoinStep(chatId, text, state, message);
  }

  if (state.step === "awaiting_link_code") {
    const lang = state.lang || "ru";

    // A menu button is not a linking code — let the menu router answer
    if (menuAction(text)) return false;

    state.attempts = (state.attempts || 0) + 1;
    if (state.attempts > LINK_MAX_ATTEMPTS) {
      userStates.delete(String(chatId));
      await sendTelegramMessage(chatId, bt(lang, "bot.link.tooMany"));
      return true;
    }

    const result = await linkAccountByCode(chatId, text);
    if (result.ok) {
      userStates.delete(String(chatId));
      const userLang = result.user.language || "ru";
      await sendTelegramMessage(chatId, bt(userLang, "bot.link.success", { name: result.user.displayName }), {
        reply_markup: mainKeyboard(userLang, result.user.role === "admin"),
      });
      await syncChatCommands(chatId, result.user);
      return true;
    }

    await sendTelegramMessage(chatId, bt(lang, linkErrorKey(result.reason)));
    return true;
  }

  return false;
}

// ── Main message processor ────────────────────────────────

/**
 * "/low@labstock_bot arg" → { command: "/low", args: "arg" }
 * Plain text (no slash) → { command: null, args: text }
 */
function parseCommand(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith("/")) return { command: null, args: raw };

  const spaceIdx = raw.search(/\s/);
  const token    = spaceIdx === -1 ? raw : raw.slice(0, spaceIdx);
  const args     = spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();

  // Group chats address the bot as /command@bot_username
  return { command: token.split("@")[0].toLowerCase(), args };
}

async function processMessage(message) {
  const chatId = message.chat && message.chat.id;
  const text   = message.text ? message.text.trim() : "";

  if (!chatId || !text) return;

  const { command, args } = parseCommand(text);

  if (command === "/start") {
    await handleStart(chatId, message);
    return;
  }

  // Self-registration flow (creates a pending request after e-mail verification)
  if (command === "/join") {
    await handleJoinStart(chatId, message, langFromMessage(message));
    return;
  }

  // /cancel aborts an unfinished /join flow before the account exists
  if (command === "/cancel" && String(userStates.get(String(chatId))?.step || "").startsWith("join_")) {
    userStates.delete(String(chatId));
    await registration.cancelRequest(chatId);
    await sendTelegramMessage(chatId, bt(langFromMessage(message), "bot.reg.cancelled"));
    return;
  }

  // /link works before the account is linked (and can rebind a chat)
  if (command === "/link") {
    if (!args) {
      await sendTelegramMessage(chatId, bt(langFromMessage(message), "bot.link.usage"));
      return;
    }

    const result = await linkAccountByCode(chatId, args);
    if (result.ok) {
      userStates.delete(String(chatId));
      const userLang = result.user.language || "ru";
      await sendTelegramMessage(chatId, bt(userLang, "bot.link.success", { name: result.user.displayName }), {
        reply_markup: mainKeyboard(userLang, result.user.role === "admin"),
      });
      await syncChatCommands(chatId, result.user);
    } else {
      await sendTelegramMessage(chatId, bt(langFromMessage(message), linkErrorKey(result.reason)));
    }
    return;
  }

  if (await handleConversationStep(chatId, text, message)) return;

  const user = await getUserByChatId(chatId);
  if (!user) {
    await sendTelegramMessage(chatId, bt(langFromMessage(message), "bot.menu.needJoin"), {
      reply_markup: joinKeyboard(),
    });
    return;
  }

  const lang = user.language || "ru";

  if (command === "/unlink") {
    const done = await unlinkAccount(chatId, user);
    await sendTelegramMessage(chatId, bt(lang, done ? "bot.unlink.done" : "bot.unlink.notLinked"));
    return;
  }

  // Plain text may be a menu button (labels are localized)
  if (!command) {
    const action = menuAction(text);
    if (action) {
      await handleMenuAction(action, chatId, user, lang);
      return;
    }
  }

  // /cancel closes an open wizard or the /edit session
  if (command === "/cancel") {
    if (menuStates.has(String(chatId))) {
      clearMenuState(chatId);
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cancelled"), {
        reply_markup: mainKeyboard(lang, user.role === "admin"),
      });
      return;
    }
    if (editSessions.has(String(chatId))) await handleEditStep(chatId, "/cancel", user, lang);
    else {
      await sendTelegramMessage(chatId, bt(lang, "bot.menu.cancelled"), {
        reply_markup: mainKeyboard(lang, user.role === "admin"),
      });
    }
    return;
  }

  if (!command && menuStates.has(String(chatId))) {
    if (await handleMenuStep(chatId, text, user, lang)) return;
  }

  if (!command && editSessions.has(String(chatId))) {
    if (await handleEditStep(chatId, text, user, lang)) return;
  }

  switch (command) {
    case "/menu":     await handleMenu(chatId, user, lang);                return;
    case "/edit":     await handleEditStart(chatId, lang);                 return;
    case "/add":      await handleMenuAction("add", chatId, user, lang);   return;
    case "/users":    await handleMenuAction("users", chatId, user, lang); return;
    case "/low":      await handleLow(chatId, user, lang);                 return;
    case "/expiring": await handleExpiring(chatId, user, lang);            return;
    case "/orders":   await handleOrders(chatId, user, lang);              return;
    case "/stats":    await handleStats(chatId, user, lang);               return;
    case "/find":     await handleFind(chatId, args, user, lang);          return;
    case "/help":     await handleHelp(chatId, lang);                      return;
    case "/search":
      if (args) await handleSearch(chatId, args, user, lang);
      else await handleMenuAction("search", chatId, user, lang);
      return;
    default: break;
  }

  await sendTelegramMessage(chatId, bt(lang, "bot.unknown"));
}

// ── Polling ───────────────────────────────────────────────

async function pollTelegramUpdates() {
  if (!activeToken) return;
  if (isPolling) return;

  isPolling = true;

  try {
    const url = new URL(`https://api.telegram.org/bot${activeToken}/getUpdates`);
    url.searchParams.set("timeout", "0");
    if (lastUpdateId > 0) url.searchParams.set("offset", String(lastUpdateId));

    const response = await fetch(url);

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[Telegram] getUpdates error: ${response.status} ${errorText}`);
      return;
    }

    const payload = await response.json();
    if (!payload.ok || !Array.isArray(payload.result)) return;

    for (const update of payload.result) {
      lastUpdateId = update.update_id + 1;
      if (update.message)        await processMessage(update.message);
      if (update.callback_query) await answerCallbackQuery(update.callback_query.id);
    }

    // Persist the offset so a restart does not replay already answered messages
    if (payload.result.length > 0) {
      await setSetting(UPDATE_OFFSET_KEY, String(lastUpdateId));
    }
  } catch (err) {
    console.error("[Telegram] Polling failed:", err);
  } finally {
    isPolling = false;
  }
}

async function testTelegramConnectivity(token) {
  if (!token) {
    console.warn("[Telegram] BOT_TOKEN not configured. Bot will not start.");
    return false;
  }

  console.log("[Telegram] Testing connectivity to api.telegram.org...");

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (response.ok) {
      const data = await response.json();
      if (data.ok && data.result) {
        console.log(`[Telegram] Connected as @${data.result.username} (ID: ${data.result.id})`);
        return true;
      }
    }

    const text = await response.text();
    console.error(`[Telegram] API error: ${response.status} ${text}`);
    return false;
  } catch (err) {
    console.error("[Telegram] Cannot reach api.telegram.org:");
    console.error(`[Telegram]   ${err.message}`);
    console.error("[Telegram] Check Docker network / Synology firewall (outbound TCP 443).");
    return false;
  }
}

/**
 * Telegram keeps updates for 24 hours. Without a persisted offset a restart
 * replays old messages (and could repeat an already confirmed /edit).
 * On a fresh start the current backlog is skipped via offset=-1.
 */
async function initUpdateOffset(token) {
  const saved = await getSetting(UPDATE_OFFSET_KEY);
  if (saved) {
    const parsed = parseInt(saved, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      lastUpdateId = parsed;
      return;
    }
  }

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=-1&limit=1`);
    if (!res.ok) return;

    const payload = await res.json();
    const updates = Array.isArray(payload.result) ? payload.result : [];
    const last    = updates[updates.length - 1];

    if (last) {
      lastUpdateId = last.update_id + 1;
      await setSetting(UPDATE_OFFSET_KEY, String(lastUpdateId));
      console.log(`[Telegram] Skipping message backlog up to update ${last.update_id}`);
    }
  } catch (err) {
    console.warn("[Telegram] Cannot initialise update offset:", err.message);
  }
}

async function startTelegramBotPolling() {
  const botActive = await getSetting("BOT_ACTIVE");
  const botToken  = await getSetting("BOT_TOKEN");

  if (botActive !== "true") {
    console.log("[Telegram] Bot disabled (BOT_ACTIVE != true). Skipping start.");
    return;
  }

  const connected = await testTelegramConnectivity(botToken);
  if (!connected) {
    console.warn("[Telegram] Bot will not start — connectivity test failed.");
    return;
  }

  activeToken = botToken;
  await initUpdateOffset(botToken);
  await syncTelegramCommands().catch((err) => {
    console.warn("[Telegram] Command menu sync failed:", err.message);
  });

  pollingTimer = setInterval(() => { pollTelegramUpdates(); }, POLLING_INTERVAL_MS);
  console.log("[Telegram] Bot polling started.");
}

function stopTelegramBotPolling() {
  if (pollingTimer) {
    clearInterval(pollingTimer);
    pollingTimer = null;
    activeToken  = null;
    console.log("[Telegram] Bot polling stopped.");
  }
}

function isBotPolling() {
  return pollingTimer !== null;
}

module.exports = {
  startTelegramBotPolling,
  stopTelegramBotPolling,
  testTelegramConnectivity,
  isBotPolling,
  parseCommand,
  processMessage,
  linkAccountByCode,
  unlinkAccount,
  syncTelegramCommands,
  buildBatchChange,
  editWorkspaceSuffix,
  stateParams,
};
