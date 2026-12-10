/**
 * Telegram “/” command lists, scoped by role.
 *
 * Unlinked chats see only /join; a linked account gets the menu commands and
 * administrators additionally get /users. Command lists are published per chat
 * so a regular user never sees admin commands.
 *
 * The persistent command-menu button (blue “Меню” next to the input) is hidden
 * by default: it duplicates the reply keyboard, and Telegram does not let a
 * bot control the separate reply-keyboard toggle icon. Set BOT_COMMAND_MENU=true
 * to publish the command list and the blue menu button again.
 */
const { setTelegramCommands, setTelegramMenuButton } = require("./telegram");
const { bt } = require("./botI18n");
const prisma = require("../utils/prisma");

const SHOW_COMMAND_MENU = process.env.BOT_COMMAND_MENU === "true";

function commandsFor(lang, isAdmin) {
  const commands = [
    { command: "menu",   description: bt(lang, "bot.cmd.menu") },
    { command: "search", description: bt(lang, "bot.cmd.search") },
    { command: "add",    description: bt(lang, "bot.cmd.add") },
    { command: "edit",   description: bt(lang, "bot.cmd.edit") },
    { command: "orders", description: bt(lang, "bot.cmd.orders") },
    { command: "stats",  description: bt(lang, "bot.cmd.stats") },
    { command: "help",   description: bt(lang, "bot.cmd.help") },
  ];
  if (isAdmin) commands.push({ command: "users", description: bt(lang, "bot.cmd.users") });
  return commands;
}

/** Remove the command list and reset the menu button for one chat. */
async function clearChatMenu(chatId) {
  if (!chatId) return false;
  await setTelegramCommands([], { chatId });
  await setTelegramMenuButton({ chatId, type: "default" });
  return true;
}

/** Remove command lists and menu buttons for the default scope and all chats. */
async function clearAllMenus() {
  await setTelegramCommands([]);
  await setTelegramCommands([], { languageCode: "ru" });
  await setTelegramCommands([], { languageCode: "en" });

  const users = await prisma.user.findMany({
    where: { telegramChatId: { not: null } },
    select: { telegramChatId: true },
  });

  for (const user of users) {
    await clearChatMenu(user.telegramChatId);
  }

  return users.length;
}

/** Publish the command list of one chat (after linking or a role change). */
async function syncChatCommands(chatId, user = {}) {
  if (!chatId) return false;
  if (!SHOW_COMMAND_MENU) return clearChatMenu(chatId);

  const result = await setTelegramCommands(
    commandsFor(user.language || "ru", user.role === "admin"),
    { chatId },
  );

  // The menu button opens this list
  await setTelegramMenuButton({ chatId, type: "commands" });
  return result;
}

/** Default scope (/join only) + the list of every linked account. */
async function syncAllCommands() {
  if (!SHOW_COMMAND_MENU) return clearAllMenus();

  // Menu button for every chat — unlinked users see only /join inside it
  await setTelegramMenuButton({ type: "commands" });

  await setTelegramCommands([{ command: "join", description: bt("ru", "bot.cmd.join") }], { languageCode: "ru" });
  await setTelegramCommands([{ command: "join", description: bt("en", "bot.cmd.join") }], { languageCode: "en" });

  const users = await prisma.user.findMany({
    where: { telegramChatId: { not: null } },
    select: { telegramChatId: true, role: true, language: true },
  });

  for (const user of users) {
    await setTelegramCommands(commandsFor(user.language || "ru", user.role === "admin"), {
      chatId: user.telegramChatId,
    });
    await setTelegramMenuButton({ chatId: user.telegramChatId, type: "commands" });
  }

  return users.length;
}

module.exports = { commandsFor, syncChatCommands, syncAllCommands };
