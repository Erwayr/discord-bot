"use strict";

const { isExcludedLogin } = require("../helper/excludedUsers");
const { normalizeStream } = require("./live-giveaways.shared.cjs");

const RECHECK_MS = 15_000;

function normalizedLogin(value) {
  return String(value || "").trim().toLowerCase();
}

function parseHelixStream(data, broadcasterId) {
  if (!Array.isArray(data?.data)) throw new Error("invalid_helix_streams_response");
  if (!data.data.length) return null;
  const [candidate] = data.data;
  const stream = normalizeStream({ streamId: candidate?.id, startedAt: candidate?.started_at });
  if (data.data.length !== 1 || candidate?.user_id !== String(broadcasterId) || !stream) {
    throw new Error("invalid_helix_stream");
  }
  return stream;
}

function createLiveGiveawayFollowerCheck({ helix, broadcasterId }) {
  return async userId => {
    const { status, data } = await helix({
      url: "https://api.twitch.tv/helix/channels/followers",
      params: { broadcaster_id: broadcasterId, user_id: userId },
    });
    if (status !== 200 || !Array.isArray(data?.data)) throw new Error("invalid_helix_followers_response");
    if (!data.data.length) return null;

    const [follower] = data.data;
    const followedAtMs = typeof follower?.followed_at === "string" ? Date.parse(follower.followed_at) : NaN;
    if (data.data.length !== 1 || follower?.user_id !== userId || !Number.isSafeInteger(followedAtMs) || followedAtMs <= 0) {
      throw new Error("invalid_helix_follower");
    }
    return followedAtMs;
  };
}

function createLiveGiveawayChat({
  store,
  broadcasterId,
  broadcasterLogin,
  senderId,
  getLiveState,
  getFollowedAt,
  now = Date.now,
  logger = console,
  scheduleTimer = setTimeout,
  cancelTimer = clearTimeout,
}) {
  const channelId = String(broadcasterId || "");
  const channelLogin = normalizedLogin(broadcasterLogin);
  const botId = String(senderId || "");
  const followerChecks = new Map();
  let liveCheck = null;
  let watching = false;
  let watchedDrawId = null;
  let unsubscribe = null;
  let checkTimer = null;
  let watchTimer = null;

  function report(action, error) {
    logger.warn(`[live-giveaways] ${action} failed`, error.code || error.message);
  }

  function readLiveState(openedAtMs) {
    // Share an in-flight Helix request without admitting from a cached result.
    if (liveCheck?.requestedAtMs >= openedAtMs) return liveCheck.promise;
    const check = { requestedAtMs: now() };
    check.promise = Promise.resolve().then(getLiveState).finally(() => {
      if (liveCheck === check) liveCheck = null;
    });
    liveCheck = check;
    return check.promise;
  }

  function readFollowedAt(userId) {
    if (!followerChecks.has(userId)) {
      const check = Promise.resolve().then(() => getFollowedAt(userId)).finally(() => followerChecks.delete(userId));
      followerChecks.set(userId, check);
    }
    return followerChecks.get(userId);
  }

  async function handleMessage({ channel, tags = {}, message, login, displayName }) {
    if (String(message || "").trim().toLowerCase() !== "!cadeau") return false;

    const userId = String(tags["user-id"] || "");
    const roomId = String(tags["room-id"] || "");
    const sourceRoomId = String(tags["source-room-id"] || "");
    const senderLogin = normalizedLogin(login);
    const sentAtMs = Number(tags["tmi-sent-ts"]);
    if (!channelId || !channelLogin || normalizedLogin(channel).replace(/^#/, "") !== channelLogin
      || (roomId && roomId !== channelId) || (sourceRoomId && sourceRoomId !== channelId)
      || !/^\d{1,32}$/.test(userId) || userId === channelId || userId === botId
      || !/^[a-z0-9_]{1,25}$/.test(senderLogin) || senderLogin === channelLogin || isExcludedLogin(senderLogin)
      || !Number.isSafeInteger(sentAtMs) || sentAtMs <= 0 || sentAtMs > now() + 5000) return true;

    try {
      const pointer = await store.currentRef.get();
      const draw = await store.readDraw(pointer.data()?.drawId);
      if (draw?.status !== "open" || sentAtMs < draw.openedAtMs || sentAtMs < draw.streamStartedAtMs) return true;

      const live = await readLiveState(draw.openedAtMs);
      if (live?.streamId !== draw.streamId) return true;
      const followedAtMs = await readFollowedAt(userId);
      if (!Number.isSafeInteger(followedAtMs) || followedAtMs <= 0 || followedAtMs > sentAtMs) return true;

      await store.enter({
        drawId: draw.id,
        streamId: draw.streamId,
        userId,
        login: senderLogin,
        displayName: String(displayName || "").trim() || senderLogin,
        sentAtMs,
        followedAtMs,
      });
    } catch (error) {
      report("entry", error);
    }
    return true;
  }

  function scheduleCheck(drawId, delay) {
    cancelTimer(checkTimer);
    checkTimer = scheduleTimer(() => reconcile(drawId), delay);
    checkTimer?.unref?.();
  }

  async function reconcile(drawId) {
    try {
      const draw = await store.readDraw(drawId);
      if (!watching || watchedDrawId !== drawId || (draw?.status !== "open" && draw?.status !== "verifying")) return;
      const live = await readLiveState(draw.openedAtMs);
      if (!watching || watchedDrawId !== drawId) return;
      if (live?.streamId !== draw.streamId) {
        await store.cancel({ drawId, reason: "live_ended", streamId: draw.streamId });
        return;
      }
    } catch (error) {
      report("stream check", error);
    }
    if (watching && watchedDrawId === drawId) scheduleCheck(drawId, RECHECK_MS);
  }

  function retryWatch(error) {
    report("raffle watch", error);
    unsubscribe?.();
    unsubscribe = null;
    if (!watching) return;
    watchTimer = scheduleTimer(watch, RECHECK_MS);
    watchTimer?.unref?.();
  }

  function watch() {
    try {
      unsubscribe = store.currentRef.onSnapshot(snapshot => {
        const drawId = snapshot.data()?.drawId || null;
        if (!watching || drawId === watchedDrawId) return;
        watchedDrawId = drawId;
        cancelTimer(checkTimer);
        if (drawId) scheduleCheck(drawId, 0);
      }, retryWatch);
    } catch (error) {
      retryWatch(error);
    }
  }

  function start() {
    if (watching) return;
    watching = true;
    watch();
  }

  function stop() {
    watching = false;
    watchedDrawId = null;
    unsubscribe?.();
    unsubscribe = null;
    cancelTimer(checkTimer);
    cancelTimer(watchTimer);
  }

  return { handleMessage, start, stop };
}

module.exports = { createLiveGiveawayChat, createLiveGiveawayFollowerCheck, parseHelixStream };
