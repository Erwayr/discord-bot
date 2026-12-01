"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { buildProfileEmbed } = require("../script/profileHandler");
const { createMemoryFirestore } = require("./helpers/live-chest-firestore.cjs");

async function discordField(gamesHistory) {
  const store = createMemoryFirestore({
    "followers_all_time/erwayr": { discord_id: "discord-user", games_history: gamesHistory },
  });
  const db = {
    collection(name) {
      const collection = store.collection(name);
      if (name === "gagnants") return { async get() { return (await collection.get()).docs; } };
      return collection;
    },
  };
  const embed = await buildProfileEmbed({ db, targetUser: { id: "discord-user", username: "Erwayr" } });
  return embed.toJSON().fields.find(({ name }) => name.endsWith("Discord")).value;
}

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
