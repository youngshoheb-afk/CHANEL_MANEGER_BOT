const express = require("express");
const { Telegraf } = require("telegraf");

// Hardcoded Telegram bot token as requested (revoke via @BotFather if exposed).
const BOT_TOKEN = "9256316585:AAGVOVdpInONaeH9uWL1Zp_6gEKTtiajPxM";

// Verification code required after /admin_shoheb.
const ADMIN_VERIFICATION_CODE = "s-projects.site";

// Stores active admin chat IDs who verified via /admin_shoheb.
const activeAdminChats = new Set();

// Tracks chats waiting for the verification code after /admin_shoheb.
const pendingVerificationChats = new Set();

if (!BOT_TOKEN || BOT_TOKEN === "9256316585:AAGVOVdpInONaeH9uWL1Zp_6gEKTtiajPxM") {
  console.error("Please put your BOT_TOKEN in index.js before starting.");
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

const formatUser = (user) => {
  if (!user) return "@UnknownUser";
  if (user.username) {
    const cleanHandle = String(user.username).replace(/^@+/, "");
    return `@${cleanHandle}`;
  }
  if (user.first_name) {
    const cleanName = String(user.first_name).trim().replace(/\s+/g, "_");
    return `@${cleanName}`;
  }
  return `@ID_${user.id}`;
};

// First /start only asks for activation; does not send alerts yet.
bot.start(async (ctx) => {
  if (ctx.chat.type !== "private") return;
  await ctx.reply(
    "Alert bot is inactive for this chat. Send /admin_shoheb to start verification."
  );
});

// Starts verification or verifies inline code for /admin_shoheb.
bot.command("admin_shoheb", async (ctx) => {
  if (ctx.chat.type !== "private") return;

  const parts = ctx.message.text.trim().split(/\s+/);
  const suppliedCode = parts[1] || "";

  if (!suppliedCode) {
    pendingVerificationChats.add(ctx.chat.id);
    await ctx.reply("Please enter the verification code:");
    return;
  }

  if (suppliedCode === ADMIN_VERIFICATION_CODE) {
    pendingVerificationChats.delete(ctx.chat.id);
    activeAdminChats.add(ctx.chat.id);
    await ctx.reply(
      `Verified and activated for chat ID ${ctx.chat.id}. I will now DM you on joins and leaves.`
    );
  } else {
    pendingVerificationChats.add(ctx.chat.id);
    await ctx.reply("Invalid verification code. Please enter the verification code:");
  }
});

// Handles the verification code when sent as the next message.
bot.on("text", async (ctx) => {
  if (ctx.chat.type !== "private") return;

  const text = ctx.message.text.trim();
  if (text.startsWith("/")) return;

  if (!pendingVerificationChats.has(ctx.chat.id)) {
    return;
  }

  if (text === ADMIN_VERIFICATION_CODE) {
    pendingVerificationChats.delete(ctx.chat.id);
    activeAdminChats.add(ctx.chat.id);
    await ctx.reply(
      `Verified and activated for chat ID ${ctx.chat.id}. I will now DM you on joins and leaves.`
    );
  } else {
    await ctx.reply("Wrong verification code. Please enter the verification code again:");
  }
});

// Optional command to stop alerts for current chat.
bot.command("stop_alerts", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  activeAdminChats.delete(ctx.chat.id);
  pendingVerificationChats.delete(ctx.chat.id);
  await ctx.reply("Alerts paused for this chat.");
});

bot.on("chat_member", async (ctx) => {
  const update = ctx.update.chat_member;
  const chat = update.chat;

  const oldStatus = update.old_chat_member.status;
  const newStatus = update.new_chat_member.status;
  const userObj = update.new_chat_member.user || update.old_chat_member.user;
  const userLabel = formatUser(userObj);

  const wasIn = ["member", "administrator", "creator", "restricted"].includes(oldStatus);
  const isIn = ["member", "administrator", "creator", "restricted"].includes(newStatus);

  const chatTitle = chat.title || `Chat ${chat.id}`;

  if (!wasIn && isIn) {
    // Post welcome message directly inside the channel/group.
    try {
      await ctx.telegram.sendMessage(chat.id, `Welcome new user ${userLabel}`);
    } catch (err) {
      console.error("Failed to post welcome message:", err.message);
    }

    // DM only chats that verified via /admin_shoheb.
    for (const adminChatId of activeAdminChats) {
      try {
        await ctx.telegram.sendMessage(
          adminChatId,
          `Joined ${chatTitle}: ${userLabel}`
        );
      } catch (err) {
        console.error(`Failed to DM ${adminChatId}:`, err.message);
      }
    }
  } else if (wasIn && !isIn) {
    // DM only chats that verified via /admin_shoheb.
    for (const adminChatId of activeAdminChats) {
      try {
        await ctx.telegram.sendMessage(
          adminChatId,
          `${userLabel} left the channel (${chatTitle})`
        );
      } catch (err) {
        console.error(`Failed to DM ${adminChatId}:`, err.message);
      }
    }
  }
});

// Start Express HTTP server so Render Web Service detects an open port.
const app = express();
const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
  res.status(200).send("Channel alert bot server is running.");
});

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    activeAdminChatsCount: activeAdminChats.size,
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`HTTP server listening on port ${PORT}`);
});

bot.launch({ allowedUpdates: ["message", "chat_member"] }).then(() => {
  console.log("Channel alert bot is running.");
});

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
