"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const { mountTwitchAuth } = require("../script/authTwitch");
const { createLiveGiveawayChatGrant } = require("../script/liveGiveawayChatGrant");

const giveawayChat = { senderId: "22", channelId: "11", internalApiKey: "fixture-key" };

function fixture() {
  const docs = new Map();
  function doc(path) {
    return {
      path,
      async get() { return { exists: docs.has(path), data: () => docs.get(path) }; },
      async set(value) { docs.set(path, value); },
      async delete() { docs.delete(path); },
    };
  }
  const db = {
    doc,
    collection: collection => ({ doc: id => doc(`${collection}/${id}`) }),
    runTransaction: fn => fn({ get: ref => ref.get(), delete: ref => ref.delete() }),
  };
  return { db, docs };
}

function response() {
  return {
    code: 200, body: null,
    set() { return this; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
}

test("the opt-in grant requires the internal key, the right role and a separate account", async () => {
  const { db, docs } = fixture();
  const options = { db, statesRef: db.collection("oauth_states"), clientId: "client",
    redirectUri: "https://bot.example/auth/twitch/callback", giveawayChat };
  const grant = createLiveGiveawayChatGrant(options);
  const start = (role, key = giveawayChat.internalApiKey) => grant.start({ body: { role }, header: () => key }, response());
  assert.equal((await start("sender", "wrong-key")).code, 403);
  assert.equal((await start("other")).code, 400);
  assert.equal(docs.size, 0);
  const senderUrl = new URL((await start("sender")).body.grantUrl);
  assert.equal(senderUrl.searchParams.get("scope"), "user:write:chat user:bot");
  const channelUrl = new URL((await start("channel")).body.grantUrl);
  assert.equal(channelUrl.searchParams.get("scope"), "channel:bot");
  const missing = await createLiveGiveawayChatGrant({ ...options, giveawayChat: { ...giveawayChat, senderId: "11" } })
    .start({ body: { role: "sender" }, header: () => giveawayChat.internalApiKey }, response());
  assert.equal(missing.code, 503);
});

test("the registered OAuth callback consumes grants once and leaves the moderator credential untouched", async t => {
  const { db, docs } = fixture();
  const routes = new Map();
  const app = { get: (path, handler) => routes.set(`GET ${path}`, handler),
    post: (path, handler) => routes.set(`POST ${path}`, handler) };
  mountTwitchAuth(app, db, { clientId: "client", clientSecret: "fixture-secret",
    redirectUri: "https://bot.example/auth/twitch/callback", giveawayChat });
  const moderatorToken = { current: "private-moderator-token" };
  docs.set("settings/twitch_moderator", moderatorToken);

  t.mock.method(axios, "post", async () => ({ data: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }));
  let actualUser = "11";
  t.mock.method(axios, "get", async () => ({ data: { user_id: actualUser, client_id: "client", scopes: ["user:write:chat", "user:bot"] } }));
  const start = routes.get("POST /internal/twitch/giveaway-chat-grant");
  const callback = routes.get("GET /auth/twitch/callback");
  async function begin() {
    const result = await start({ body: { role: "sender" }, header: () => giveawayChat.internalApiKey }, response());
    return new URL(result.body.grantUrl).searchParams.get("state");
  }

  const wrongAccount = await begin();
  assert.equal((await callback({ query: { state: wrongAccount, code: "fixture" } }, response())).code, 403);
  actualUser = "22";
  const readyAccount = await begin();
  assert.equal((await callback({ query: { state: readyAccount, code: "fixture" } }, response())).code, 200);
  assert.equal((await callback({ query: { state: readyAccount, code: "fixture" } }, response())).code, 400);
  assert.deepEqual([...docs], [["settings/twitch_moderator", moderatorToken]]);
});
