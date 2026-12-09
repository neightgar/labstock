/**
 * SMTP delivery for registration codes and credentials.
 *
 * Connection parameters live in the `settings` table (configured in /admin),
 * so no mail secrets are required in .env.
 */
const nodemailer = require("nodemailer");
const { getSetting } = require("./settings");

const SMTP_TIMEOUT_MS = 15000;

async function getConfig() {
  const [host, port, secure, user, pass, from] = await Promise.all([
    getSetting("SMTP_HOST"),
    getSetting("SMTP_PORT"),
    getSetting("SMTP_SECURE"),
    getSetting("SMTP_USER"),
    getSetting("SMTP_PASSWORD"),
    getSetting("SMTP_FROM"),
  ]);

  if (!host) return null;

  const userValue = user ? String(user).trim() : "";

  return {
    host:  String(host).trim(),
    port:  parseInt(port, 10) || 587,
    secure: secure === "true",
    user:  userValue,
    pass:  pass || "",
    from:  (from ? String(from).trim() : (userValue || `labstock@${String(host).trim()}`)),
  };
}

function buildTransport(config) {
  const options = {
    host: config.host,
    port: config.port,
    secure: config.secure,
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout:   SMTP_TIMEOUT_MS,
    socketTimeout:     SMTP_TIMEOUT_MS,
  };
  if (config.user) options.auth = { user: config.user, pass: config.pass };
  return nodemailer.createTransport(options);
}

async function isConfigured() {
  return (await getConfig()) !== null;
}

/** Throws when SMTP is not configured or delivery fails. */
async function sendMail({ to, subject, text }) {
  const config = await getConfig();
  if (!config) throw new Error("SMTP is not configured");

  const transport = buildTransport(config);
  await transport.sendMail({ from: config.from, to, subject, text });
}

/** Verify the SMTP connection/handshake (used by the admin test button). */
async function verify() {
  const config = await getConfig();
  if (!config) throw new Error("SMTP is not configured");

  const transport = buildTransport(config);
  await transport.verify();
  return true;
}

module.exports = { getConfig, isConfigured, sendMail, verify };
