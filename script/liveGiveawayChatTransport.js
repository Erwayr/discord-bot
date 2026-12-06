"use strict";

const axios = require("axios");

const HELIX = "https://api.twitch.tv/helix";
const TOKEN_URL = "https://id.twitch.tv/oauth2/token";

function responseStatus(error) {
  return error?.response?.status || error?.status;
}

function validMessageId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value;
}

function createLiveGiveawayChatTransport({
  broadcasterId, moderatorId, senderId, moderatorHelix, clientId, clientSecret,
  request = axios, now = Date.now,
}) {
  const configured = /^\d{1,32}$/.test(senderId || "") && senderId !== broadcasterId && senderId !== moderatorId;
  let tokenCache;
  let tokenRequest;

  async function getAppToken() {
    if (tokenCache?.expiresAtMs > now() + 30_000) return tokenCache.value;
    if (!tokenRequest) {
      tokenRequest = Promise.resolve().then(async () => {
        const { data } = await request({
          method: "POST", url: TOKEN_URL, timeout: 8000,
          data: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials" }),
        });
        if (typeof data?.access_token !== "string" || !data.access_token || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
          throw new Error("app_token_unavailable");
        }
        tokenCache = { value: data.access_token, expiresAtMs: now() + data.expires_in * 1000 };
        return tokenCache.value;
      }).finally(() => { tokenRequest = null; });
    }
    return tokenRequest;
  }

  async function sendMessage(message) {
    if (!configured) throw Object.assign(new Error("sender_unconfigured"), { status: 400 });
    for (let attempt = 0; attempt < 2; attempt++) {
      let token;
      try {
        token = await getAppToken();
      } catch (error) {
        throw Object.assign(new Error("app_token_unavailable"), { beforeSend: true, status: responseStatus(error) });
      }
      try {
        const response = await request({
          method: "POST", url: `${HELIX}/chat/messages`, timeout: 8000,
          headers: { "Client-Id": clientId, Authorization: `Bearer ${token}` },
          data: { broadcaster_id: broadcasterId, sender_id: senderId, message, for_source_only: true },
        });
        const [record] = Array.isArray(response.data?.data) ? response.data.data : [];
        if (response.status !== 200 || (record?.is_sent !== false && !validMessageId(record?.message_id))) {
          throw new Error("send_receipt_unavailable");
        }
        if (record.is_sent === false) throw Object.assign(new Error("message_dropped"), { status: 400 });
        if (record.is_sent !== true || response.data.data.length !== 1) throw new Error("send_receipt_unavailable");
        return record.message_id;
      } catch (error) {
        if (attempt || responseStatus(error) !== 401) throw error;
        if (tokenCache?.value === token) tokenCache = null;
      }
    }
  }

  function moderatorRequest(method, route, messageId) {
    const params = { broadcaster_id: broadcasterId, moderator_id: moderatorId };
    if (method !== "GET") {
      if (!validMessageId(messageId)) throw new Error("message_id_required");
      params.message_id = messageId;
    }
    return moderatorHelix({ url: `${HELIX}/${route}`, method, params });
  }

  async function getPinnedMessageId() {
    const response = await moderatorRequest("GET", "chat/pins");
    const rows = response.data?.data;
    if (response.status !== 200 || !Array.isArray(rows) || rows.length > 1 || (rows.length === 1 && !validMessageId(rows[0]?.message_id))) {
      throw new Error("pin_receipt_unavailable");
    }
    return rows[0]?.message_id ?? null;
  }

  async function isOrdinarySender() {
    if (!configured) return false;
    if (moderatorId !== broadcasterId) return true;
    const response = await moderatorHelix({
      url: `${HELIX}/moderation/moderators`, method: "GET",
      params: { broadcaster_id: broadcasterId, user_id: senderId },
    });
    const rows = response.data?.data;
    if (response.status !== 200 || !Array.isArray(rows) || rows.length > 1 || (rows.length === 1 && rows[0]?.user_id !== senderId)) {
      throw new Error("sender_role_unconfirmed");
    }
    return rows.length === 0;
  }

  async function mutatePinOrMessage(method, route, messageId) {
    try {
      const { status } = await moderatorRequest(method, route, messageId);
      if (status !== 204) throw Object.assign(new Error("chat_mutation_unconfirmed"), { status });
    } catch (error) {
      if (method !== "DELETE" || responseStatus(error) !== 404) throw error;
    }
  }

  return {
    configured, sendMessage, getPinnedMessageId, isOrdinarySender,
    pin: messageId => mutatePinOrMessage("PUT", "chat/pins", messageId),
    unpin: messageId => mutatePinOrMessage("DELETE", "chat/pins", messageId),
    remove: messageId => mutatePinOrMessage("DELETE", "moderation/chat", messageId),
  };
}

module.exports = { createLiveGiveawayChatTransport, responseStatus, validMessageId };
