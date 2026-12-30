const express = require("express");
const cron = require("node-cron");
const PDFDocument = require("pdfkit");
const { Telegraf, Input } = require("telegraf");

// Hardcoded token from earlier conversation (revoke via @BotFather if needed).
const BOT_TOKEN = "9256316585:AAGVOVdpInONaeH9uWL1Zp_6gEKTtiajPxM";

// Verification code required after /admin_shoheb.
const ADMIN_VERIFICATION_CODE = "s-projects.site";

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
const pendingVerificationChats = new Set();
let dayStats = createEmptyDayStats();
let isPollingStarting = false;
let botReady = false;

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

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
    activeAdminChatsCount: activeAdminChats.size,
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
  console.error("Telegraf error:", err);
});

bot.start(async (ctx) => {
  if (ctx.chat.type !== "private") return;
  await ctx.reply(
    "Alert bot is inactive for this chat. Send /admin_shoheb to start verification."
  );
});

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
      `Verified and activated for chat ID ${ctx.chat.id}. Use /live_report anytime or /sync_channel <chat_id>.`
    );
  } else {
    pendingVerificationChats.add(ctx.chat.id);
    await ctx.reply("Invalid verification code. Please enter the verification code:");
  }
});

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
    
