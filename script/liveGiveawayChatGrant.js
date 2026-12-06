"use strict";

const { randomBytes, timingSafeEqual } = require("node:crypto");

const GRANT_PURPOSE = "giveaway_chat";
const GRANT_WINDOW_MS = 10 * 60_000;
const TWITCH_ID = /^\d{1,32}$/;
const GRANT_SCOPES = Object.freeze({ sender: ["user:write:chat", "user:bot"], channel: ["channel:bot"] });

function createLiveGiveawayChatGrant({ db, statesRef, clientId, redirectUri, giveawayChat, now = Date.now }) {
  const { senderId, channelId, internalApiKey } = giveawayChat || {};

  function expectedUser(role) {
    if (!TWITCH_ID.test(senderId || "") || !TWITCH_ID.test(channelId || "") || senderId === channelId) return null;
    if (role === "sender") return senderId;
    if (role === "channel") return channelId;
    return null;
  }

  function allowedKey(given) {
    if (typeof internalApiKey !== "string" || !internalApiKey || typeof given !== "string") return false;
    const expected = Buffer.from(internalApiKey);
    const provided = Buffer.from(given);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  async function start(req, res) {
    res.set("Cache-Control", "no-store");
    if (!allowedKey(req.header("x-api-key"))) return res.status(403).json({ error: "forbidden" });
    const role = req.body?.role;
    if (role !== "sender" && role !== "channel") return res.status(400).json({ error: "invalid_role" });
    const userId = expectedUser(role);
    if (!userId || !clientId || !redirectUri) return res.status(503).json({ error: "giveaway_chat_unconfigured" });
    try {
      const state = randomBytes(16).toString("hex");
      await statesRef.doc(state).set({ purpose: GRANT_PURPOSE, role, userId, expiresAtMs: now() + GRANT_WINDOW_MS });
      const grantUrl = new URL("https://id.twitch.tv/oauth2/authorize");
      grantUrl.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri,
        response_type: "code", scope: GRANT_SCOPES[role].join(" "), state, force_verify: "true" }).toString();
      return res.json({ grantUrl: grantUrl.href });
    } catch {
      return res.status(503).json({ error: "giveaway_chat_grant_unavailable" });
    }
  }

  async function consume(stateRef) {
    return db.runTransaction(async tx => {
      const state = (await tx.get(stateRef)).data();
      const userId = expectedUser(state?.role);
      if (state?.purpose !== GRANT_PURPOSE || !userId || state.userId !== userId || !(state.expiresAtMs > now())) return null;
      tx.delete(stateRef);
      return { userId, scopes: GRANT_SCOPES[state.role] };
    });
  }

  function matches(grant, validated) {
    return validated?.user_id === grant.userId && validated.client_id === clientId &&
      Array.isArray(validated.scopes) && grant.scopes.every(scope => validated.scopes.includes(scope));
  }

  return { start, consume, matches };
}

module.exports = { createLiveGiveawayChatGrant, GRANT_PURPOSE };
