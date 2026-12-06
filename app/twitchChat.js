"use strict";

const axios = require("axios");
const tmi = require("tmi.js");
const { isExcludedLogin } = require("../helper/excludedUsers");
const { createLiveChestDraws } = require("../script/liveChestDraws");
const { createLiveGiveawayChat, createLiveGiveawayFollowerCheck, parseHelixStream } = require("../script/liveGiveaways");
const { createLiveGiveawayStore } = require("../script/live-giveaways.shared.cjs");
const { createLiveGiveawayChatOutbox } = require("../script/liveGiveawayChatOutbox");
const { createLiveGiveawayChatTransport } = require("../script/liveGiveawayChatTransport");
const { createGuardianLive } = require("../script/guardianLive");
const { createGuardianCostumeGrants } = require("../script/guardianCostumeGrants");
const { createTwitchChatCommands } = require("../script/twitchChatCommands");
const { createLiveActivityBuffer } = require("../script/liveActivityBuffer");
const {
  handleOverlaySubCardTestCommand,
} = require("../script/overlaySubCardTestCommand");
const {
  handleOverlayModerationTestCommand,
} = require("../script/overlayModerationTestCommand");
const {
  createLiveLevelAnnouncer,
} = require("../script/liveLevelAnnouncer");

function createTwitchChat({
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
}) {
  let CHANNEL_EMOTE_IDS = new Set();
  let CHANNEL_EMOTE_NAMES = new Set();
  let lastEmoteRefreshAt = 0;
  let lastLiveStateFetchAt = 0;
  let liveStreamStateCache = { streamId: null, startedAt: null, cachedAt: 0 };

  function buildTwitchHeaders(accessToken, { includeContentType = true } = {}) {
    const headers = {
      "Client-ID": config.twitch.clientId,
      Authorization: `Bearer ${accessToken}`,
    };
    if (includeContentType) headers["Content-Type"] = "application/json";
    return headers;
  }

  async function refreshChannelEmotes() {
    try {
      const { data } = await helix({
        url: config.urls.helixEmotes,
        params: { broadcaster_id: config.twitch.channelId },
      });
      const list = data?.data || [];
      CHANNEL_EMOTE_IDS = new Set(list.map((e) => String(e.id)));
      CHANNEL_EMOTE_NAMES = new Set(list.map((e) => e.name));
      const sample = list
        .slice(0, 5)
        .map((e) => e.name)
        .join(", ");
      console.log(
        `🎭 Emotes de chaîne chargées: ${CHANNEL_EMOTE_IDS.size} (sample: ${
          sample || "—"
        })`,
      );
    } catch (e) {
      console.warn("⚠️ refreshChannelEmotes:", e?.response?.data || e.message);
    }
  }

  async function refreshChannelEmotesThrottled() {
    const now = Date.now();
    if (now - lastEmoteRefreshAt < config.timing.emoteRefreshMinIntervalMs) {
      return;
    }
    lastEmoteRefreshAt = now;
    await refreshChannelEmotes();
  }

  async function fetchLiveStreamState() {
    const { data } = await helix({
      url: "https://api.twitch.tv/helix/streams",
      params: { user_id: config.twitch.channelId, first: 1 },
    });
    const s = data?.data?.[0];
    const now = Date.now();

    if (!s) {
      liveStreamStateCache = { streamId: null, startedAt: null, cachedAt: now };
      return null;
    }

    const startedAt = s.started_at ? new Date(s.started_at) : null;
    liveStreamStateCache = { streamId: s.id, startedAt, cachedAt: now };
    return { streamId: s.id, startedAt };
  }

  async function getLiveStreamStateForEmotes() {
    const state = livePresenceTick.getLiveStreamState();
    if (state.streamId) {
      liveStreamStateCache = {
        streamId: state.streamId,
        startedAt: state.startedAt || null,
        cachedAt: Date.now(),
      };
      return state;
    }

    const now = Date.now();
    if (
      liveStreamStateCache.streamId &&
      now - liveStreamStateCache.cachedAt < config.timing.liveStateCacheMs
    ) {
      return {
        streamId: liveStreamStateCache.streamId,
        startedAt: liveStreamStateCache.startedAt,
      };
    }

    if (now - lastLiveStateFetchAt < config.timing.liveStateRefreshMinIntervalMs) {
      return { streamId: null, startedAt: null };
    }

    lastLiveStateFetchAt = now;

    try {
      return (
        (await fetchLiveStreamState()) || {
          streamId: null,
          startedAt: null,
        }
      );
    } catch (e) {
      if (process.env.DEBUG_EMOTES) {
        console.warn(
          "[emotes] live stream fetch failed:",
          e?.response?.data || e?.message || e,
        );
      }
      return { streamId: null, startedAt: null };
    }
  }

  async function sendTwitchChatMessage(message) {
    const accessToken = await tokenManager.getAccessToken();

    const { data } = await axios.post(
      config.urls.helixChatMessages,
      {
        broadcaster_id: config.twitch.channelId,
        sender_id: config.twitch.moderatorId,
        message,
      },
      {
        timeout: 8000,
        headers: buildTwitchHeaders(accessToken),
      },
    );

    const r = data?.data?.[0];
    if (!r?.is_sent) {
      console.warn("⚠️ Chat message dropped:", r?.drop_reason || r);
    }
    return r;
  }

  let chestLiveCache = null;
  let chestLiveFetchedAt = -Infinity;
  const liveChestDraws = createLiveChestDraws({
    db, config, resolveTwitchIdentity, sendMessage: sendTwitchChatMessage,
    getLiveState: async () => {
      if (Date.now() - chestLiveFetchedAt < 15000) return chestLiveCache;
      const { data } = await helix({ url: "https://api.twitch.tv/helix/streams", params: { user_id: config.twitch.channelId } });
      const stream = data?.data?.[0];
      chestLiveCache = stream ? { streamId: stream.id, startedAt: stream.started_at } : null;
      chestLiveFetchedAt = Date.now();
      return chestLiveCache;
    },
  });

  async function getLiveGiveawayState() {
    const { data } = await helix({
      url: "https://api.twitch.tv/helix/streams",
      params: { user_id: config.twitch.channelId, first: 1 },
    });
    return parseHelixStream(data, config.twitch.channelId);
  }

  const liveGiveawayChat = createLiveGiveawayChat({
    store: createLiveGiveawayStore({ db }),
    broadcasterId: config.twitch.channelId,
    broadcasterLogin: config.twitch.channelLogin,
    senderId: config.twitch.moderatorId,
    getFollowedAt: createLiveGiveawayFollowerCheck({ helix, broadcasterId: config.twitch.channelId }),
    getLiveState: getLiveGiveawayState,
  });
  const liveGiveawayChatOutbox = createLiveGiveawayChatOutbox({
    db,
    getLiveState: getLiveGiveawayState,
    transport: createLiveGiveawayChatTransport({
      broadcasterId: config.twitch.channelId,
      moderatorId: config.twitch.moderatorId,
      senderId: config.twitch.giveawaySenderId,
      clientId: config.twitch.clientId,
      clientSecret: config.twitch.clientSecret,
      moderatorHelix: helix,
    }),
  });

  const liveActivityBuffer = createLiveActivityBuffer({
    questStore,
    flushMode: config.twitchLiveActivity?.flushMode,
    flushIntervalMs: config.twitchLiveActivity?.flushMs,
    flushChunkSize: config.twitchLiveActivity?.flushChunkSize,
    persistenceDir: config.twitchLiveActivity?.persistenceDir,
    onFlushSuccess: twitchExtensionStatsSync?.syncEntry,
  });

  const guardianCostumeGrants = createGuardianCostumeGrants({
    db,
    persistenceDir: config.twitchLiveActivity?.persistenceDir,
    resolveTwitchIdentity,
  });
  livePresenceTick?.setPresenceObservedHandler?.(guardianCostumeGrants.observePresence);
  livePresenceTick?.setPresenceObservationHandler?.(liveActivityBuffer.notePresenceObservation);
  livePresenceTick?.restorePendingUptime?.(liveActivityBuffer.pendingSnapshot());
  livePresenceTick?.setUptimeObservationHandler?.(liveActivityBuffer.noteUptimeObservation);

  const getPendingUptime =
    typeof livePresenceTick?.getPendingUptime === "function"
      ? () => livePresenceTick.getPendingUptime()
      : null;
  const liveLevelAnnouncer = createLiveLevelAnnouncer({
    db,
    getCommunityLevelConfig,
    sendTwitchChatMessage,
    getPendingLiveActivity: liveActivityBuffer.pendingForLogin,
    getPendingUptime,
    persistenceDir: config.twitchLiveActivity?.persistenceDir,
    profileCacheTtlMs: config.twitchLiveActivity?.profileCacheTtlMs,
    levelAnnouncementMinPresenceMs:
      config.twitchLiveActivity?.levelAnnouncementMinPresenceMs,
  });

  if (typeof livePresenceTick?.setDeferredPresenceHandler === "function") {
    livePresenceTick.setDeferredPresenceHandler(async ({
      login,
      streamId,
      source = "presence",
    }) => {
      await liveLevelAnnouncer.checkAndAnnounce({
        login,
        displayName: login,
        streamId,
        source,
      });
    });
  }

  const guardianLive = createGuardianLive({
    db, channelId: config.twitch.channelId, resolveTwitchIdentity,
    getLiveState: getLiveStreamStateForEmotes, sendMessage: sendTwitchChatMessage,
  });
  const twitchChatCommands = createTwitchChatCommands({
    db,
    config: {
      ...config.twitchCommands,
      profileCacheTtlMs: config.twitchLiveActivity?.profileCacheTtlMs,
    },
    getCommunityLevelConfig,
    sendTwitchChatMessage,
    getPendingLiveActivity: liveActivityBuffer.pendingForLogin,
    getPendingUptime,
  });

  const tmiClient = new tmi.Client({
    options: { debug: false },
    connection: { reconnect: true, secure: true },
    channels: [config.twitch.channelLogin],
  });

  tmiClient.on("connected", async () => {
    await refreshChannelEmotesThrottled();
  });

  tmiClient.on("message", async (channel, tags, msg, self) => {
    if (self) return;
    const login = (tags.username || "").toLowerCase();
    if (!login) return;
    if (isExcludedLogin(login)) return;

    if (await liveGiveawayChat.handleMessage({
      channel, tags, message: msg, login, displayName: tags["display-name"],
    })) return;

    try {
      const result = await guardianLive.handleMessage({ message: msg, login, displayName: tags["display-name"] || login, tags });
      if (result.handled) return;
    } catch (error) {
      console.warn("[guardian-live] command failed", error.code || error.message);
      if (/^!perso\s*$/i.test(String(msg).trim())) return;
    }

    try {
      const chestResult = await liveChestDraws.handleMessage({
        message: msg, login, displayName: tags["display-name"] || login, tags, channel,
      });
      if (chestResult.handled) return;
    } catch (error) {
      console.warn("[live-chests] command failed", error.code || error.message);
      if (/^!coffre(?:test)?$/i.test(String(msg).trim())) return;
    }

    birthdays.maybeSendBirthdayCongrats(login, sendTwitchChatMessage).catch((e) =>
      console.warn("birthday congrats failed:", e?.message || e),
    );

    if (!CHANNEL_EMOTE_IDS.size && !CHANNEL_EMOTE_NAMES.size) {
      await refreshChannelEmotesThrottled();
    }

    try {
      const moderationTestResult = await handleOverlayModerationTestCommand({
        db,
        config,
        login,
        displayName: tags["display-name"] || tags.displayName || tags.username || login,
        message: msg,
        tags,
        sendTwitchChatMessage,
      });
      if (moderationTestResult?.handled) return;
    } catch (e) {
      console.warn("overlay moderation test command failed:", e?.message || e);
      return;
    }

    try {
      const overlayTestResult = await handleOverlaySubCardTestCommand({
        db,
        config,
        login,
        displayName: tags["display-name"] || tags.displayName || tags.username || login,
        message: msg,
        tags,
        sendTwitchChatMessage,
      });
      if (overlayTestResult?.handled) return;
    } catch (e) {
      console.warn("overlay sub card test command failed:", e?.message || e);
      return;
    }

    const liveState = await getLiveStreamStateForEmotes();
    const streamId = liveState.streamId;
    if (!streamId) {
      if (process.env.DEBUG_EMOTES) {
        console.log(
          `[emotes:skip] no live streamId | from=${login} msg="${msg.slice(0, 80)}"`,
        );
      }
      return;
    }

    const displayName =
      tags["display-name"] || tags.displayName || tags.username || login;
    liveLevelAnnouncer.markSpoken({ login, streamId });

    try {
      const commandResult = await twitchChatCommands.handleMessage({
        login,
        displayName,
        message: msg,
      });
      if (commandResult?.handled) {
        liveLevelAnnouncer
          .checkAndAnnounce({
            login,
            displayName,
            streamId,
            source: "chat_command",
          })
          .catch((e) =>
            console.warn(
              "live command level announcement failed:",
              e?.message || e,
            ),
          );
        return;
      }
    } catch (e) {
      console.warn("twitch chat command failed:", e?.message || e);
      return;
    }

    try {
      const chatProgress = liveActivityBuffer.noteChatMessage(login, streamId, {
          observedAtMs: Number(tags["tmi-sent-ts"]) || Date.now(),
        startedAt: liveState.startedAt,
        displayName,
        twitchUserId: tags["user-id"] || tags.userId || "",
      });
      if (process.env.DEBUG_COMMUNITY_LEVEL && chatProgress?.buffered) {
        console.log(
          `[community-level] buffered chat ${login} stream=${streamId} pending=${chatProgress.pendingChatEvents}`,
        );
      }
      if (chatProgress?.buffered) {
        liveLevelAnnouncer
          .checkAndAnnounce({
            login,
            displayName,
            streamId,
            source: "chat",
          })
          .catch((e) =>
            console.warn("live chat level announcement failed:", e?.message || e),
          );
      }
    } catch (e) {
      console.warn("buffer noteChatMessage failed:", e?.message || e);
    }

    const emotesObj = tags.emotes || null;

    if (process.env.DEBUG_EMOTES) {
      console.log(
        `[emotes:raw] from=${login} stream=${streamId} hasEmotes=${!!emotesObj} msg="${msg.slice(
          0,
          80,
        )}"`,
      );
      if (emotesObj) {
        const keys = Object.keys(emotesObj);
        console.log(`  keys=${keys.join(",") || "(none)"}`);
        keys.slice(0, 8).forEach((id) => {
          const tag = CHANNEL_EMOTE_IDS.has(String(id)) ? "mine" : "other";
          console.log(
            `  └ id=${id} tag=${tag} count=${emotesObj[id]?.length || 0}`,
          );
        });
      }
      if (CHANNEL_EMOTE_IDS.size === 0) {
        console.log(
          "⚠️ CHANNEL_EMOTE_IDS est vide — refreshChannelEmotes n'a peut-être pas marché.",
        );
      }
    }

    if (!emotesObj) {
      let incByName = 0;
      if (CHANNEL_EMOTE_NAMES.size) {
        for (const token of msg.split(/\s+/)) {
          if (CHANNEL_EMOTE_NAMES.has(token)) incByName += 1;
        }
      }
      if (incByName > 0) {
        console.log(
          `[emotes:fallback-name] ${login} +${incByName} msg="${msg.slice(
            0,
            80,
          )}"`,
        );
        try {
          liveActivityBuffer.noteEmoteUsage(login, streamId, incByName, {
          observedAtMs: Number(tags["tmi-sent-ts"]) || Date.now(),
            startedAt: liveState.startedAt,
            displayName:
              tags["display-name"] || tags.displayName || tags.username || login,
            twitchUserId: tags["user-id"] || tags.userId || "",
          });
          console.log(
            `[emotes→buffer] OK fallback-name | ${login} +${incByName} stream=${streamId}`,
          );
        } catch (e) {
          console.error(
            `[emotes→buffer] FAIL fallback-name | ${login} +${incByName} stream=${streamId}`,
          );
          console.error(e?.stack || e?.message || e);
        }
      } else if (process.env.DEBUG_EMOTES) {
        console.log(
          `[emotes:skip] no twitch emote & no fallback-name match | from=${login}`,
        );
      }
      return;
    }

    const idsInMsg = Object.keys(emotesObj);
    const hasChannelList = CHANNEL_EMOTE_IDS.size > 0;
    const matchedIds = hasChannelList
      ? idsInMsg.filter((id) => CHANNEL_EMOTE_IDS.has(String(id)))
      : idsInMsg;
    let inc = matchedIds.reduce(
      (sum, id) => sum + (emotesObj[id]?.length || 0),
      0,
    );

    if (!hasChannelList && inc > 0 && process.env.DEBUG_EMOTES) {
      console.log(
        `[emotes:unfiltered] ${login} +${inc} ids=${matchedIds.join(",")}`,
      );
    }

    if (inc === 0 && CHANNEL_EMOTE_NAMES.size) {
      for (const token of msg.split(/\s+/)) {
        if (CHANNEL_EMOTE_NAMES.has(token)) inc += 1;
      }
      if (inc > 0) {
        console.log(
          `[emotes:fallback-name] ${login} +${inc} msg="${msg.slice(0, 80)}"`,
        );
      }
    }

    if (inc <= 0) {
      if (process.env.DEBUG_EMOTES) {
        console.log(
          `[emotes:skip] detected emotes but none are YOUR channel emotes | from=${login}`,
        );
      }
      return;
    }

    const idsLabel =
      matchedIds.join(",") || (hasChannelList ? "-" : "unfiltered");
    console.log(
      `[emotes] ${login} +${inc} (ids=${idsLabel}) msg="${msg.slice(0, 80)}"`,
    );
    try {
      liveActivityBuffer.noteEmoteUsage(login, streamId, inc, {
          observedAtMs: Number(tags["tmi-sent-ts"]) || Date.now(),
        startedAt: liveState.startedAt,
        displayName: tags["display-name"] || tags.displayName || tags.username || login,
        twitchUserId: tags["user-id"] || tags.userId || "",
      });
      console.log(`[emotes→buffer] OK | ${login} +${inc} stream=${streamId}`);
    } catch (e) {
      console.error(`[emotes→buffer] FAIL | ${login} +${inc} stream=${streamId}`);
      console.error(e?.stack || e?.message || e);
    }
  });

  function start() {
    void guardianCostumeGrants.start().catch(() => {
      console.warn("[guardian-costumes] startup replay deferred; retry timer remains active");
    });
    guardianLive.start();
    liveChestDraws.start();
    liveGiveawayChat.start();
    liveGiveawayChatOutbox.start();
    liveActivityBuffer.start();
    tmiClient.connect().catch(console.error);
    return tmiClient;
  }

  return {
    start,
    handleGuardianSubscription: guardianLive.handleSubscription,
    stopGuardianLive: guardianLive.stop,
    stopGuardianCostumeGrants: guardianCostumeGrants.stop,
    stopLiveChestDraws: liveChestDraws.stop,
    stopLiveGiveawayChat: liveGiveawayChat.stop,
    stopLiveGiveawayChatOutbox: liveGiveawayChatOutbox.stop,
    tmiClient,
    refreshChannelEmotes,
    refreshChannelEmotesThrottled,
    sendTwitchChatMessage,
    flushLiveActivity: liveActivityBuffer.flush,
    stopLiveActivityBuffer: liveActivityBuffer.stop,
    noteLiveChannelPoints: liveActivityBuffer.noteChannelPoints,
    getPendingLiveActivity: liveActivityBuffer.pendingSnapshot,
    getPendingLiveActivityForLogin: liveActivityBuffer.pendingForLogin,
    getPendingLiveActivityStreams: liveActivityBuffer.pendingStreamIds,
    expireLiveLevelAnnouncements: liveLevelAnnouncer.expireStream,
    shouldFlushLiveActivityOnShutdown: () =>
      !!liveActivityBuffer.shouldFlushOnShutdown,
  };
}

module.exports = { createTwitchChat };
