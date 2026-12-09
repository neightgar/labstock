const prisma = require("../utils/prisma");
const { sendTelegramMessage } = require("./telegram");
const { getSetting, setSetting } = require("./settings");
const { bt } = require("./botI18n");
const { search } = require("./search");
const { parseChange, applyChange } = require("../utils/unitConverter");
const { logAudit } = require("../middleware/audit");
const { itemLink, pageLink } = require("../utils/appUrl");
const registration = require("./registration");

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

  // One Telegram chat can be linked to a single account
  await prisma.user.updateMany({
    where: { telegramChatId: String(chatId), id: { not: user.id } },
    data: { telegramChatId: null },
  });

  await prisma.user.update({
    where: { id: user.id },
    data: {
      telegramChatId: String(chatId),
      telegramLinkCode: null,
      telegramLinkCodeExpiresAt: null,
    },
  });

  await logAudit(user.id, "user", user.id, "TELEGRAM_LINK", { source: "telegram_bot" });
  return { ok: true, user };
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
  }[error] || "bot.reg.error";
}

async function handleJoinStart(chatId, message, lang) {
  const linked = await getUserByChatId(chatId);
  if (linked) {
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.alreadyLinked"));
    return;
  }

  const pending = await registration.getPendingForChat(chatId);
  if (pending && pending.status === "PENDING") {
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.awaitingAdmin"));
    return;
  }
  if (pending && pending.status === "EMAIL_PENDING") {
    userStates.set(String(chatId), { step: "join_code", lang });
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.askCode", { email: pending.email }));
    return;
  }

  if (!(await registration.isEnabled())) {
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.disabled"));
    return;
  }
  if (!(await registration.isMailConfigured())) {
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.noSmtp"));
    return;
  }

  userStates.set(String(chatId), { step: "join_username", lang });
  await sendTelegramMessage(chatId, bt(lang, "bot.reg.askUsername"));
}

async function handleJoinStep(chatId, text, state, message) {
  const lang  = state.lang || "ru";
  const value = String(text || "").trim();
  const telegramUsername = state.telegramUsername ||
    (message && message.from && message.from.username) || null;

  // Commands are routed as usual — /cancel is handled before this point
  if (value.startsWith("/")) return false;

  if (state.step === "join_username") {
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(value)) {
      await sendTelegramMessage(chatId, bt(lang, "bot.reg.badUsername"));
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
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.askEmail"));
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
      await sendTelegramMessage(chatId, bt(lang, regErrorKey(result.error)));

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

    userStates.delete(String(chatId));
    await sendTelegramMessage(chatId, bt(lang, "bot.reg.submitted"));
    return true;
  }

  return false;
}

// ── Shared formatting helpers ─────────────────────────────

function typeLabel(entityType, lang) {
  return bt(lang, entityType === "consumable" ? "bot.type.consumable" : "bot.type.reagent");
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

/** Template params for the "current state" prompt. */
function stateParams(item, lang) {
  return {
    name: getName(item, lang),
    type: typeLabel(item.entityType, lang),
    qty:  item.quantity,
    unit: item.unit,
  };
}

/** Reagents and consumables the user may edit, matched by RU/EN name. */
async function searchEditableItems(query, wsFilter, limit = 10) {
  const where = {
    deletedAt: null,
    OR: [{ nameRu: { contains: query } }, { nameEn: { contains: query } }],
    ...wsFilter,
  };
  const select = {
    id: true, nameRu: true, nameEn: true, quantity: true, unit: true, workspaceId: true,
  };

  const [reagents, consumables] = await Promise.all([
    prisma.reagent.findMany({ where, select, orderBy: { nameRu: "asc" }, take: limit }),
    prisma.consumable.findMany({ where, select, orderBy: { nameRu: "asc" }, take: limit }),
  ]);

  return [
    ...reagents.map((r) => ({ ...r, entityType: "reagent" })),
    ...consumables.map((c) => ({ ...c, entityType: "consumable" })),
  ]
    .sort((a, b) => a.nameRu.localeCompare(b.nameRu))
    .slice(0, limit);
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
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.currentState", stateParams(candidates[0], lang)));
      return true;
    }

    sess.candidates = candidates;
    sess.step = "select";
    const lines = [bt(lang, "bot.edit.multipleFound")];
    candidates.forEach((c, i) => {
      lines.push(`${i + 1}. ${getName(c, lang)} — ${c.quantity} ${c.unit} (${typeLabel(c.entityType, lang)})`);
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
    await sendTelegramMessage(chatId, bt(lang, "bot.edit.currentState", stateParams(sess.selected, lang)));
    return true;
  }

  // ── step: change ──────────────────────────────────────
  if (sess.step === "change") {
    const parsed = parseChange(text);
    if (!parsed) {
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.badFormat"));
      return true;
    }

    try {
      const newQty = applyChange(
        sess.selected.quantity, sess.selected.unit,
        parsed.sign * parsed.value, parsed.unit,
      );
      sess.change = { newQty };
      sess.step   = "confirm";
      await sendTelegramMessage(chatId, bt(lang, "bot.edit.confirm", {
        name:   getName(sess.selected, lang),
        type:   typeLabel(sess.selected.entityType, lang),
        oldQty: sess.selected.quantity,
        unit:   sess.selected.unit,
        newQty,
      }));
    } catch (err) {
      await sendTelegramMessage(chatId, err.message + "\n" + bt(lang, "bot.edit.currentState", stateParams(sess.selected, lang)));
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

    // Consumables keep an integer quantity
    const newQty = selected.entityType === "consumable"
      ? Math.max(0, Math.round(change.newQty))
      : change.newQty;

    const model = selected.entityType === "consumable" ? prisma.consumable : prisma.reagent;
    await model.update({
      where: { id: selected.id },
      data:  { quantity: newQty },
    });

    await logAudit(user.id, selected.entityType, selected.id, "UPDATE", {
      quantity: { from: selected.quantity, to: newQty },
      source: "telegram_bot",
    });

    await sendTelegramMessage(chatId, bt(lang, "bot.edit.done", {
      name:   getName(selected, lang),
      newQty,
      unit:   selected.unit,
    }));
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
    await sendTelegramMessage(chatId, bt(lang, "bot.start.welcome", { name: user.displayName }));
    return;
  }

  userStates.set(String(chatId), { step: "awaiting_link_code", lang, attempts: 0 });
  await sendTelegramMessage(chatId, bt(lang, "bot.start.askCode"));
}

async function handleLow(chatId, user, lang) {
  const isAdmin  = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  const wmap     = Object.fromEntries(workspaces.map((w) => [w.id, w]));
  const multiWs  = workspaces.length > 1 || isAdmin;
  const where    = wsBotWhere(workspaces, isAdmin);

  const [reagents, consumables] = await Promise.all([
    prisma.reagent.findMany({
      where: { deletedAt: null, minQuantity: { not: null }, ...where },
      select: { id: true, nameRu: true, nameEn: true, quantity: true, minQuantity: true, unit: true, workspaceId: true },
      orderBy: { nameRu: "asc" },
    }),
    prisma.consumable.findMany({
      where: { deletedAt: null, minQuantity: { not: null }, ...where },
      select: { id: true, nameRu: true, nameEn: true, quantity: true, minQuantity: true, unit: true, workspaceId: true },
      orderBy: { nameRu: "asc" },
    }),
  ]);

  const lowReagents    = reagents.filter(r => r.quantity <= r.minQuantity);
  const lowConsumables = consumables.filter(c => c.quantity <= c.minQuantity);

  if (lowReagents.length === 0 && lowConsumables.length === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.low.title") + "\n\n" + bt(lang, "bot.low.empty"));
    return;
  }

  const lines = [bt(lang, "bot.low.title")];

  if (multiWs) {
    const allItems = [
      ...lowReagents.map(r => ({ ...r, _type: "reagent" })),
      ...lowConsumables.map(c => ({ ...c, _type: "consumable" })),
    ];
    const groups = groupByWs(allItems);

    for (const wsId of Object.keys(groups)) {
      const ws = wmap[Number(wsId)];
      lines.push("\n\u{1F4C1} " + (ws ? wsName(ws, lang) : `#${wsId}`));
      const g = groups[wsId];
      const gReagents    = g.filter(i => i._type === "reagent");
      const gConsumables = g.filter(i => i._type === "consumable");
      if (gReagents.length > 0) {
        lines.push(bt(lang, "bot.low.reagents"));
        for (const r of gReagents) {
          lines.push(withLink(`\u2014 ${getName(r, lang)}: ${r.quantity} / ${bt(lang, "bot.notify.min")} ${r.minQuantity} ${r.unit}`, "reagent", r.id));
        }
      }
      if (gConsumables.length > 0) {
        lines.push(bt(lang, "bot.low.consumables"));
        for (const c of gConsumables) {
          lines.push(withLink(`\u2014 ${getName(c, lang)}: ${c.quantity} / ${bt(lang, "bot.notify.min")} ${c.minQuantity} ${c.unit}`, "consumable", c.id));
        }
      }
    }
  } else {
    if (lowReagents.length > 0) {
      lines.push("\n" + bt(lang, "bot.low.reagents"));
      for (const r of lowReagents) {
        lines.push(withLink(`\u2014 ${getName(r, lang)}: ${r.quantity} / ${bt(lang, "bot.notify.min")} ${r.minQuantity} ${r.unit}`, "reagent", r.id));
      }
    }
    if (lowConsumables.length > 0) {
      lines.push("\n" + bt(lang, "bot.low.consumables"));
      for (const c of lowConsumables) {
        lines.push(withLink(`\u2014 ${getName(c, lang)}: ${c.quantity} / ${bt(lang, "bot.notify.min")} ${c.minQuantity} ${c.unit}`, "consumable", c.id));
      }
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

  const [reagents, consumables] = await Promise.all([
    prisma.reagent.findMany({
      where: { deletedAt: null, expiryDate: { not: null, lte: limit }, ...where },
      select: { id: true, nameRu: true, nameEn: true, expiryDate: true, workspaceId: true },
      orderBy: { expiryDate: "asc" },
    }),
    prisma.consumable.findMany({
      where: { deletedAt: null, expiryDate: { not: null, lte: limit }, ...where },
      select: { id: true, nameRu: true, nameEn: true, expiryDate: true, workspaceId: true },
      orderBy: { expiryDate: "asc" },
    }),
  ]);

  if (reagents.length === 0 && consumables.length === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.expiring.title") + "\n\n" + bt(lang, "bot.expiring.empty"));
    return;
  }

  const lines = [bt(lang, "bot.expiring.title")];

  if (multiWs) {
    const allItems = [
      ...reagents.map(r => ({ ...r, _type: "reagent" })),
      ...consumables.map(c => ({ ...c, _type: "consumable" })),
    ];
    const groups = groupByWs(allItems);

    for (const wsId of Object.keys(groups)) {
      const ws = wmap[Number(wsId)];
      lines.push("\n\u{1F4C1} " + (ws ? wsName(ws, lang) : `#${wsId}`));
      const g = groups[wsId];
      const gReagents    = g.filter(i => i._type === "reagent");
      const gConsumables = g.filter(i => i._type === "consumable");
      if (gReagents.length > 0) {
        lines.push(bt(lang, "bot.expiring.reagents"));
        for (const r of gReagents) {
          lines.push(withLink(`\u2014 ${getName(r, lang)}: ${bt(lang, "bot.notify.until")} ${formatDate(r.expiryDate)}`, "reagent", r.id));
        }
      }
      if (gConsumables.length > 0) {
        lines.push(bt(lang, "bot.expiring.consumables"));
        for (const c of gConsumables) {
          lines.push(withLink(`\u2014 ${getName(c, lang)}: ${bt(lang, "bot.notify.until")} ${formatDate(c.expiryDate)}`, "consumable", c.id));
        }
      }
    }
  } else {
    if (reagents.length > 0) {
      lines.push("\n" + bt(lang, "bot.expiring.reagents"));
      for (const r of reagents) {
        lines.push(withLink(`\u2014 ${getName(r, lang)}: ${bt(lang, "bot.notify.until")} ${formatDate(r.expiryDate)}`, "reagent", r.id));
      }
    }
    if (consumables.length > 0) {
      lines.push("\n" + bt(lang, "bot.expiring.consumables"));
      for (const c of consumables) {
        lines.push(withLink(`\u2014 ${getName(c, lang)}: ${bt(lang, "bot.notify.until")} ${formatDate(c.expiryDate)}`, "consumable", c.id));
      }
    }
  }

  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function handleSearch(chatId, query, user, lang) {
  if (!query || query.trim().length < 2) {
    await sendTelegramMessage(chatId, bt(lang, "bot.search.usage"));
    return;
  }

  const isAdmin    = user.role === "admin";
  const workspaces = await getWorkspaces(user);
  const wmap       = Object.fromEntries(workspaces.map((w) => [w.id, w]));
  const multiWs    = workspaces.length > 1 || isAdmin;

  let results;

  if (!multiWs) {
    // Single workspace — simple search with workspace filter
    const fakeUser = { role: "user", activeWorkspaceId: workspaces[0]?.id ?? null };
    results = await search(query.trim(), lang, fakeUser, 5);
  } else if (isAdmin) {
    // Admin — search all data
    results = await search(query.trim(), lang, { role: "admin", activeWorkspaceId: null }, 5);
  } else {
    // Multi-workspace user — search per workspace and merge
    const perWs = await Promise.all(
      workspaces.map((ws) =>
        search(query.trim(), lang, { role: "user", activeWorkspaceId: ws.id }, 3)
          .then((r) => ({ wsId: ws.id, ...r }))
      )
    );
    results = { reagents: [], consumables: [], equipment: [], protocols: [], _perWs: perWs };
    for (const r of perWs) {
      results.reagents.push(...r.reagents);
      results.consumables.push(...r.consumables);
      results.equipment.push(...r.equipment);
      results.protocols.push(...r.protocols);
    }
    results._perWs = perWs;
  }

  const total = results.reagents.length + results.consumables.length +
                results.equipment.length + results.protocols.length;

  if (total === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.search.title", { query }) + "\n\n" + bt(lang, "bot.search.empty"));
    return;
  }

  const lines = [bt(lang, "bot.search.title", { query })];

  if (multiWs && results._perWs) {
    for (const r of results._perWs) {
      const wsTotal = r.reagents.length + r.consumables.length + r.equipment.length + r.protocols.length;
      if (wsTotal === 0) continue;
      const ws = wmap[r.wsId];
      lines.push("\n\u{1F4C1} " + (ws ? wsName(ws, lang) : `#${r.wsId}`));
      if (r.reagents.length > 0) {
        lines.push(bt(lang, "bot.search.reagents"));
        for (const item of r.reagents) lines.push(`\u2014 ${lang === "en" && item.nameEn ? item.nameEn : item.nameRu}`);
      }
      if (r.consumables.length > 0) {
        lines.push(bt(lang, "bot.search.consumables"));
        for (const item of r.consumables) lines.push(`\u2014 ${lang === "en" && item.nameEn ? item.nameEn : item.nameRu}`);
      }
      if (r.equipment.length > 0) {
        lines.push(bt(lang, "bot.search.equipment"));
        for (const item of r.equipment) {
          const label = lang === "en" && item.nameEn ? item.nameEn : item.nameRu;
          lines.push(`\u2014 ${item.model ? `${label} (${item.model})` : label}`);
        }
      }
      if (r.protocols.length > 0) {
        lines.push(bt(lang, "bot.search.protocols"));
        for (const item of r.protocols) lines.push(`\u2014 ${lang === "en" && item.titleEn ? item.titleEn : item.titleRu}`);
      }
    }
  } else {
    if (results.reagents.length > 0) {
      lines.push("\n" + bt(lang, "bot.search.reagents"));
      for (const r of results.reagents) lines.push(`\u2014 ${lang === "en" && r.nameEn ? r.nameEn : r.nameRu}`);
    }
    if (results.consumables.length > 0) {
      lines.push("\n" + bt(lang, "bot.search.consumables"));
      for (const c of results.consumables) lines.push(`\u2014 ${lang === "en" && c.nameEn ? c.nameEn : c.nameRu}`);
    }
    if (results.equipment.length > 0) {
      lines.push("\n" + bt(lang, "bot.search.equipment"));
      for (const e of results.equipment) {
        const label = lang === "en" && e.nameEn ? e.nameEn : e.nameRu;
        lines.push(`\u2014 ${e.model ? `${label} (${e.model})` : label}`);
      }
    }
    if (results.protocols.length > 0) {
      lines.push("\n" + bt(lang, "bot.search.protocols"));
      for (const p of results.protocols) lines.push(`\u2014 ${lang === "en" && p.titleEn ? p.titleEn : p.titleRu}`);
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
      supplier: true, invoiceNumber: true, workspaceId: true,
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
    const parts = [`\u2014 ${getName(item, lang)}: ${item.quantity} ${item.unit}`];
    if (item.supplier) parts.push(item.supplier);
    if (item.invoiceNumber) parts.push(`№${item.invoiceNumber}`);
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

  const [reagents, consumables, equipment, protocols, orders] = await Promise.all([
    prisma.reagent.findMany({
      where: { deletedAt: null, ...where },
      select: { quantity: true, minQuantity: true, expiryDate: true },
    }),
    prisma.consumable.findMany({
      where: { deletedAt: null, ...where },
      select: { quantity: true, minQuantity: true, expiryDate: true },
    }),
    prisma.equipment.count({ where: { deletedAt: null, ...where } }),
    prisma.protocol.count({ where: { deletedAt: null, ...where } }),
    prisma.orderItem.count({ where: { status: "ACTIVE", ...where } }),
  ]);

  const stock    = [...reagents, ...consumables];
  const low      = stock.filter((i) => i.minQuantity != null && i.quantity <= i.minQuantity).length;
  const expiring = stock.filter((i) => i.expiryDate && new Date(i.expiryDate) <= limitDate).length;

  const lines = [
    bt(lang, "bot.stats.title"),
    "",
    bt(lang, "bot.stats.reagents",    { count: reagents.length }),
    bt(lang, "bot.stats.consumables", { count: consumables.length }),
    bt(lang, "bot.stats.equipment",   { count: equipment }),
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
  const match      = { contains: q };

  const [reagents, consumables, equipment, orders] = await Promise.all([
    prisma.reagent.findMany({
      where: {
        deletedAt: null, ...where,
        OR: [
          { catalogNumber: match },
          { supplierCatalogNumber: match },
          { manufacturer: { name: match } },
          { supplier: { name: match } },
        ],
      },
      select: {
        nameRu: true, nameEn: true, catalogNumber: true, quantity: true, unit: true,
        manufacturer: { select: { name: true } },
        supplier: { select: { name: true } },
      },
      take: 8,
    }),
    prisma.consumable.findMany({
      where: {
        deletedAt: null, ...where,
        OR: [
          { catalogNumber: match },
          { supplierCatalogNumber: match },
          { lotNumber: match },
          { manufacturer: { name: match } },
          { supplier: { name: match } },
        ],
      },
      select: {
        nameRu: true, nameEn: true, catalogNumber: true, quantity: true, unit: true,
        manufacturer: { select: { name: true } },
        supplier: { select: { name: true } },
      },
      take: 8,
    }),
    prisma.equipment.findMany({
      where: {
        deletedAt: null, ...where,
        OR: [
          { model: match },
          { serialNumber: match },
          { supplierCatalogNumber: match },
          { manufacturer: { name: match } },
          { supplier: { name: match } },
        ],
      },
      select: {
        nameRu: true, nameEn: true, model: true, serialNumber: true,
        manufacturer: { select: { name: true } },
        supplier: { select: { name: true } },
      },
      take: 8,
    }),
    prisma.orderItem.findMany({
      where: {
        status: "ACTIVE", ...where,
        OR: [
          { catalogNumber: match },
          { supplierCatalogNumber: match },
          { supplier: match },
          { invoiceNumber: match },
          { manufacturer: match },
        ],
      },
      select: {
        nameRu: true, nameEn: true, quantity: true, unit: true,
        supplier: true, invoiceNumber: true, catalogNumber: true,
      },
      take: 8,
    }),
  ]);

  const total = reagents.length + consumables.length + equipment.length + orders.length;

  if (total === 0) {
    await sendTelegramMessage(chatId, bt(lang, "bot.find.title", { query: q }) + "\n\n" + bt(lang, "bot.find.empty"));
    return;
  }

  const detail = (...parts) => parts.filter(Boolean).join(" \u00B7 ");
  const lines  = [bt(lang, "bot.find.title", { query: q })];

  if (reagents.length > 0) {
    lines.push("\n" + bt(lang, "bot.find.reagents"));
    reagents.forEach((r) => {
      lines.push(`\u2014 ${getName(r, lang)}: ${detail(
        r.catalogNumber,
        r.manufacturer && r.manufacturer.name,
        r.supplier && r.supplier.name,
        `${r.quantity} ${r.unit}`,
      )}`);
    });
  }

  if (consumables.length > 0) {
    lines.push("\n" + bt(lang, "bot.find.consumables"));
    consumables.forEach((c) => {
      lines.push(`\u2014 ${getName(c, lang)}: ${detail(
        c.catalogNumber,
        c.manufacturer && c.manufacturer.name,
        c.supplier && c.supplier.name,
        `${c.quantity} ${c.unit}`,
      )}`);
    });
  }

  if (equipment.length > 0) {
    lines.push("\n" + bt(lang, "bot.find.equipment"));
    equipment.forEach((e) => {
      lines.push(`\u2014 ${getName(e, lang)}: ${detail(
        e.model,
        e.serialNumber,
        e.manufacturer && e.manufacturer.name,
        e.supplier && e.supplier.name,
      )}`);
    });
  }

  if (orders.length > 0) {
    lines.push("\n" + bt(lang, "bot.find.orders"));
    orders.forEach((o) => {
      lines.push(`\u2014 ${getName(o, lang)}: ${detail(
        `${o.quantity} ${o.unit}`,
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

    state.attempts = (state.attempts || 0) + 1;
    if (state.attempts > LINK_MAX_ATTEMPTS) {
      userStates.delete(String(chatId));
      await sendTelegramMessage(chatId, bt(lang, "bot.link.tooMany"));
      return true;
    }

    const result = await linkAccountByCode(chatId, text);
    if (result.ok) {
      userStates.delete(String(chatId));
      await sendTelegramMessage(chatId, bt(lang, "bot.link.success", { name: result.user.displayName }));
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
      await sendTelegramMessage(chatId, bt(userLang, "bot.link.success", { name: result.user.displayName }));
    } else {
      await sendTelegramMessage(chatId, bt(langFromMessage(message), linkErrorKey(result.reason)));
    }
    return;
  }

  if (await handleConversationStep(chatId, text, message)) return;

  const user = await getUserByChatId(chatId);
  if (!user) {
    await sendTelegramMessage(chatId, bt(langFromMessage(message), "bot.unauthorized"));
    return;
  }

  const lang = user.language || "ru";

  if (command === "/unlink") {
    const done = await unlinkAccount(chatId, user);
    await sendTelegramMessage(chatId, bt(lang, done ? "bot.unlink.done" : "bot.unlink.notLinked"));
    return;
  }

  // /cancel works everywhere; free text is routed to the active /edit session
  if (command === "/cancel") {
    if (editSessions.has(String(chatId))) await handleEditStep(chatId, "/cancel", user, lang);
    else await sendTelegramMessage(chatId, bt(lang, "bot.edit.nothingToCancel"));
    return;
  }

  if (!command && editSessions.has(String(chatId))) {
    if (await handleEditStep(chatId, text, user, lang)) return;
  }

  switch (command) {
    case "/edit":     await handleEditStart(chatId, lang);              return;
    case "/low":      await handleLow(chatId, user, lang);              return;
    case "/expiring": await handleExpiring(chatId, user, lang);         return;
    case "/orders":   await handleOrders(chatId, user, lang);           return;
    case "/stats":    await handleStats(chatId, user, lang);            return;
    case "/find":     await handleFind(chatId, args, user, lang);       return;
    case "/help":     await handleHelp(chatId, lang);                   return;
    case "/search":   await handleSearch(chatId, args, user, lang);     return;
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
};
