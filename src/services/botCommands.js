/**
 * Telegram “/” command lists, scoped by role.
 *
 * Unlinked chats see only /join; a linked account gets the menu commands and
 * administrators additionally get /users. Command lists are published per chat
 * so a regular user never sees admin commands.
 */
const { setTelegramCommands, setTelegramMenuButton } = require("./telegram");
const { bt } = require("./botI18n");
const prisma = require("../utils/prisma");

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

/** Publish the command list of one chat (after linking or a role change). */
async function syncChatCommands(chatId, user = {}) {
  if (!chatId) return false;

  const result = await setTelegramCommands(
    commandsFor(user.language || "ru", user.role === "admin"),
    { chatId },
  );

  // The menu button opens this list
  await setTelegramMenuButton({ chatId });
  return result;
}

/** Default scope (/join only) + the list of every linked account. */
async function syncAllCommands() {
  // Menu button for every chat — unlinked users see only /join inside it
  await setTelegramMenuButton();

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
    await setTelegramMenuButton({ chatId: user.telegramChatId });
  }

  return users.length;
}

module.exports = { commandsFor, syncChatCommands, syncAllCommands };
