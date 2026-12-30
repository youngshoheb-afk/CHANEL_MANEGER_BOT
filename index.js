const express = require("express");
const cron = require("node-cron");
const PDFDocument = require("pdfkit");
const { Telegraf, Input } = require("telegraf");

// Replace with your revoked/regenerated token from @BotFather (do not reuse an exposed token).
const BOT_TOKEN = "9256316585:AAFMp0bQPtcXNv2ef71jaeyhezkKYG6rgaM";

// Hardcoded sole admin username (no external admins can be added).
const MAIN_ADMIN_USERNAME = "OFFICALSHOHEBMODS";

const getIstDateKey = (date = new Date()) => {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
};

const createEmptyDayStats = (dateKey = getIstDateKey(), carryTotals = {}) => ({
  dateKey,
  joinedUsers: [],
  leftUsers: [],
  activeMembers: [],
  chatTitles: {},
  lastKnownTotals: { ...carryTotals },
  baselineTotals: { ...carryTotals },
});

// RAM-only state so server storage does not accumulate multi-day history.
const activeAdminChats = new Set();
let mainAdminChatId = null;
let dayStats = createEmptyDayStats();
let isPollingStarting = false;
let botReady = false;
let lastDmError = null;

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

const isMainAdmin = (ctx) => {
  const username = String(ctx.from?.username || "")
    .replace(/^@+/, "")
    .toLowerCase();
  const target = MAIN_ADMIN_USERNAME.replace(/^@+/, "").toLowerCase();
  if (!username || username !== target) {
    return false;
  }
  if (mainAdminChatId !== null && ctx.chat?.id !== mainAdminChatId) {
    return false;
  }
  return true;
};

const ensureTodayStats = () => {
  const todayKey = getIstDateKey();
  if (dayStats.dateKey !== todayKey) {
    const carryTotals = { ...dayStats.lastKnownTotals };
    dayStats = createEmptyDayStats(todayKey, carryTotals);
  }
};

const syncChannelSnapshot = async (botInstance, chatId, chatTitle = null) => {
  ensureTodayStats();
  const key = String(chatId);
  if (chatTitle) {
    dayStats.chatTitles[key] = chatTitle;
  }

  let totalCount = Number(dayStats.lastKnownTotals[key] || 0);
  try {
    totalCount = await botInstance.telegram.getChatMembersCount(chatId);
    dayStats.lastKnownTotals[key] = totalCount;
    if (typeof dayStats.baselineTotals[key] !== "number") {
      dayStats.baselineTotals[key] = totalCount;
    }
  } catch (err) {
    console.error(`Failed to sync member count for ${key}:`, err.message);
  }

  return {
    chatId: key,
    title: dayStats.chatTitles[key] || `Chat ${key}`,
    totalCount,
  };
};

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

const notifyAdmins = async (botInstance, message) => {
  const targets = Array.from(activeAdminChats);
  if (targets.length === 0) {
    console.warn("Main admin has not /started yet. DM skipped:", message);
    return;
  }

  for (const adminChatId of targets) {
    try {
      await botInstance.telegram.sendMessage(adminChatId, message);
      lastDmError = null;
    } catch (err) {
      lastDmError = `Chat ${adminChatId}: ${err.message}`;
      console.error(`Failed to DM ${adminChatId}:`, err.message);
    }
  }
};

const buildPdfBuffer = (summary) => {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "A4" });
    const chunks = [];

    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.fontSize(20).text("S-PROJECTS Channel Report Card", { align: "left" });
    doc.moveDown(0.3);
    doc
      .fontSize(11)
      .fillColor("#555555")
      .text(`Date (IST): ${summary.dateKey} | Mode: ${summary.mode}`);
    doc.moveDown(1);

    doc.fillColor("#111111").fontSize(13).text("Summary Metrics");
    doc.moveDown(0.4);
    doc.fontSize(11);
    doc.text(`Total Members (Current/Synced): ${summary.totalMembers}`);
    doc.text(`Pre-existing / Baseline Estimate: ${summary.baselineEstimate}`);
    doc.text(`Joined Today (Tracked): ${summary.joinedCount}`);
    doc.text(`Left Today (Tracked): ${summary.leftCount}`);
    doc.text(
      `Net Change: ${summary.netChange >= 0 ? `+${summary.netChange}` : summary.netChange}`
    );
    doc.text(`Join Growth %: ${summary.joinPercent}%`);
    doc.text(`Join vs Exit Ratio: ${summary.retentionPercent}%`);

    doc.moveDown(1);
    doc.fontSize(13).text(`Joined Users (${summary.joinedUsers.length})`);
    doc.fontSize(10);
    doc.text(summary.joinedUsers.length ? summary.joinedUsers.join(", ") : "None");

    doc.moveDown(0.8);
    doc.fontSize(13).text(`Left Users (${summary.leftUsers.length})`);
    doc.fontSize(10);
    doc.text(summary.leftUsers.length ? summary.leftUsers.join(", ") : "None");

    doc.moveDown(0.8);
    doc.fontSize(13).text(`Stayed / Active Tracked (${summary.stayedUsers.length})`);
    doc.fontSize(10);
    doc.text(
      summary.stayedUsers.length
        ? summary.stayedUsers.join(", ")
        : "No tracked member list yet"
    );

    doc.moveDown(0.8);
    doc
      .fontSize(9)
      .fillColor("#666666")
      .text(
        "Note: Telegram Bot API does not expose historical member lists prior to bot activation."
      );

    doc.end();
  });
};

const generateReport = async (botInstance, mode = "LIVE SNAPSHOT") => {
  ensureTodayStats();

  const chatIds = Array.from(
    new Set([
      ...Object.keys(dayStats.chatTitles),
      ...Object.keys(dayStats.lastKnownTotals),
      ...Object.keys(dayStats.baselineTotals),
    ])
  );

  let apiTotal = 0;
  let baselineTotal = 0;
  for (const chatId of chatIds) {
    try {
      const count = await botInstance.telegram.getChatMembersCount(chatId);
      dayStats.lastKnownTotals[chatId] = count;
      apiTotal += count;
    } catch (_) {
      apiTotal += Number(dayStats.lastKnownTotals[chatId] || 0);
    }
    baselineTotal += Number(dayStats.baselineTotals[chatId] || 0);
  }

  const joinedCount = dayStats.joinedUsers.length;
  const leftCount = dayStats.leftUsers.length;
  const netChange = joinedCount - leftCount;

  const activeSet = new Set(dayStats.activeMembers);
  const leftSet = new Set(dayStats.leftUsers);
  const stayedUsers = Array.from(activeSet).filter((u) => !leftSet.has(u));

  const totalMembers =
    apiTotal > 0 ? apiTotal : Math.max(activeSet.size, stayedUsers.length);
  const baselineEstimate = Math.max(
    totalMembers - joinedCount + leftCount,
    baselineTotal,
    0
  );
  const baseForPercent = Math.max(totalMembers, 1);
  const joinPercent = ((joinedCount / baseForPercent) * 100).toFixed(1);
  const retentionPercent =
    joinedCount + leftCount > 0
      ? ((joinedCount / (joinedCount + leftCount)) * 100).toFixed(1)
      : "100.0";

  const summary = {
    mode,
    dateKey: dayStats.dateKey,
    totalMembers,
    baselineEstimate,
    joinedCount,
    leftCount,
    netChange,
    joinPercent,
    retentionPercent,
    joinedUsers: dayStats.joinedUsers,
    leftUsers: dayStats.leftUsers,
    stayedUsers,
  };

  const textReport = [
    `${mode} (${summary.dateKey} IST)`,
    `Total Members: ${summary.totalMembers}`,
    `Pre-existing / Baseline: ${summary.baselineEstimate}`,
    `Joined Today (Tracked): ${summary.joinedCount} (${summary.joinPercent}%)`,
    `Left Today (Tracked): ${summary.leftCount}`,
    `Net Change: ${summary.netChange >= 0 ? `+${summary.netChange}` : summary.netChange}`,
    `Join vs Exit Ratio: ${summary.retentionPercent}%`,
    `Joined: ${summary.joinedUsers.length ? summary.joinedUsers.join(", ") : "None"}`,
    `Left: ${summary.leftUsers.length ? summary.leftUsers.join(", ") : "None"}`,
    `Stayed (tracked): ${summary.stayedUsers.length ? summary.stayedUsers.join(", ") : "None"}`,
  ].join("\n");

  const pdfBuffer = await buildPdfBuffer(summary);
  return { textReport, pdfBuffer, dateKey: summary.dateKey };
};

const sendMidnightReportAndClearRam = async (botInstance) => {
  if (activeAdminChats.size === 0) {
    const carryTotals = { ...dayStats.lastKnownTotals };
    dayStats = createEmptyDayStats(getIstDateKey(), carryTotals);
    return;
  }

  const { textReport, pdfBuffer, dateKey } = await generateReport(
    botInstance,
    "FINAL 12:00 AM REPORT"
  );

  for (const adminChatId of activeAdminChats) {
    try {
      await botInstance.telegram.sendMessage(adminChatId, textReport);
      await botInstance.telegram.sendDocument(
        adminChatId,
        Input.fromBuffer(pdfBuffer, `report-card-${dateKey}.pdf`),
        { caption: `Final Report Card PDF (${dateKey})` }
      );
    } catch (err) {
      console.error(`Failed to send midnight report to ${adminChatId}:`, err.message);
    }
  }

  // Clear today's RAM counters after sending the 12:00 AM report.
  const carryTotals = { ...dayStats.lastKnownTotals };
  dayStats = createEmptyDayStats(getIstDateKey(), carryTotals);
};

// 1. Start Express HTTP server first so Render always detects an open port.
const app = express();
const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
  res.status(200).send("Channel alert bot server is running.");
});

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    botReady,
    mainAdminUsername: `@${MAIN_ADMIN_USERNAME}`,
    mainAdminChatId,
    activeAdminChatsCount: activeAdminChats.size,
    lastDmError,
    dateKey: dayStats.dateKey,
    storageMode: "RAM_ONLY_RESET_AT_MIDNIGHT",
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`HTTP server listening on port ${PORT}`);
});

// 2. Initialize Telegram bot.
const bot = new Telegraf(BOT_TOKEN);

bot.catch((err) => {
  console.error("Telegraf error:", err.message);
});

// /start checks hardcoded @OfficialShoaibMods automatically without any code prompt.
bot.start(async (ctx) => {
  if (ctx.chat.type !== "private") return;

  if (!isMainAdmin(ctx)) {
    await ctx.reply("You are not admin, you are blocked");
    return;
  }

  mainAdminChatId = ctx.chat.id;
  activeAdminChats.clear();
  activeAdminChats.add(ctx.chat.id);
  await ctx.reply("Welcome Admin");
});

// External admin additions are disabled; only @OfficialShoaibMods is accepted.
bot.command("admin_shoheb", async (ctx) => {
  if (ctx.chat.type !== "private") return;

  if (!isMainAdmin(ctx)) {
    await ctx.reply("You are not admin, you are blocked");
    return;
  }

  mainAdminChatId = ctx.chat.id;
  activeAdminChats.clear();
  activeAdminChats.add(ctx.chat.id);
  await ctx.reply("Welcome Admin");
});

bot.command("test_dm", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  if (!isMainAdmin(ctx) || !activeAdminChats.has(ctx.chat.id)) {
    await ctx.reply("You are not admin, you are blocked");
    return;
  }
  await notifyAdmins(
    bot,
    `Test DM OK for @${MAIN_ADMIN_USERNAME} (Chat ID: ${ctx.chat.id})`
  );
});

bot.command("live_report", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  if (!isMainAdmin(ctx) || !activeAdminChats.has(ctx.chat.id)) {
    await ctx.reply("You are not admin, you are blocked");
    return;
  }
  const { textReport, pdfBuffer, dateKey } = await generateReport(
    bot,
    "LIVE REPORT (UP TO NOW)"
  );
  await ctx.reply(textReport);
  await ctx.replyWithDocument(
    Input.fromBuffer(pdfBuffer, `live-report-${dateKey}.pdf`),
    { caption: `Live Report PDF (${dateKey})` }
  );
});

bot.command("sync_channel", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  if (!isMainAdmin(ctx) || !activeAdminChats.has(ctx.chat.id)) {
    await ctx.reply("You are not admin, you are blocked");
    return;
  }

  const parts = ctx.message.text.trim().split(/\s+/);
  const targetChatId = parts[1];

  if (!targetChatId) {
    const known = Object.entries(dayStats.chatTitles);
    if (known.length === 0) {
      await ctx.reply("No channel synced yet. Usage: /sync_channel -1001234567890");
      return;
    }
    const results = [];
    for (const [id, title] of known) {
      const snap = await syncChannelSnapshot(bot, id, title);
      results.push(`${snap.title} (${snap.chatId}): ${snap.totalCount} members`);
    }
    await ctx.reply(`Synced channels:\n${results.join("\n")}`);
    return;
  }

  const snap = await syncChannelSnapshot(bot, targetChatId);
  await ctx.reply(`Synced ${snap.title} (${snap.chatId}): ${snap.totalCount} members.`);
});

bot.command("stop_alerts", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  if (!isMainAdmin(ctx)) {
    await ctx.reply("You are not admin, you are blocked");
    return;
  }
  activeAdminChats.delete(ctx.chat.id);
  await ctx.reply("Alerts paused for Admin.");
});

// Block non-admin private messages and silently ignore non-admin commands.
bot.on("text", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  const text = ctx.message.text.trim();
  if (!isMainAdmin(ctx)) {
    await ctx.reply("You are not admin, you are blocked");
    return;
  }
  if (text.startsWith("/")) return;
});

bot.on("my_chat_member", async (ctx) => {
  const chat = ctx.update.my_chat_member.chat;
  const status = ctx.update.my_chat_member.new_chat_member.status;
  const snap = await syncChannelSnapshot(bot, chat.id, chat.title || `Chat ${chat.id}`);

  await notifyAdmins(
    bot,
    `Bot status in ${snap.title} (${snap.chatId}): ${status}. Current members: ${snap.totalCount}`
  );
});

bot.on("chat_member", async (ctx) => {
  ensureTodayStats();

  const update = ctx.update.chat_member;
  const chat = update.chat;
  const chatKey = String(chat.id);
  dayStats.chatTitles[chatKey] = chat.title || `Chat ${chat.id}`;

  const oldStatus = update.old_chat_member.status;
  const newStatus = update.new_chat_member.status;
  const userObj = update.new_chat_member.user || update.old_chat_member.user;
  const userLabel = formatUser(userObj);

  const wasIn = ["member", "administrator", "creator", "restricted"].includes(oldStatus);
  const isIn = ["member", "administrator", "creator", "restricted"].includes(newStatus);

  console.log(
    `chat_member in ${chatKey}: ${userLabel} | ${oldStatus} -> ${newStatus} | admins=${activeAdminChats.size}`
  );

  const chatTitle = chat.title || `Chat ${chat.id}`;

  if (!wasIn && isIn) {
    dayStats.joinedUsers.push(userLabel);
    if (!dayStats.activeMembers.includes(userLabel)) {
      dayStats.activeMembers.push(userLabel);
    }
    try {
      dayStats.lastKnownTotals[chatKey] = await ctx.telegram.getChatMembersCount(chat.id);
    } catch (_) {}

    try {
      await ctx.telegram.sendMessage(chat.id, `Welcome new user ${userLabel}`);
    } catch (err) {
      console.error("Failed to post welcome message:", err.message);
    }

    await notifyAdmins(bot, `Joined ${chatTitle}: ${userLabel}`);
  } else if (wasIn && !isIn) {
    dayStats.leftUsers.push(userLabel);
    dayStats.activeMembers = dayStats.activeMembers.filter((u) => u !== userLabel);
    try {
      dayStats.lastKnownTotals[chatKey] = await ctx.telegram.getChatMembersCount(chat.id);
    } catch (_) {}

    await notifyAdmins(bot, `${userLabel} left the channel (${chatTitle})`);
  }
});

// 3. Schedule final report + RAM wipe at 12:00 AM IST.
cron.schedule(
  "0 0 * * *",
  async () => {
    await sendMidnightReportAndClearRam(bot);
  },
  { timezone: "Asia/Kolkata" }
);

// 4. Clear any stale webhook and launch polling with retry.
const startPollingWithRetry = async () => {
  if (isPollingStarting) return;
  isPollingStarting = true;

  try {
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });
    await bot.launch({
      allowedUpdates: ["message", "chat_member", "my_chat_member"],
      dropPendingUpdates: false,
    });
    botReady = true;
    console.log("Channel alert bot polling is running.");
  } catch (err) {
    botReady = false;
    console.error("Bot launch failed, retrying in 12s:", err.message);
    setTimeout(() => {
      isPollingStarting = false;
      startPollingWithRetry();
    }, 12000);
    return;
  }

  isPollingStarting = false;
};

startPollingWithRetry();

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
