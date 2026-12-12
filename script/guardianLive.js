"use strict";
const { randomUUID } = require("node:crypto");
const { syncGuardianLive, enqueueGuardianViewer, enqueueGuardianSubscription, readElectedGuardian, publishGuardianChat } = require("./guardian-live.store.cjs");
const { CHAT_MAX_AGE_MS, isChatMessage, chatReaction } = require("./guardian-actions.shared.cjs");
const SUBSCRIPTION_MAX_AGE_MS = 5 * 60_000;
const OFFLINE_SYNC_MS = 5 * 60_000;

function createGuardianLive({ db, channelId, getLiveState, resolveTwitchIdentity, sendMessage, now = Date.now, logger = console }) {
  let timer = null;
  let pendingCheck = null;
  let offlineSyncedAt = -Infinity;
  let lastOfflineCheckAt = -Infinity;
  const replies = new Map();
  let guardianPromise = null;
  let guardianCheckedAt = -Infinity;
  async function observeLive() {
    const live = await getLiveState();
    // A command or a subscription can open a stream between timer ticks,
    // including while an older offline transaction is still in flight.
    if (live?.streamId) {
      offlineSyncedAt = -Infinity;
      if (pendingCheck) pendingCheck.sawLive = true;
    }
    return live;
  }
  async function noteChat(message, tags) {
    if (!isChatMessage(message)) return;
    const userId = String(tags["user-id"] || "");
    const messageId = String(tags.id || "");
    const at = now();
    const sentAt = Number(tags["tmi-sent-ts"] || at);
    if (!/^\d{1,25}$/.test(userId) || !messageId || !Number.isFinite(sentAt) || at - sentAt > CHAT_MAX_AGE_MS || sentAt > at + 2000) return;
    try {
      // All viewers can trigger keywords. Cache the elected account only to
      // avoid transactions for ordinary messages from the rest of the chat.
      if (!chatReaction(message)) {
        if (!guardianPromise || at - guardianCheckedAt >= 15_000) {
          guardianCheckedAt = at;
          guardianPromise = readElectedGuardian({ db }).catch(error => { guardianPromise = null; throw error; });
        }
        if ((await guardianPromise).userId !== userId) return;
      }
      const live = await observeLive();
      // Concurrent speech messages append transactionally; an active action
      // must never discard the Guardian's next line.
      await publishGuardianChat({ db, channelId, streamId: live?.streamId || "", userId, messageId, message, sentAtMs: sentAt, now: now() });
    } catch (error) { logger.warn("[guardian-live] chat reaction failed", error.code || error.message); }
  }
  async function tick() {
    if (pendingCheck) return;
    const checkedAtMs = now();
    const check = { sawLive: false };
    pendingCheck = check;
    try {
      const live = await observeLive();
      if (pendingCheck !== check) return;
      const streamId = live?.streamId || "";
      if (!streamId) {
        // Keep the stale-request guard even on ticks that skip Firestore.
        lastOfflineCheckAt = checkedAtMs;
        const age = checkedAtMs - offlineSyncedAt;
        if (age >= 0 && age < OFFLINE_SYNC_MS) return;
      }
      await syncGuardianLive({ db, channelId, streamId, checkedAtMs });
      if (pendingCheck === check && !check.sawLive) offlineSyncedAt = checkedAtMs;
    } catch (error) {
      if (pendingCheck === check) offlineSyncedAt = -Infinity;
      logger.warn("[guardian-live] live check failed", error.code || error.message);
    } finally {
      if (pendingCheck === check) pendingCheck = null;
    }
  }
  async function handleMessage({ message, login, displayName, tags = {} }) {
    await noteChat(message, tags);
    if (!/^!perso\s*$/i.test(String(message).trim())) return { handled: false };
    const userId = String(tags["user-id"] || "");
    if (!/^\d{1,25}$/.test(userId)) return { handled: true, reason: "identity_missing" };
    const requestedAtMs = now();
    let result;
    try {
      const live = await observeLive();
      let identity = { login };
      if (live?.streamId && typeof resolveTwitchIdentity === "function") {
        identity = await resolveTwitchIdentity({ login, twitchUserId: userId, allowCreate: false });
      }
      result = await enqueueGuardianViewer({
        db, channelId, streamId: lastOfflineCheckAt > requestedAtMs ? "" : live?.streamId || "", now: requestedAtMs,
        request: { userId, login: identity.login || login, displayName, requestId: String(tags.id || randomUUID()) },
      });
    } catch (error) {
      logger.warn("[guardian-live] request failed", error.code || error.message);
      result = { accepted: false, reason: error.code === "twitch_identity_conflict" ? "identity_missing" : "unavailable" };
    }
    const time = now();
    if (time - (replies.get(userId) ?? -Infinity) >= 10_000) {
      replies.set(userId, time);
      for (const [id, at] of replies) if (time - at > 60_000) replies.delete(id);
      const messages = {
        offline: "les personnages apparaissent pendant les lives.",
        already_queued: "ton personnage est déjà à l’écran ou dans la file.",
        queue_full: "la file est pleine (10 places). Réessaie après un passage.",
        cooldown: `tu pourras rappeler ton personnage dans ${Math.ceil(result.retryAfterMs / 60_000)} min.`,
        identity_missing: "ton identité Twitch n’a pas pu être vérifiée.",
      };
      await sendMessage(`@${displayName || login}, ${result.accepted ? `ton personnage est en position ${result.position} pour un passage de 1 min 30 (hors animations d’entrée et de sortie) ! Personnalisation : https://erwayr.online/gardien.html` : messages[result.reason] || "apparition indisponible, réessaie."}`);
    }
    return { handled: true, ...result };
  }
  async function handleSubscription({ event, messageId, sentAtMs } = {}) {
    const userId = String(event?.user_id || event?.user?.id || "").trim();
    const login = String(event?.user_login || event?.user?.login || "").trim().toLowerCase();
    const requestId = String(messageId || "").trim();
    const requestedAtMs = now();
    const isFresh = () => {
      const at = now();
      return Number.isFinite(sentAtMs) && at - sentAtMs <= SUBSCRIPTION_MAX_AGE_MS && sentAtMs <= at + 2000;
    };
    if (!/^\d{1,25}$/.test(userId) || !login || !requestId) return { accepted: false, reason: "identity_missing" };
    if (!isFresh()) return { accepted: false, reason: "stale" };
    if (event?.broadcaster_user_id && String(event.broadcaster_user_id) !== String(channelId)) return { accepted: false, reason: "channel_mismatch" };
    try {
      const live = await observeLive();
      if (!live?.streamId) return { accepted: false, reason: "offline" };
      const identity = typeof resolveTwitchIdentity === "function"
        ? await resolveTwitchIdentity({ login, twitchUserId: userId, allowCreate: false })
        : { login };
      if (!identity?.login) return { accepted: false, reason: "identity_missing" };
      if (!isFresh()) return { accepted: false, reason: "stale" };
      if (lastOfflineCheckAt > requestedAtMs) return { accepted: false, reason: "offline" };
      return await enqueueGuardianSubscription({
        db, channelId, streamId: live.streamId, now: requestedAtMs,
        request: { userId, login: identity.login, displayName: event?.user_name || event?.user?.name || login, requestId },
      });
    } catch (error) {
      logger.warn("[guardian-live] subscription appearance failed", error.code || error.message);
      return { accepted: false, reason: "unavailable" };
    }
  }
  function start() {
    if (timer) return;
    void tick();
    timer = setInterval(tick, 30_000);
    timer.unref?.();
  }
  function stop() {
    clearInterval(timer);
    timer = null;
    pendingCheck = null;
    offlineSyncedAt = -Infinity;
  }
  return { handleMessage, handleSubscription, tick, start, stop };
}
module.exports = { createGuardianLive };
