const cron = require("node-cron");
const prisma = require("../utils/prisma");
const { sendTelegramMessage } = require("../services/telegram");
const { bt } = require("../services/botI18n");
const { getSetting } = require("../services/settings");
const { itemLink, pageLink } = require("../utils/appUrl");

const EXPIRY_WINDOW_DAYS  = 7;
const DEFAULT_NOTIFY_CRON = "0 9 * * *"; // daily at 09:00

let job = null;

/**
 * Global switch (BOT_NOTIFY_ENABLED): when it is off, no digest or overdue
 * reminder is ever sent, regardless of the per-user preferences.
 */
async function notificationsEnabled() {
  return (await getSetting("BOT_NOTIFY_ENABLED")) === "true";
}

function formatDate(date) {
  return new Date(date).toISOString().split("T")[0];
}

function getName(item, lang) {
  return (lang === "en" && item.nameEn) ? item.nameEn : item.nameRu;
}

function groupByWs(items) {
  const map = {};
  for (const item of items) {
    const k = item.workspaceId ?? 0;
    if (!map[k]) map[k] = [];
    map[k].push(item);
  }
  return map;
}

/**
 * Quiet hours: both bounds are required (0–23); the window may cross midnight.
 * Returns false when quiet hours are not configured.
 */
function isQuietNow(user) {
  const from = user?.notifyQuietFrom;
  const to   = user?.notifyQuietTo;
  if (from == null || to == null || from === to) return false;

  const hour = new Date().getHours();
  return from < to ? (hour >= from && hour < to) : (hour >= from || hour < to);
}

/** " · https://…" suffix for a message line, empty when APP_URL is not set. */
function linkSuffix(url) {
  return url ? ` \u00B7 ${url}` : "";
}

async function checkOverdueOrders() {
  try {
    if (!(await notificationsEnabled())) return;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const overdueItems = await prisma.orderItem.findMany({
      where: {
        deliveryDate:    { lt: today },
        notifyOnOverdue: true,
        status:          "ACTIVE", // received orders are fulfilled, not overdue
      },
      include: {
        creator: {
          select: {
            id: true, telegramChatId: true, language: true,
            notifyBot: true, notifyOrders: true, notifyQuietFrom: true, notifyQuietTo: true,
          },
        },
      },
    });

    if (overdueItems.length === 0) return;

    // Group by creator
    const byUser = {};
    for (const item of overdueItems) {
      const uid = item.createdBy;
      if (!byUser[uid]) byUser[uid] = { user: item.creator, items: [] };
      byUser[uid].items.push(item);
    }

    for (const { user, items } of Object.values(byUser)) {
      if (!user?.telegramChatId) continue;
      if (user.notifyBot !== true) continue; // opted out in the profile
      if (user.notifyOrders === false) continue;
      if (isQuietNow(user)) continue;

      const lang = user.language || "ru";
      const lines = [lang === "en" ? "⚠️ Delivery overdue:" : "⚠️ Срок поставки истёк:"];

      for (const item of items) {
        lines.push(`• ${getName(item, lang)} | ${item.quantity} ${item.unit} | ${formatDate(item.deliveryDate)}`);
      }

      const ordersUrl = pageLink("orders");
      if (ordersUrl) lines.push("", ordersUrl);

      await sendTelegramMessage(user.telegramChatId, lines.join("\n"));
    }
  } catch (err) {
    console.error("[checkOverdueOrders] Job failed:", err);
  }
}

async function checkInventory() {
  try {
    if (!(await notificationsEnabled())) return;

    const expiryLimit = new Date(Date.now() + EXPIRY_WINDOW_DAYS * 24 * 60 * 60 * 1000);

    // Workspace labels for grouped output
    const allWorkspaces = await prisma.workspace.findMany({ orderBy: { id: "asc" } });
    const wmap = Object.fromEntries(allWorkspaces.map((w) => [w.id, w]));

    // Items that can be low or expiring (across workspaces)
    const [reagents, consumables] = await Promise.all([
      prisma.reagent.findMany({
        where: { deletedAt: null },
        select: {
          id: true, nameRu: true, nameEn: true,
          quantity: true, minQuantity: true, unit: true,
          expiryDate: true, workspaceId: true,
        },
      }),
      prisma.consumable.findMany({
        where: { deletedAt: null },
        select: {
          id: true, nameRu: true, nameEn: true,
          quantity: true, minQuantity: true, unit: true,
          expiryDate: true, workspaceId: true,
        },
      }),
    ]);

    // Linked users who explicitly opted in, with their notification preferences
    const users = await prisma.user.findMany({
      where: { telegramChatId: { not: null }, notifyBot: true },
      select: {
        telegramChatId: true, language: true, role: true,
        notifyLowStock: true, notifyExpiring: true,
        notifyQuietFrom: true, notifyQuietTo: true,
        workspaceMembers: { select: { workspaceId: true } },
      },
    });

    for (const user of users) {
      if (!user.notifyLowStock && !user.notifyExpiring) continue;
      if (isQuietNow(user)) continue;

      const lang   = user.language || "ru";
      const chatId = user.telegramChatId;

      // null = all workspaces (admin)
      let visibleWsIds = null;
      if (user.role !== "admin") {
        visibleWsIds = new Set(user.workspaceMembers.map((m) => m.workspaceId));
        if (visibleWsIds.size === 0) continue;
      }

      const inScope = (item) => visibleWsIds === null || visibleWsIds.has(item.workspaceId);

      const scopedReagents    = reagents.filter(inScope);
      const scopedConsumables = consumables.filter(inScope);

      const lowReagents = user.notifyLowStock
        ? scopedReagents.filter((r) => r.minQuantity != null && r.quantity <= r.minQuantity)
        : [];
      const lowConsumables = user.notifyLowStock
        ? scopedConsumables.filter((c) => c.minQuantity != null && c.quantity <= c.minQuantity)
        : [];
      const expiringReagents = user.notifyExpiring
        ? scopedReagents.filter((r) => r.expiryDate && new Date(r.expiryDate) <= expiryLimit)
        : [];
      const expiringConsumables = user.notifyExpiring
        ? scopedConsumables.filter((c) => c.expiryDate && new Date(c.expiryDate) <= expiryLimit)
        : [];

      const hasAlerts =
        lowReagents.length > 0 || lowConsumables.length > 0 ||
        expiringReagents.length > 0 || expiringConsumables.length > 0;

      if (!hasAlerts) continue;

      const wsCount = visibleWsIds === null ? allWorkspaces.length : visibleWsIds.size;
      const multiWs = wsCount > 1;

      const lines = [bt(lang, "bot.notify.subject")];

      const renderLow = (item, type) =>
        `\u2014 ${getName(item, lang)}: ${item.quantity} / ${bt(lang, "bot.notify.min")} ${item.minQuantity} ${item.unit}` +
        linkSuffix(itemLink(type, item.id));

      const renderExpiring = (item, type) =>
        `\u2014 ${getName(item, lang)}: ${bt(lang, "bot.notify.until")} ${formatDate(item.expiryDate)}` +
        linkSuffix(itemLink(type, item.id));

      if (multiWs) {
        const allLow = [
          ...lowReagents.map((r) => ({ ...r, _type: "reagent" })),
          ...lowConsumables.map((c) => ({ ...c, _type: "consumable" })),
        ];
        const allExpiring = [
          ...expiringReagents.map((r) => ({ ...r, _type: "reagent" })),
          ...expiringConsumables.map((c) => ({ ...c, _type: "consumable" })),
        ];

        const alertWsIds = new Set([
          ...allLow.map((i) => i.workspaceId),
          ...allExpiring.map((i) => i.workspaceId),
        ]);

        for (const wsId of alertWsIds) {
          const ws = wmap[wsId];
          const wsLabel = ws ? (lang === "en" && ws.nameEn ? ws.nameEn : ws.nameRu) : `#${wsId}`;
          lines.push("\n\u{1F4C1} " + wsLabel);

          const wsLow      = allLow.filter((i) => i.workspaceId === wsId);
          const wsExpiring = allExpiring.filter((i) => i.workspaceId === wsId);

          if (wsLow.length > 0) {
            lines.push(bt(lang, "bot.notify.lowStock"));
            wsLow.forEach((item) => lines.push(renderLow(item, item._type)));
          }
          if (wsExpiring.length > 0) {
            lines.push(bt(lang, "bot.notify.expiring"));
            wsExpiring.forEach((item) => lines.push(renderExpiring(item, item._type)));
          }
        }
      } else {
        if (lowReagents.length > 0 || lowConsumables.length > 0) {
          lines.push("\n" + bt(lang, "bot.notify.lowStock"));
          lowReagents.forEach((r) => lines.push(renderLow(r, "reagent")));
          lowConsumables.forEach((c) => lines.push(renderLow(c, "consumable")));
        }
        if (expiringReagents.length > 0 || expiringConsumables.length > 0) {
          lines.push("\n" + bt(lang, "bot.notify.expiring"));
          expiringReagents.forEach((r) => lines.push(renderExpiring(r, "reagent")));
          expiringConsumables.forEach((c) => lines.push(renderExpiring(c, "consumable")));
        }
      }

      await sendTelegramMessage(chatId, lines.join("\n"));
    }
  } catch (err) {
    console.error("[checkInventory] Job failed:", err);
  }
}

/** Cron expression for daily notifications (BOT_NOTIFY_CRON), validated. */
async function getNotifyCron() {
  const value = await getSetting("BOT_NOTIFY_CRON");
  try {
    if (value && cron.validate(value)) return value;
  } catch (_) {
    // invalid cron in settings — fall back to the default
  }
  return DEFAULT_NOTIFY_CRON;
}

/**
 * (Re)schedule the daily job — call it again after BOT_NOTIFY_CRON or
 * BOT_NOTIFY_ENABLED changes. A disabled schedule is not registered at all.
 */
async function startInventoryCheckJob() {
  try {
    if (job) {
      job.stop();
      job = null;
    }

    if (!(await notificationsEnabled())) {
      console.log("[checkInventory] Notifications disabled (BOT_NOTIFY_ENABLED != true). Job not scheduled.");
      return;
    }

    const expression = await getNotifyCron();
    job = cron.schedule(expression, () => {
      checkInventory();
      checkOverdueOrders();
    });

    console.log(`[checkInventory] Notification job scheduled at ${expression}`);
  } catch (err) {
    console.error("[checkInventory] Cannot schedule notification job:", err.message);
  }
}

module.exports = {
  checkInventory,
  checkOverdueOrders,
  startInventoryCheckJob,
  getNotifyCron,
  notificationsEnabled,
};
