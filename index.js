"use strict";

console.log("🟢 Démarrage du bot...");

require("dotenv").config();

const express = require("express");
const { makeHelix } = require("./helper/helix");
const { createClipPoller } = require("./script/clipPoller");
const { createLivePresenceTicker } = require("./script/livePresenceTracker");
const { createDiscordGameTracker } = require("./script/discordGameTracker");
const { createQuestStorage } = require("./script/questStorage");
const { createTwitchIdentityResolver } = require("./script/twitchIdentity");
const { createTokenManager } = require("./script/tokenManager");
const {
  createTwitchExtensionStatsSync,
} = require("./script/twitchExtensionStatsSync");
const { createWeeklyFollowersRecap } = require("./script/weeklyFollowersRecap");
const {
  createWeeklyPlanningPublisher,
} = require("./script/weeklyPlanningPublisher");
const { createBirthdayService } = require("./app/birthdays");
const config = require("./app/config");
const { createDiscordClient } = require("./app/discordClient");
const {
  createDiscordMessaging,
  formatClipDiscordMessage,
} = require("./app/discordMessaging");
const { createCardNotificationQueue } = require("./app/cardNotificationQueue");
const {
  loginDiscordClient,
  registerDiscordEvents,
} = require("./app/discordEvents");
const { createFirebase } = require("./app/firebase");
const { createFirestoreListeners } = require("./app/firestoreListeners");
const { createAuthHealth, mountHttpRoutes } = require("./app/httpRoutes");
const { createGithubActionsDispatcher } = require("./app/githubActions");
const { createJobs } = require("./app/jobs");
const { createTwitchChat } = require("./app/twitchChat");
const { createTwitchEventSub } = require("./app/twitchEventSub");

process.on("uncaughtException", (err) => {
  console.error("❌ Uncaught Exception:", err);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error("❌ Unhandled Rejection at:", promise, "reason:", reason);
});

const { admin, db, electionWatchDb } = createFirebase({
  preferRest: config.firestore.preferRest,
});

const COMMUNITY_LEVEL_CONFIG_TTL_MS = Number(
  process.env.COMMUNITY_LEVEL_CONFIG_TTL_MS || 60_000,
);
let communityLevelConfigCache = null;
let communityLevelConfigFetchedAt = 0;

async function getCommunityLevelConfig({ refresh = false } = {}) {
  const now = Date.now();
  if (
    !refresh &&
    communityLevelConfigCache &&
    now - communityLevelConfigFetchedAt < COMMUNITY_LEVEL_CONFIG_TTL_MS
  ) {
    return communityLevelConfigCache;
  }

  let firestoreConfig = {};
  try {
    const snap = await db.collection("site_config").doc("community_level").get();
    firestoreConfig = snap.exists ? snap.data() || {} : {};
  } catch (e) {
    console.warn("[community-level] Firestore config fallback:", e?.message || e);
    if (communityLevelConfigCache) return communityLevelConfigCache;
  }

  communityLevelConfigCache = {
    ...config.communityLevel,
    ...firestoreConfig,
  };
  communityLevelConfigFetchedAt = now;
  return communityLevelConfigCache;
}

const client = createDiscordClient();
const discordGameTracker = createDiscordGameTracker({ db, admin, client, config });
const { postDiscord, sendDMOrFallback } = createDiscordMessaging({
  client,
  logChannelId: config.discord.logChannelId,
});
const cardNotifications = createCardNotificationQueue({
  db,
  config,
  sendDMOrFallback,
});

const resolveTwitchIdentity = createTwitchIdentityResolver(db);

const questStore = createQuestStorage(db, {
  communityLevel: config.communityLevel,
  getCommunityLevelConfig,
  minNewProfilePresenceMs: config.twitchLiveActivity.minNewProfilePresenceMs,
  resolveTwitchIdentity,
});
const tokenManager = createTokenManager(db, {
  docPath: config.twitch.tokenDocPath,
});
const helix = makeHelix({
  tokenManager,
  clientId: config.twitch.clientId,
});

const twitchExtensionStatsSync = createTwitchExtensionStatsSync({
  ...config.twitchExtensionStats,
  tokenManager,
});

const livePresenceTick = createLivePresenceTicker({
  db,
  tokenManager,
  clientId: config.twitch.clientId,
  broadcasterId: config.twitch.channelId,
  moderatorId: config.twitch.moderatorId,
  questStore,
  uptimeTickMs: config.communityLevel.uptimeTickMs,
  uptimeMaxTickMs: config.communityLevel.uptimeMaxTickMs,
  levelAnnouncementMinPresenceMs:
    config.twitchLiveActivity.levelAnnouncementMinPresenceMs,
  deferPresenceWrites:
    String(config.twitchLiveActivity.flushMode || "").toLowerCase() !== "interval",
});

const pollClipsTick = createClipPoller({
  tokenManager,
  questStore,
  livePresenceTick,
  clientId: config.twitch.clientId,
  broadcasterId: config.twitch.channelId,
  onNewClip: async (clip) => {
    const message = formatClipDiscordMessage(clip);
    await postDiscord(config.discord.clipChannelId, message);
  },
});

const sendWeeklyFollowersRecap = createWeeklyFollowersRecap({
  db,
  client,
  defaultChannelId: config.discord.announcementChannelId,
  timeZone: config.timezone,
  limit: 10,
  excludedLogins: config.weeklyRecap.excludedLogins,
  questBonusPct: config.weeklyRecap.bonusPct,
  rankRewards: config.weeklyRecap.rankRewards,
  headerText: "✨ Meilleurs Loulou de la semaine passee ✨",
});

const weeklyPlanningPublisher = createWeeklyPlanningPublisher({
  db,
  admin,
  client,
  helix,
  config,
  defaultReviewChannelId: config.planning.reviewChannelId,
  defaultPublicChannelId: config.planning.publicChannelId,
  timeZone: config.timezone,
});

const birthdays = createBirthdayService({ db, admin, config });
const twitchChat = createTwitchChat({
  config,
  db,
  helix,
  tokenManager,
  questStore,
  livePresenceTick,
  birthdays,
  getCommunityLevelConfig,
  twitchExtensionStatsSync,
  resolveTwitchIdentity,
});

const authHealth = createAuthHealth({
  client,
  tokenManager,
  config,
  postDiscord,
});

const githubActions = createGithubActionsDispatcher({ config });

const twitchEventSub = createTwitchEventSub({
  getCommunityLevelConfig,
  db,
  client,
  config,
  tokenManager,
  questStore,
  livePresenceTick,
  postDiscord,
  sendTwitchChatMessage: twitchChat.sendTwitchChatMessage,
  handleGuardianSubscription: twitchChat.handleGuardianSubscription,
  bufferLiveChannelPoints: twitchChat.noteLiveChannelPoints,
  twitchExtensionStatsSync,
  resolveTwitchIdentity,
});

const jobs = createJobs({
  db,
  admin,
  client,
  config,
  livePresenceTick,
  pollClipsTick,
  sendWeeklyFollowersRecap,
  weeklyPlanningPublisher,
  authHealth,
  birthdays,
  twitchChat,
  getCommunityLevelConfig,
  cardNotifications,
  githubActions,
});

const firestoreListeners = createFirestoreListeners({
  db,
  admin,
  config,
  birthdays,
  cardNotifications,
  postDiscord,
  sendTwitchChatMessage: twitchChat.sendTwitchChatMessage,
});

const app = express();
mountHttpRoutes({
  app,
  db,
  client,
  config,
  authHealth,
  twitchEventSub,
});

const { stopElectionAutoClose } = registerDiscordEvents({
  client,
  db,
  electionWatchDb,
  config,
  tokenManager,
  twitchEventSub,
  jobs,
  firestoreListeners,
  sendWeeklyFollowersRecap,
  weeklyPlanningPublisher,
  birthdays,
  getCommunityLevelConfig,
  cardNotifications,
  discordGameTracker,
});

jobs.scheduleCoreJobs();
twitchChat.start();

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`🚀 Express server listening on port ${PORT}`);
});

loginDiscordClient({
  client,
  token: config.discord.botToken,
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(0), 5000).unref();
  console.log(`[shutdown] ${signal} received, flushing live activity...`);
  try {
    for (const method of ["stopLiveChestDraws", "stopLiveGiveawayChat", "stopLiveGiveawayChatOutbox", "stopGuardianLive", "stopLiveActivityBuffer"]) {
      try {
        twitchChat[method]?.();
      } catch (error) {
        console.error(`[shutdown] ${method} failed:`, error?.message || error);
      }
    }
    const tasks = [
      ["Guardian elections", stopElectionAutoClose],
      ["Guardian costume grants", () => twitchChat.stopGuardianCostumeGrants?.()],
      ["Discord games", () => discordGameTracker.stop()],
      ["Twitch activity", () => twitchChat.shouldFlushLiveActivityOnShutdown?.()
        ? twitchChat.flushLiveActivity?.({ reason: "shutdown" }) : undefined],
    ];
    const results = await Promise.allSettled(tasks.map(([, flush]) => Promise.resolve().then(flush)));
    results.forEach((result, index) => {
      if (result.status === "rejected") console.error(`[shutdown] ${tasks[index][0]} flush failed:`, result.reason?.message || result.reason);
    });
  } catch (e) {
    console.error("[shutdown] live activity flush failed:", e?.message || e);
  } finally {
    server.close(() => process.exit(0));
  }
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
