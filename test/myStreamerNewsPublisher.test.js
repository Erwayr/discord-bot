"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { ChannelType, Collection, PermissionFlagsBits } = require("discord.js");
const { createMyStreamerNewsPublisher } = require("../app/myStreamerNewsPublisher");

const VERSION = "0.0.5";
const CHANNEL = "1580861592415895572";
const GUILD = "1580861592415895055";
const BOT = "1580861592415895111";
const MESSAGE = "1580861592415895321";
const LINK = `https://erwayr.online/extension-config.html?section=news&version=${VERSION}`;
const IMAGE_URL = `https://erwayr.online/images/mystreamer-news/${VERSION}/guardian.webp`;
const IMAGE_BYTES = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");

function fixture() {
  let time = Date.parse("2026-12-11T13:00:00Z");
  let record = {
    state: "published",
    version: VERSION,
    confirmedAt: new Date(time).toISOString(),
    readyAt: new Date(time).toISOString(),
    features: [{ id: "guardian", translations: { fr: { title: "Gardien", summary: "Un avatar évolutif pour ta chaîne." } } }],
    discord: { status: "pending" },
  };
  const ref = { id: VERSION };
  let transactions = Promise.resolve();
  const db = {
    collection(name) {
      assert.equal(name, "mystreamer_releases");
      return {
        where(field, operator, value) {
          assert.deepEqual([field, operator, value], ["discord.status", "==", "pending"]);
          return { get: async () => ({ docs: record.discord.status === "pending" ? [{ ref }] : [] }) };
        },
      };
    },
    runTransaction(operation) {
      const task = transactions.then(async () => {
        let next;
        const result = await operation({
          get: async () => ({ data: () => structuredClone(record) }),
          update: (reference, update) => { assert.equal(reference, ref); next = update; },
        });
        if (next) {
          if (next.discord.status === "sent" && faults.receipt) throw new Error("receipt_write_failed");
          record = { ...record, ...next };
        }
        return result;
      });
      transactions = task.catch(() => {});
      return task;
    },
  };
  const sends = [];
  const historyRequests = [];
  const history = [];
  const warnings = [];
  const faults = {};
  const channel = {
    id: CHANNEL,
    guildId: GUILD,
    type: ChannelType.GuildAnnouncement,
    guild: { members: { fetchMe: async () => ({ id: BOT }) } },
    permissionsFor: () => ({ has: (permission) => !faults.noFilePermission || permission !== PermissionFlagsBits.AttachFiles }),
    async send(payload) {
      sends.push(payload);
      if (faults.rejectBeforeSend) throw new Error("request_rejected");
      const message = { id: MESSAGE, author: { id: BOT }, content: payload.content, createdTimestamp: time };
      history.unshift(message);
      return message;
    },
    messages: {
      async fetch({ before, limit }) {
        historyRequests.push(before);
        if (faults.history) throw new Error("history_unavailable");
        const start = before ? history.findIndex((entry) => entry.id === before) + 1 : 0;
        return new Collection(history.slice(start, start + limit).map((entry) => [entry.id, entry]));
      },
    },
  };
  const client = {
    isReady: () => true,
    user: { id: BOT },
    channels: { fetch: async (id) => { assert.equal(id, CHANNEL); return channel; } },
  };
  function publisher(options = {}) {
    return createMyStreamerNewsPublisher({
      db, client, channelId: CHANNEL, guildId: GUILD, now: () => time,
      logger: { warn: (...args) => warnings.push(args) }, ...options,
    });
  }
  return {
    publisher, sends, warnings, channel, faults, history, historyRequests,
    record: () => record,
    expireLease: () => { time += 6 * 60_000; },
    withImage: (url = IMAGE_URL) => {
      record.features[0].image = { url, width: 1, height: 1, alt: { fr: "Aperçu du Gardien" } };
    },
  };
}

test("worker overlap and repeated ticks publish a confirmed release exactly once", async () => {
  const f = fixture();
  await Promise.all([f.publisher().drain(), f.publisher().drain()]);
  await f.publisher().drain();
  assert.equal(f.sends.length, 1);
  assert.equal(f.record().discord.messageId, MESSAGE);
  assert.equal(f.record().discord.channelId, CHANNEL);
  assert.equal(f.record().discord.status, "sent");
  assert.equal(f.sends[0].content, `Voir les nouveautés dans MyStreamer <${LINK}>`);
  assert.match(f.sends[0].embeds[0].description, /avatar évolutif/);
  assert.deepEqual(f.sends[0].allowedMentions, { parse: [] });
  assert.match(f.sends[0].nonce, /^[a-f0-9]{24}$/);
  assert.equal(f.sends[0].enforceNonce, true);
});

test("a lost receipt is recovered through paged Discord history without a resend", async () => {
  const f = fixture();
  f.faults.receipt = true;
  await f.publisher().drain();
  assert.equal(f.sends.length, 1);
  assert.equal(f.record().discord.status, "pending");
  f.faults.receipt = false;
  f.expireLease();
  const original = f.history[0];
  for (let index = 0; index < 101; index++) {
    f.history.unshift({
      id: `${1580861592415895400n + BigInt(index)}`, author: { id: GUILD },
      content: original.content, createdTimestamp: original.createdTimestamp + index + 1,
    });
  }
  await f.publisher().drain();
  assert.equal(f.historyRequests.length, 2);
  assert.equal(f.sends.length, 1);
  assert.equal(f.record().discord.messageId, MESSAGE);
  assert.equal(f.record().discord.status, "sent");
});

test("a failed send is retried using the same nonce only after checking history", async () => {
  const f = fixture();
  f.faults.rejectBeforeSend = true;
  await f.publisher().drain();
  f.expireLease();
  f.faults.rejectBeforeSend = false;
  f.faults.history = true;
  await f.publisher().drain();
  assert.equal(f.sends.length, 1);
  assert.equal(f.record().discord.status, "pending");
  f.expireLease();
  f.faults.history = false;
  await f.publisher().drain();
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[0].nonce, f.sends[1].nonce);
  assert.equal(f.record().discord.status, "sent");
});

test("the first approved image is attached with its French alt text", async () => {
  const f = fixture();
  f.withImage();
  await f.publisher({ fetchImpl: async (url, options) => {
    assert.equal(url.href, IMAGE_URL);
    assert.equal(options.redirect, "error");
    return new Response(IMAGE_BYTES, { headers: { "content-type": "image/webp" } });
  } }).drain();
  assert.equal(f.sends.length, 1);
  const [file] = f.sends[0].files;
  assert.deepEqual(file.attachment, IMAGE_BYTES);
  assert.equal(file.description, "Aperçu du Gardien");
  assert.equal(f.sends[0].embeds[0].image.url, `attachment://${file.name}`);
});

test("unverified releases, unexpected guilds and out-of-scope media remain unsent", async () => {
  const unverified = fixture();
  delete unverified.record().confirmedAt;
  await unverified.publisher().drain();
  assert.equal(unverified.sends.length, 0);

  const wrongGuild = fixture();
  wrongGuild.channel.guildId = CHANNEL;
  await wrongGuild.publisher().drain();
  assert.equal(wrongGuild.sends.length, 0);

  const wrongImage = fixture();
  wrongImage.withImage("https://erwayr.online/images/mystreamer-news/0.0.4/guardian.webp");
  let fetchCalls = 0;
  await wrongImage.publisher({ fetchImpl: async () => { fetchCalls++; } }).drain();
  assert.equal(fetchCalls, 0);
  assert.equal(wrongImage.sends.length, 0);
  assert.equal(wrongImage.record().discord.status, "pending");
});
