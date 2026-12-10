const { getSetting } = require("./settings");

// Telegram rejects messages longer than 4096 characters; keep a margin
const MAX_MESSAGE_LENGTH = 4000;

/**
 * Publish the bot command list (the “/” menu).
 * scope/language are optional: without them the default scope is replaced.
 */
async function setTelegramCommands(commands, { languageCode = null, chatId = null } = {}) {
  const token = await getSetting("BOT_TOKEN");
  if (!token) return false;

  const payload = { commands };
  if (languageCode) payload.language_code = languageCode;
  if (chatId) {
    payload.scope = { type: "chat", chat_id: /^-?\d+$/.test(String(chatId)) ? Number(chatId) : String(chatId) };
  }

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.error(`[Telegram] setMyCommands error: ${response.status} ${await response.text()}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error("[Telegram] setMyCommands failed:", error);
    return false;
  }
}

/**
 * Split a long plain-text message into chunks the Telegram API accepts.
 * Prefers newline boundaries, falls back to a hard cut when a single line
 * is longer than the limit.
 */
function splitMessage(text, maxLength = MAX_MESSAGE_LENGTH) {
  const source = String(text ?? "");
  if (source.length <= maxLength) return [source];

  const chunks = [];
  let rest = source;

  while (rest.length > maxLength) {
    let cut = rest.lastIndexOf("\n", maxLength);
    if (cut < maxLength * 0.5) cut = maxLength; // no usable newline — hard cut
    chunks.push(rest.slice(0, cut).replace(/\s+$/, ""));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest.trim()) chunks.push(rest);

  return chunks;
}

async function sendTelegramMessage(chatId, text, options = {}) {
  const token = await getSetting("BOT_TOKEN");

  if (!token || !chatId) {
    if (!token) console.warn("[Telegram] BOT_TOKEN not configured. Skipping message send.");
    return;
  }

  for (const chunk of splitMessage(text)) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: chunk, ...options }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[Telegram] sendMessage error: ${response.status} ${errorText}`);
        return; // do not spam the remaining chunks after a hard failure
      }
    } catch (error) {
      console.error("[Telegram] Failed to send message:", error);
      return;
    }
  }
}

/**
 * Configure the bot menu button — the icon next to the message field.
 * Type "commands" opens the published command list (see setTelegramCommands).
 */
async function setTelegramMenuButton({ chatId = null, type = "commands" } = {}) {
  const token = await getSetting("BOT_TOKEN");
  if (!token) return false;

  const payload = { menu_button: { type } };
  if (chatId) {
    payload.chat_id = /^-?\d+$/.test(String(chatId)) ? Number(chatId) : String(chatId);
  }

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/setChatMenuButton`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.error(`[Telegram] setChatMenuButton error: ${response.status} ${await response.text()}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error("[Telegram] setChatMenuButton failed:", error);
    return false;
  }
}

module.exports = {
  sendTelegramMessage,
  setTelegramCommands,
  setTelegramMenuButton,
  splitMessage,
  MAX_MESSAGE_LENGTH,
};
