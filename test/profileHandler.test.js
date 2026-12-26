"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { buildProfileEmbed } = require("../script/profileHandler");
const { createMemoryFirestore } = require("./helpers/live-chest-firestore.cjs");

function createProfileDb(initial = {}) {
  const store = createMemoryFirestore(initial);
  let catalogAggregations = 0;
  const db = {
    collection(name) {
      const collection = store.collection(name);
      if (name === "gagnants") return { async get() { return (await collection.get()).docs; } };
      if (name === "cards_collections") return {
        async get() { assert.fail("The profile must not download the card catalogue to count it"); },
        count() {
          return {
            async get() {
              catalogAggregations++;
              const count = [...store.documents.keys()].filter((path) => /^cards_collections\/[^/]+$/.test(path)).length;
              return { data: () => ({ count }) };
            },
          };
        },
      };
      return collection;
    },
  };
  return { db, store, catalogAggregations: () => catalogAggregations };
}

async function discordField(gamesHistory) {
  const { db } = createProfileDb({
    "followers_all_time/erwayr": { discord_id: "discord-user", games_history: gamesHistory },
  });
  const embed = await buildProfileEmbed({ db, targetUser: { id: "discord-user", username: "Erwayr" } });
  return embed.toJSON().fields.find(({ name }) => name.endsWith("Discord")).value;
}

test("Discord profile counts all card templates without downloading them and refreshes the count on each request", async () => {
  const { db, store, catalogAggregations } = createProfileDb({
    "followers_all_time/erwayr": {
      discord_id: "discord-user",
      cards_generated: [{ id: "first" }, { id: "second" }],
      totalWinLotterie: 3,
    },
    "cards_collections/first": { title: "First" },
    "cards_collections/second": {},
    "cards_collections/third": { retired: true },
    "cards_collections/third/metadata/private": { ignored: true },
  });
  const args = { db, targetUser: { id: "discord-user", username: "Erwayr" } };
  const collectionValue = (embed) => embed.toJSON().fields.find(({ name }) => name.endsWith("Collection")).value;

  assert.equal(collectionValue(await buildProfileEmbed(args)), "**2 / 3** cartes\n**3** victoires");
  store.documents.set("cards_collections/fourth", { title: "New card" });
  assert.equal(collectionValue(await buildProfileEmbed(args)), "**2 / 4** cartes\n**3** victoires");
  store.documents.delete("cards_collections/second");
  assert.equal(collectionValue(await buildProfileEmbed(args)), "**2 / 3** cartes\n**3** victoires");
  assert.equal(catalogAggregations(), 3);
  assert.equal(store.reads.some((path) => path.startsWith("cards_collections/")), false);
  assert.deepEqual(store.writes, []);
});

test("Discord profile displays zero for an empty card catalogue", async () => {
  const { db, catalogAggregations } = createProfileDb({
    "followers_all_time/erwayr": { discord_id: "discord-user" },
  });
  const embed = await buildProfileEmbed({ db, targetUser: { id: "discord-user" } });
  const value = embed.toJSON().fields.find(({ name }) => name.endsWith("Collection")).value;
  assert.equal(value, "**0 / 0** cartes\n**0** victoires");
  assert.equal(catalogAggregations(), 1);
});

test("Discord profile does not count cards when no linked profile exists", async () => {
  const { db, catalogAggregations } = createProfileDb();
  assert.equal(await buildProfileEmbed({ db, targetUser: { id: "missing-user" } }), null);
  assert.equal(catalogAggregations(), 0);
});

test("Discord profile displays the game with the longest measured playtime", async () => {
  const field = await discordField([
    { name: "Celeste", count: 10 },
    { name: "Overwatch", count: 0, trackedDurationMs: 12_153_761 },
    { name: "Rocket League", count: 0, trackedDurationMs: 13_719_163 },
  ]);
  assert.match(field, /Jeu favori: \*\*Rocket League \(3 h 48 min\)\*\*/);
});

test("Discord profile labels legacy points when playtime is unavailable", async () => {
  const field = await discordField([
    { name: "Overwatch", count: 2, trackedDurationMs: null },
    { name: "Celeste", count: 10 },
  ]);
  assert.match(field, /Jeu favori: \*\*Celeste \(10 points historiques\)\*\*/);
});

test("Discord profile distinguishes a short session from zero measured playtime", async () => {
  const started = await discordField([{ name: "Rocket League", count: 0, trackedDurationMs: 23_000 }]);
  const observed = await discordField([{ name: "Rocket League", count: 0, trackedDurationMs: 0 }]);
  const missing = await discordField([]);
  assert.match(started, /Rocket League \(< 1 min\)/);
  assert.match(observed, /Rocket League \(0 min\)/);
  assert.match(missing, /Jeu favori: \*\*—\*\*/);
});
