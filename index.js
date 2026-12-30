const fs = require("fs");
const path = require("path");
const express = require("express");
const cron = require("node-cron");
const PDFDocument = require("pdfkit");
const { Telegraf, Input } = require("telegraf");

// Hardcoded Telegram bot token as requested (revoke via @BotFather if exposed).
const BOT_TOKEN = "9256316585:AAGVOVdpInONaeH9uWL1Zp_6gEKTtiajPxM";

// Verification code required after /admin_shoheb.
const ADMIN_VERIFICATION_CODE = "s-projects.site";

const DATA_FILE = path.join(__dirname, "report-data.json");

const getIstDateKey = (date = new Date()) => {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
};

const createEmptyDayStats = (dateKey = getIstDateKey()) => ({
  dateKey,
  joinedUsers: [],
  leftUsers: [],
  activeMembers: [],
  chatTitles: {},
  lastKnownTotals: {},
});

const loadStore = () => {
  const fallback = {
    activeAdminChats: [],
    pendingVerificationChats: [],
    dayStats: createEmptyDayStats(),
  };

  try {
    if (!fs.existsSync(DATA_FILE)) {
      return fallback;
    }
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    const todayKey = getIstDateKey();
    const dayStats =
      raw.dayStats && raw.dayStats.dateKey === todayKey
        ? {
            ...createEmptyDayStats(todayKey),
            ...raw.dayStats,
          }
        : createEmptyDayStats(todayKey);

    return {
      activeAdminChats: Array.isArray(raw.activeAdminChats) ? raw.activeAdminChats : [],
      pendingVerificationChats: Array.isArray(raw.pendingVerificationChats)
        ? raw.pendingVerificationChats
        : [],
      dayStats,
    };
  } catch (err) {
    console.error("Failed to load report-data.json:", err.message);
    return fallback;
  }
};

const store = loadStore();
const activeAdminChats = new Set(store.activeAdminChats);
const pendingVerificationChats = new Set(store.pendingVerificationChats);
let dayStats = store.dayStats;

const saveStore = () => {
  try {
    const payload = {
      activeAdminChats: Array.from(activeAdminChats),
      pendingVerificationChats: Array.from(pendingVerificationChats),
      dayStats,
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2));
  } catch (err) {
    console.error("Failed to save report-data.json:", err.message);
  }
};

const ensureTodayStats = () => {
  const todayKey = getIstDateKey();
  if (dayStats.dateKey !== todayKey) {
    dayStats = createEmptyDayStats(todayKey);
    saveStore();
  }
};

if (!BOT_TOKEN || BOT_TOKEN === "YOUR_NEW_BOT_TOKEN_HERE") {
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

const buildPdfBuffer = (summary) => {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "A4" });
    const chunks = [];

    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.fontSize(20).text("S-PROJECTS Daily Channel Report Card", { align: "left" });
    doc.moveDown(0.3);
    doc.fontSize(11).fillColor("#555555").text(`Date (IST): ${summary.dateKey}`);
    doc.moveDown(1);

    doc.fillColor("#111111").fontSize(13).text("Summary Metrics");
    doc.moveDown(0.4);
    doc.fontSize(11);
    doc.text(`Total Members (Current/Tracked): ${summary.totalMembers}`);
    doc.text(`Joined Today: ${summary.joinedCount}`);
    doc.text(`Left Today: ${summary.leftCount}`);
    doc.text(`Net Change: ${summary.netChange >= 0 ? `+${summary.netChange}` : summary.netChange}`);
    doc.text(`Join Growth %: ${summary.joinPercent}%`);
    doc.text(`Retention / Stayed %: ${summary.retentionPercent}%`);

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
      summary.stayedUsers.length ? summary.stayedUsers.join(", ") : "No tracked member list yet"
    );

    doc.end();
  });
};

const generateDailySummary = async () => {
  ensureTodayStats();

  const chatIds = Array.from(
    new Set([
      ...Object.keys(dayStats.chatTitles),
      ...Object.keys(dayStats.lastKnownTotals),
    ])
  );

  let apiTotal = 0;
  for (const chatId of chatIds) {
    try {
      const count = await bot.telegram.getChatMembersCount(chatId);
      dayStats.lastKnownTotals[chatId] = count;
      apiTotal += count;
    } catch (_) {
      apiTotal += Number(dayStats.lastKnownTotals[chatId] || 0);
    }
  }

  const joinedCount = dayStats.joinedUsers.length;
  const leftCount = dayStats.leftUsers.length;
  const netChange = joinedCount - leftCount;

  const activeSet = new Set(dayStats.activeMembers);
  const leftSet = new Set(dayStats.leftUsers);
  const stayedUsers = Array.from(activeSet).filter((u) => !leftSet.has(u));

  const totalMembers = apiTotal > 0 ? apiTotal : Math.max(activeSet.size, stayedUsers.length);
  const baseForPercent = Math.max(totalMembers, 1);
  const joinPercent = ((joinedCount / baseForPercent) * 100).toFixed(1);
  const retentionPercent =
    joinedCount + leftCount > 0
      ? (((joinedCount / (joinedCount + leftCount)) * 100)).toFixed(1)
      : "100.0";

  const summary = {
    dateKey: dayStats.dateKey,
    totalMembers,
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
    `Daily Report Card (${summary.dateKey} IST)`,
    `Total Members: ${summary.totalMembers}`,
    `Joined Today: ${summary.joinedCount} (${summary.joinPercent}%)`,
    `Left Today: ${summary.leftCount}`,
    `Net Change: ${summary.netChange >= 0 ? `+${summary.netChange}` : summary.netChange}`,
    `Join vs Exit Ratio: ${summary.retentionPercent}%`,
    `Joined: ${summary.joinedUsers.length ? summary.joinedUsers.join(", ") : "None"}`,
    `Left: ${summary.leftUsers.length ? summary.leftUsers.join(", ") : "None"}`,
    `Stayed (tracked): ${summary.stayedUsers.length ? summary.stayedUsers.join(", ") : "None"}`,
  ].join("\n");

  const pdfBuffer = await buildPdfBuffer(summary);
  return { textReport, pdfBuffer, dateKey: summary.dateKey };
};

const sendMidnightReport = async () => {
  if (activeAdminChats.size === 0) return;

  const { textReport, pdfBuffer, dateKey } = await generateDailySummary();

  for (const adminChatId of activeAdminChats) {
    try {
      await bot.telegram.sendMessage(adminChatId, textReport);
      await bot.telegram.sendDocument(
        adminChatId,
        Input.fromBuffer(pdfBuffer, `report-card-${dateKey}.pdf`),
        { caption: `Report Card PDF (${dateKey})` }
      );
    } catch (err) {
      console.error(`Failed to send daily report to ${adminChatId}:`, err.message);
    }
  }

  dayStats = createEmptyDayStats(getIstDateKey());
  saveStore();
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
    saveStore();
    await ctx.reply("Please enter the verification code:");
    return;
  }

  if (suppliedCode === ADMIN_VERIFICATION_CODE) {
    pendingVerificationChats.delete(ctx.chat.id);
    activeAdminChats.add(ctx.chat.id);
    saveStore();
    await ctx.reply(
      `Verified and activated for chat ID ${ctx.chat.id}. I will now DM you on joins and leaves.`
    );
  } else {
    pendingVerificationChats.add(ctx.chat.id);
    saveStore();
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
    saveStore();
    await ctx.reply(
      `Verified and activated for chat ID ${ctx.chat.id}. I will now DM you on joins and leaves.`
    );
  } else {
    await ctx.reply("Wrong verification code. Please enter the verification code again:");
  }
});

// Optional command to test today's written + PDF report on demand.
bot.command("report_now", async (ctx) => {
  if (ctx.chat.type !== "private" || !activeAdminChats.has(ctx.chat.id)) return;
  const { textReport, pdfBuffer, dateKey } = await generateDailySummary();
  await ctx.reply(textReport);
  await ctx.replyWithDocument(
    Input.fromBuffer(pdfBuffer, `report-card-${dateKey}.pdf`),
    { caption: `Report Card PDF (${dateKey})` }
  );
});

// Optional command to stop alerts for current chat.
bot.command("stop_alerts", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  activeAdminChats.delete(ctx.chat.id);
  pendingVerificationChats.delete(ctx.chat.id);
  saveStore();
  await ctx.reply("Alerts paused for this chat.");
});

bot.on("chat_member", async (ctx) => {
  ensureTodayStats();

  const update = ctx.update.chat_member;
  const chat = update.chat;
  dayStats.chatTitles[chat.id] = chat.title || `Chat ${chat.id}`;

  const oldStatus = update.old_chat_member.status;
  const newStatus = update.new_chat_member.status;
  const userObj = update.new_chat_member.user || update.old_chat_member.user;
  const userLabel = formatUser(userObj);

  const wasIn = ["member", "administrator", "creator", "restricted"].includes(oldStatus);
  const isIn = ["member", "administrator", "creator", "restricted"].includes(newStatus);

  const chatTitle = chat.title || `Chat ${chat.id}`;

  if (!wasIn && isIn) {
    dayStats.joinedUsers.push(userLabel);
    if (!dayStats.activeMembers.includes(userLabel)) {
      dayStats.activeMembers.push(userLabel);
    }
    saveStore();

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
    dayStats.leftUsers.push(userLabel);
    dayStats.activeMembers = dayStats.activeMembers.filter((u) => u !== userLabel);
    saveStore();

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

// Schedule 12:00 AM IST daily written + PDF report card.
cron.schedule(
  "0 0 * * *",
  async () => {
    await sendMidnightReport();
  },
  { timezone: "Asia/Kolkata" }
);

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
    dateKey: dayStats.dateKey,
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
