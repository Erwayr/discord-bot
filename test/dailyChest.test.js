"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { MessageFlags } = require("discord.js");

const {
  buildDailyChestEmbed,
  buildDailyChestStatsEmbed,
  forcedDailyChestTestReward,
  handleDailyChestInteraction,
  handleDailyChestStatsInteraction,
  openDailyChest,
  selectDailyChestReward,
  sendDailyChestTestMessage,
} = require("../script/dailyChest");
const {
  DAILY_CHEST_CARD_TEMPLATES,
} = require("../script/dailyChestCards");
const {
  DAILY_CHEST_STATS_COMMAND_NAME,
  slashCommandPayloads,
} = require("../app/slashCommands");

function clone(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function deepMerge(target, source) {
  const next = clone(target || {});
  for (const [key, value] of Object.entries(source || {})) {
    if (isPlainObject(value) && isPlainObject(next[key])) {
      next[key] = deepMerge(next[key], value);
    } else {
      next[key] = clone(value);
    }
  }
  return next;
}

function getPathValue(source, fieldPath) {
  return String(fieldPath)
    .split(".")
    .reduce((value, key) => (value == null ? undefined : value[key]), source);
}

function applyFieldPath(target, fieldPath, value) {
  const parts = String(fieldPath).split(".");
  let node = target;
  while (parts.length > 1) {
    const part = parts.shift();
    if (!node[part] || typeof node[part] !== "object") node[part] = {};
    node = node[part];
  }
  node[parts[0]] = clone(value);
}

class FakeSnapshot {
  constructor(ref, data) {
    this.id = ref.id;
    this.ref = ref;
    this._data = data == null ? null : clone(data);
    this.exists = data != null;
  }

  data() {
    return this._data == null ? undefined : clone(this._data);
  }

  get(fieldPath) {
    return getPathValue(this._data || {}, fieldPath);
  }
}

class FakeDocRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.id = path.split("/").pop();
  }

  collection(name) {
    return new FakeCollectionRef(this.db, `${this.path}/${name}`);
  }

  snapshot() {
    return new FakeSnapshot(this, this.db.store.get(this.path));
  }

  async get() {
    this.db.calls.gets.push(this.path);
    return this.snapshot();
  }

  async set(payload, options = {}) {
    this.db.calls.sets.push({ path: this.path, payload, options });
    this.db.setDoc(this.path, payload, options);
  }
}

class FakeCollectionRef {
  constructor(db, path, filters = [], limitCount = null) {
    this.db = db;
    this.path = path;
    this.filters = filters;
    this.limitCount = limitCount;
  }

  doc(id) {
    return new FakeDocRef(this.db, `${this.path}/${id}`);
  }

  where(fieldPath, op, value) {
    return new FakeCollectionRef(
      this.db,
      this.path,
      this.filters.concat([{ fieldPath, op, value }]),
      this.limitCount,
    );
  }

  limit(limitCount) {
    return new FakeCollectionRef(
      this.db,
      this.path,
      this.filters,
      Math.max(0, Math.floor(Number(limitCount) || 0)),
    );
  }

  async get() {
    this.db.calls.queries.push({
      path: this.path,
      filters: clone(this.filters),
      limitCount: this.limitCount,
    });
    const prefix = `${this.path}/`;
    const docs = [];
    for (const [path, data] of this.db.store.entries()) {
      if (!path.startsWith(prefix)) continue;
      const id = path.slice(prefix.length);
      if (!id || id.includes("/")) continue;
      if (!this.matchesFilters(data)) continue;
      docs.push(new FakeSnapshot(this.doc(id), data));
      if (this.limitCount != null && docs.length >= this.limitCount) break;
    }
    return {
      empty: docs.length === 0,
      docs,
      forEach: (callback) => docs.forEach(callback),
    };
  }

  matchesFilters(data) {
    return this.filters.every((filter) => {
      const actual = getPathValue(data || {}, filter.fieldPath);
      if (filter.op === "==") return actual === filter.value;
      throw new Error(`Unsupported fake where op: ${filter.op}`);
    });
  }
}

class FakeTransaction {
  constructor(db) {
    this.db = db;
  }

  async get(ref) {
    this.db.calls.txGets.push(ref.path);
    return ref.snapshot();
  }

  update(ref, payload) {
    this.db.calls.txUpdates.push({ path: ref.path, payload });
    const next = clone(this.db.store.get(ref.path) || {});
    for (const [fieldPath, value] of Object.entries(payload)) {
      applyFieldPath(next, fieldPath, value);
    }
    this.db.store.set(ref.path, next);
  }

  set(ref, payload, options = {}) {
    this.db.calls.txSets.push({ path: ref.path, payload, options });
    this.db.setDoc(ref.path, payload, options);
  }
}

class FakeDb {
  constructor(initialDocs = {}, options = {}) {
    this.store = new Map(
      Object.entries(initialDocs).map(([path, data]) => [path, clone(data)]),
    );
    this.transactionFailures = Array.isArray(options.transactionFailures)
      ? options.transactionFailures.slice()
      : [];
    this.resetCalls();
  }

  resetCalls() {
    this.calls = {
      gets: [],
      queries: [],
      sets: [],
      txGets: [],
      txSets: [],
      txUpdates: [],
      runTransactions: 0,
    };
  }

  collection(name) {
    return new FakeCollectionRef(this, name);
  }

  doc(path) {
    return new FakeDocRef(this, path);
  }

  async runTransaction(callback) {
    this.calls.runTransactions += 1;
    const result = await callback(new FakeTransaction(this));
    const failure = this.transactionFailures.shift();
    if (failure) throw failure;
    return result;
  }

  setDoc(path, payload, options = {}) {
    const current = options.merge ? this.store.get(path) || {} : {};
    this.store.set(path, deepMerge(current, payload));
  }

  data(path) {
    return clone(this.store.get(path));
  }
}

const NOW = new Date("2026-06-16T10:00:00.000Z");
const BASE_CONFIG = {
  timezone: "UTC",
  discord: {
    dailyChestChannelId: "1516374903203565621",
    logChannelId: "log-channel",
  },
  communityLevel: {
    enabled: true,
    baseXp: 100,
    growthXp: 0,
    maxLevel: 999,
    rankTitles: [
      { min: 0, label: "Start" },
      { min: 2, label: "Level 2" },
    ],
  },
};

function follower(overrides = {}) {
  return {
    pseudo: "Alice",
    discord_id: "111111111111111111",
    pops: { balance: 10, lifetimeEarned: 20, schemaVersion: 1 },
    ...overrides,
  };
}

function chestCardTemplate(id) {
  return clone(DAILY_CHEST_CARD_TEMPLATES.find((card) => card.id === id));
}

function embedField(embed, name) {
  const field = embed.fields.find((item) => item.name.includes(name));
  assert.ok(field, `missing field: ${name}`);
  return field.value;
}

test("daily chest stats slash command is registered with optional member option", () => {
  const payload = slashCommandPayloads().find(
    (command) => command.name === DAILY_CHEST_STATS_COMMAND_NAME,
  );

  assert.ok(payload);
  assert.equal(payload.name, "coffrestats");
  assert.match(payload.description, /statistiques/);
  assert.equal(payload.options?.[0]?.name, "membre");
  assert.equal(payload.options?.[0]?.required, false);
});

test("daily chest refuses members without a linked follower profile", async () => {
  const db = new FakeDb();

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "pops", amount: 37 },
  });

  assert.equal(result.status, "profile_missing");
  assert.equal(db.calls.runTransactions, 0);
});

test("daily chest slash command is restricted to chest and log channels", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower(),
  });
  const replies = [];
  const interaction = {
    channelId: "wrong-channel",
    user: { id: "111111111111111111" },
    replied: false,
    deferred: false,
    async reply(payload) {
      replies.push(payload);
      this.replied = true;
    },
    async deferReply() {
      throw new Error("deferReply should not run outside allowed channels");
    },
  };

  const result = await handleDailyChestInteraction(interaction, db, BASE_CONFIG);

  assert.equal(result.status, "wrong_channel");
  assert.equal(result.allowedChannelIds.length, 2);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
  assert.match(replies[0].content, /1516374903203565621/);
  assert.match(replies[0].content, /log-channel/);
  assert.equal(db.calls.gets.length, 0);
  assert.equal(db.calls.runTransactions, 0);
});

test("daily chest slash command is allowed in log channel", async () => {
  const db = new FakeDb();
  const edits = [];
  const interaction = {
    channelId: "log-channel",
    user: { id: "111111111111111111" },
    async reply(payload) {
      this.replied = true;
      this.initial = payload;
    },
    async editReply(payload) {
      edits.push(payload);
    },
  };

  const result = await handleDailyChestInteraction(interaction, db, BASE_CONFIG);

  assert.equal(result.status, "profile_missing");
  assert.equal(interaction.initial.files[0].name, "quest-chest-opening.gif");
  assert.equal(edits.length, 1);
  assert.match(edits[0].content, /Profil introuvable/);
  assert.deepEqual(edits[0].attachments, []);
  assert.deepEqual(edits[0].embeds, []);
});

test("daily chest stats slash command is restricted to chest and log channels", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower(),
  });
  const replies = [];
  const interaction = {
    channelId: "wrong-channel",
    user: { id: "111111111111111111" },
    replied: false,
    deferred: false,
    options: {
      getUser() {
        throw new Error("getUser should not run outside allowed channels");
      },
    },
    async reply(payload) {
      replies.push(payload);
      this.replied = true;
    },
    async deferReply() {
      throw new Error("deferReply should not run outside allowed channels");
    },
  };

  const result = await handleDailyChestStatsInteraction(
    interaction,
    db,
    BASE_CONFIG,
  );

  assert.equal(result.status, "wrong_channel");
  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
  assert.match(replies[0].content, /1516374903203565621/);
  assert.equal(db.calls.queries.length, 0);
  assert.equal(db.calls.runTransactions, 0);
});

test("daily chest stats slash command handles missing linked profile", async () => {
  const db = new FakeDb();
  const edits = [];
  const interaction = {
    channelId: "log-channel",
    user: { id: "111111111111111111", username: "AliceDiscord" },
    replied: false,
    deferred: false,
    options: {
      getUser() {
        return null;
      },
    },
    async deferReply(payload) {
      this.deferred = true;
      this.deferPayload = payload;
    },
    async editReply(payload) {
      edits.push(payload);
    },
  };

  const result = await handleDailyChestStatsInteraction(
    interaction,
    db,
    BASE_CONFIG,
  );

  assert.equal(result.status, "profile_missing");
  assert.equal(interaction.deferPayload, undefined);
  assert.equal(db.calls.queries.length, 1);
  assert.equal(db.calls.runTransactions, 0);
  assert.equal(db.calls.txUpdates.length, 0);
  assert.match(String(edits[0]), /Profil introuvable/);
});

test("daily chest stats slash command renders current member stats without writes", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      dailyChest: {
        totalOpenings: 12,
        lastOpenedDay: "2026-06-16",
        lastRewards: [
          { type: "pops", tier: "rare", amount: 150, message: "" },
          { type: "quest_bonus", tier: "rare", amount: 1, message: "" },
        ],
        stats: {
          trackedOpenings: 4,
          startedDay: "2026-06-13",
          byTier: { common: 1, small: 1, rare: 1, legendary: 1 },
          byType: { pops: 2, exp: 1, quest_bonus: 2, nothing: 1 },
          totals: { pops: 287, xp: 200, questBonusPct: 11 },
          multiRewardOpenings: 2,
        },
      },
    }),
  });
  const edits = [];
  const interaction = {
    channelId: "1516374903203565621",
    user: { id: "111111111111111111", username: "AliceDiscord" },
    replied: false,
    deferred: false,
    options: {
      getUser(name) {
        assert.equal(name, "membre");
        return null;
      },
    },
    async deferReply(payload) {
      this.deferred = true;
      this.deferPayload = payload;
    },
    async editReply(payload) {
      edits.push(payload);
    },
  };

  const result = await handleDailyChestStatsInteraction(
    interaction,
    db,
    BASE_CONFIG,
  );
  const finalEmbed = edits.at(-1).embeds[0].toJSON();

  assert.equal(result.status, "stats");
  assert.equal(result.profile.displayName, "Alice");
  assert.equal(result.totalOpenings, 12);
  assert.equal(result.stats.trackedOpenings, 4);
  assert.equal(db.calls.runTransactions, 0);
  assert.equal(db.calls.txUpdates.length, 0);
  assert.equal(db.calls.txSets.length, 0);
  assert.match(finalEmbed.title, /Coffres · Alice/);
  assert.match(finalEmbed.thumbnail.url, /epic-v2-open\.webp$/);
  assert.equal(finalEmbed.thumbnail.url, `attachment://${edits.at(-1).files[0].name}`);
  assert.match(embedField(finalEmbed, "Ouvertures"), /\*\*12\*\* au total\n\*\*4\*\* suivies/);
  const special = embedField(finalEmbed, "Coffres spéciaux");
  assert.match(special, /1 rare\n/);
  assert.match(special, /1 légendaire\n/);
  assert.match(special, /2 à gains multiples/);
  const totals = embedField(finalEmbed, "Gains cumulés");
  assert.match(totals, /287 POPS/);
  assert.match(totals, /200 EXP/);
  assert.match(totals, /\+11 %/);
  const last = embedField(finalEmbed, "Dernier coffre · 16/06/2026");
  assert.match(last, /\+150 POPS/);
  assert.match(last, /\+1 %/);
  assert.match(finalEmbed.footer.text, /13\/06\/2026/);
});

test("daily chest stats slash command can target another member", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower(),
    "followers_all_time/bob": follower({
      pseudo: "Bob",
      discord_id: "222222222222222222",
      dailyChest: {
        totalOpenings: 2,
        stats: {
          trackedOpenings: 2,
          byTier: { common: 0, small: 2, rare: 0, legendary: 0 },
          byType: { pops: 1, exp: 1, quest_bonus: 0, nothing: 0 },
          totals: { pops: 15, xp: 20, questBonusPct: 0 },
          multiRewardOpenings: 0,
        },
      },
    }),
  });
  const edits = [];
  const targetUser = { id: "222222222222222222", username: "BobDiscord" };
  const interaction = {
    channelId: "log-channel",
    user: { id: "111111111111111111", username: "AliceDiscord" },
    options: {
      getUser(name) {
        assert.equal(name, "membre");
        return targetUser;
      },
    },
    async deferReply() {},
    async editReply(payload) {
      edits.push(payload);
    },
  };

  const result = await handleDailyChestStatsInteraction(
    interaction,
    db,
    BASE_CONFIG,
  );
  const finalEmbed = edits.at(-1).embeds[0].toJSON();

  assert.equal(result.status, "stats");
  assert.equal(result.targetDiscordId, "222222222222222222");
  assert.equal(result.profile.displayName, "Bob");
  assert.equal(db.calls.queries[0].filters[0].value, "222222222222222222");
  assert.match(finalEmbed.title, /Coffres · Bob/);
  assert.match(finalEmbed.thumbnail.url, /closed\.webp$/);
  assert.match(embedField(finalEmbed, "Dernier coffre"), /Aucun gain enregistré/);
});

test("daily chest stats embed supports profiles without tracked stats", () => {
  const embed = buildDailyChestStatsEmbed(
    {
      status: "stats",
      profile: { displayName: "Alice" },
      totalOpenings: 3,
      stats: undefined,
      lastOpenedDay: "2026-06-15",
      lastReward: { type: "pops", tier: "small", amount: 5, message: "" },
    },
    { username: "AliceDiscord" },
  ).toJSON();

  assert.match(embed.title, /Coffres · Alice/);
  assert.match(embedField(embed, "Ouvertures"), /\*\*3\*\* au total\n\*\*0\*\* suivie/);
  assert.match(embedField(embed, "Coffres spéciaux"), /0 rare/);
  assert.match(embedField(embed, "Coffres spéciaux"), /0 légendaire/);
  const totals = embedField(embed, "Gains cumulés");
  assert.match(totals, /0 POPS/);
  assert.match(totals, /0 EXP/);
  assert.match(totals, /\+0 %/);
  assert.match(embedField(embed, "Dernier coffre"), /\+5 POPS/);
});

test("daily chest follows the rebalanced reward probabilities", () => {
  const counts = {};
  for (let sample = 0; sample < 1000; sample += 1) {
    let firstDraw = true;
    const reward = selectDailyChestReward({
      rng: () => {
        if (!firstDraw) return 0;
        firstDraw = false;
        return (sample + 0.5) / 1000;
      },
    });
    const key = `${reward.type}:${reward.tier}`;
    counts[key] = (counts[key] || 0) + 1;
  }
  assert.deepEqual(counts, {
    "nothing:common": 200,
    "pops:small": 340,
    "exp:small": 270,
    "quest_bonus:small": 120,
    "pops:rare": 45,
    "exp:rare": 15,
    "quest_bonus:legendary": 10,
  });
});

for (const { tier, roll, min, max } of [
  { tier: "small", roll: 0.5, min: 100, max: 350 },
  { tier: "rare", roll: 0.96, min: 400, max: 700 },
  { tier: "legendary", roll: 0.999, min: 600, max: 1000 },
]) {
  for (const [bound, amountRoll, amount] of [
    ["minimum", 0, min],
    ["maximum", 0.999999999, max],
  ]) {
    test(`daily chest ${tier} POPS ${bound} matches the wallet, ledger, claim, stats and display`, async () => {
      const db = new FakeDb({
        "followers_all_time/alice": follower(),
        "participants/alice": { pseudo: "Alice" },
      });
      const draws = [roll, amountRoll];
      const result = await openDailyChest(db, {
        discordId: "111111111111111111",
        config: BASE_CONFIG,
        now: NOW,
        rng: () => {
          assert.ok(draws.length > 0, "Unexpected reward draw");
          return draws.shift();
        },
      });
      const doc = db.data("followers_all_time/alice");
      const claim = db.data(
        "followers_all_time/alice/daily_chest_claims/2026-06-16",
      );
      const transaction = db.data(
        "followers_all_time/alice/pops_transactions/daily_chest_2026-06-16",
      );
      const embed = buildDailyChestEmbed(result, { username: "Alice" }).toJSON();

      assert.equal(result.status, "opened");
      assert.equal(draws.length, 0);
      assert.equal(result.rewards.find((reward) => reward.type === "pops").amount, amount);
      assert.equal(doc.pops.balance, 10 + amount);
      assert.equal(doc.pops.lifetimeEarned, 20 + amount);
      assert.equal(doc.dailyChest.stats.totals.pops, amount);
      assert.equal(transaction.amount, amount);
      assert.equal(transaction.balanceBefore, 10);
      assert.equal(transaction.balanceAfter, 10 + amount);
      assert.deepEqual(claim.rewards, result.rewards);
      assert.deepEqual(transaction.rewards, result.rewards);
      assert.deepEqual(doc.dailyChest.lastRewards, result.rewards);
      assert.ok(embed.description.includes(`♦️ **+${amount} POPS**`));
      assert.equal(db.data("participants/alice").pops, undefined);
    });
  }
}

test("daily chest credits POPS and writes an idempotent ledger entry", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower(),
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "pops", amount: 37 },
  });

  assert.equal(result.status, "opened");
  assert.equal(result.totalOpenings, 1);
  assert.equal(db.data("followers_all_time/alice").pops.balance, 47);
  assert.equal(db.data("followers_all_time/alice").pops.lifetimeEarned, 57);
  assert.equal(
    db.data("followers_all_time/alice/daily_chest_claims/2026-06-16").reward
      .amount,
    37,
  );
  assert.deepEqual(
    db.data("followers_all_time/alice/daily_chest_claims/2026-06-16").rewards,
    [{ type: "pops", tier: "custom", amount: 37, message: "" }],
  );
  assert.equal(
    db.data(
      "followers_all_time/alice/pops_transactions/daily_chest_2026-06-16",
    ).type,
    "daily_chest",
  );
  assert.deepEqual(db.data("followers_all_time/alice").dailyChest.stats, {
    trackedOpenings: 1,
    startedDay: "2026-06-16",
    byTier: { common: 0, small: 1, rare: 0, legendary: 0 },
    byType: { pops: 1, exp: 0, quest_bonus: 0, nothing: 0 },
    totals: { pops: 37, xp: 0, questBonusPct: 0 },
    multiRewardOpenings: 0,
  });
  assert.deepEqual(
    result.stats,
    db.data("followers_all_time/alice").dailyChest.stats,
  );
});

test("daily chest retries expired transactions without double credit", async () => {
  const expiredTransactionError = Object.assign(
    new Error(
      "3 INVALID_ARGUMENT: The referenced transaction has expired or is no longer valid.",
    ),
    { code: 3 },
  );
  const db = new FakeDb(
    {
      "followers_all_time/alice": follower({
        dailyChest: { totalOpenings: 6 },
      }),
    },
    { transactionFailures: [expiredTransactionError] },
  );

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "pops", amount: 37 },
  });

  const claim = db.data(
    "followers_all_time/alice/daily_chest_claims/2026-06-16",
  );
  const transaction = db.data(
    "followers_all_time/alice/pops_transactions/daily_chest_2026-06-16",
  );

  assert.equal(result.status, "opened");
  assert.equal(db.calls.runTransactions, 2);
  assert.equal(db.data("followers_all_time/alice").pops.balance, 47);
  assert.equal(db.data("followers_all_time/alice").pops.lifetimeEarned, 57);
  assert.equal(db.data("followers_all_time/alice").dailyChest.totalOpenings, 7);
  assert.equal(
    db.data("followers_all_time/alice").dailyChest.stats.trackedOpenings,
    1,
  );
  assert.equal(claim.reward.amount, 37);
  assert.match(
    claim.openRequestId,
    /^daily_chest_2026-06-16_111111111111111111_/,
  );
  assert.equal(transaction.amount, 37);
  assert.deepEqual(
    db
      .data("followers_all_time/alice")
      .cards_generated.map((card) => card.id),
    ["discord_chest_opener"],
  );
});

test("daily chest legendary POPS are drawn once before a transaction retry", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower(),
  });
  const runTransaction = db.runTransaction.bind(db);
  db.runTransaction = async (callback) => {
    const before = new Map(db.store);
    const result = await runTransaction(callback);
    if (db.calls.runTransactions === 1) {
      // Discard the first attempt's writes, as Firestore does on an aborted commit.
      db.store = before;
      throw Object.assign(new Error("Transaction aborted"), { code: 10 });
    }
    return result;
  };
  let draws = 0;
  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "quest_bonus", tier: "legendary", amount: 10 },
    rng: () => {
      draws += 1;
      return draws === 1 ? 0.25 : 0.999999999;
    },
  });
  const doc = db.data("followers_all_time/alice");
  const claim = db.data(
    "followers_all_time/alice/daily_chest_claims/2026-06-16",
  );
  const transaction = db.data(
    "followers_all_time/alice/pops_transactions/daily_chest_2026-06-16",
  );

  assert.equal(result.status, "opened");
  assert.equal(db.calls.runTransactions, 2);
  assert.equal(draws, 1);
  assert.equal(doc.pops.balance, 710);
  assert.equal(doc.pops.lifetimeEarned, 720);
  assert.equal(doc.dailyChest.totalOpenings, 1);
  assert.equal(doc.dailyChest.stats.trackedOpenings, 1);
  assert.equal(doc.dailyChest.stats.totals.pops, 700);
  assert.equal(transaction.amount, 700);
  assert.deepEqual(claim.rewards, result.rewards);
  assert.deepEqual(transaction.rewards, result.rewards);
  assert.equal(result.rewards.find((reward) => reward.type === "pops").amount, 700);
});

test("daily chest POPS card puts the gain first without the casino grid", () => {
  const embed = buildDailyChestEmbed({
    reward: { type: "pops", tier: "small", amount: 37 },
  }).toJSON();

  assert.equal(embed.title, "🔹 Coffre runique");
  assert.equal(embed.color, 0x67e8f9);
  assert.equal(embed.description, "♦️ **+37 POPS**");
  assert.doesNotMatch(JSON.stringify(embed), /Tirage de|JACKPOT|\x60\x60\x60|Impact|Bilan/);
});

test("daily chest stats do not backfill existing total openings", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      dailyChest: {
        totalOpenings: 5,
        lastOpenedDay: "2026-06-15",
      },
    }),
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: {
      type: "nothing",
      tier: "common",
      message: "Rien, mais avec panache.",
    },
  });
  const doc = db.data("followers_all_time/alice");
  const embed = buildDailyChestEmbed(result, { username: "Alice" }).toJSON();

  assert.equal(result.status, "opened");
  assert.equal(result.totalOpenings, 6);
  assert.equal(doc.dailyChest.totalOpenings, 6);
  assert.equal(doc.dailyChest.stats.trackedOpenings, 1);
  assert.equal(doc.dailyChest.stats.startedDay, "2026-06-16");
  assert.match(embed.footer.text, /6 ouvertures.*0 rare.*0 légendaire/);
  assert.deepEqual(result.stats.totals, { pops: 0, xp: 0, questBonusPct: 0 });
  assert.equal(embedField(embed, "Bilan des coffres"), "♦️ **0 POPS**  ·  ✨ **0 EXP**");
  assert.doesNotMatch(embed.description, /Suivis/);
});

test("daily chest unlocks Ouvre-boite at 7 openings even with no reward", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      dailyChest: { totalOpenings: 6, lastOpenedDay: "2026-06-15" },
    }),
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: {
      type: "nothing",
      tier: "common",
      message: "Rien du tout.",
    },
  });
  const doc = db.data("followers_all_time/alice");
  const embed = buildDailyChestEmbed(result, { username: "Alice" }).toJSON();

  assert.equal(result.totalOpenings, 7);
  assert.deepEqual(result.grantedCards.map((card) => card.id), [
    "discord_chest_opener",
  ]);
  assert.deepEqual(doc.cards_generated.map((card) => card.id), [
    "discord_chest_opener",
  ]);
  assert.equal(doc.cards_generated[0].pseudo, "Alice");
  assert.equal(doc.cards_generated[0].isAlreadyView, false);
  assert.match(embed.description, /Ouvre-boîte/);
});

test("daily chest unlocks Accro au coffre at 30 openings", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      dailyChest: { totalOpenings: 29, lastOpenedDay: "2026-06-15" },
      cards_generated: [chestCardTemplate("discord_chest_opener")],
    }),
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "pops", amount: 5 },
  });
  const ids = db
    .data("followers_all_time/alice")
    .cards_generated.map((card) => card.id);

  assert.equal(result.totalOpenings, 30);
  assert.deepEqual(result.grantedCards.map((card) => card.id), [
    "discord_chest_addict",
  ]);
  assert.deepEqual(ids, ["discord_chest_opener", "discord_chest_addict"]);
});

test("daily chest catches up all missing cards at 100 openings", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      dailyChest: { totalOpenings: 99, lastOpenedDay: "2026-06-15" },
    }),
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "exp", amount: 5 },
  });
  const ids = db
    .data("followers_all_time/alice")
    .cards_generated.map((card) => card.id);

  assert.equal(result.totalOpenings, 100);
  assert.deepEqual(result.grantedCards.map((card) => card.id), [
    "discord_chest_opener",
    "discord_chest_addict",
    "discord_living_vault",
  ]);
  assert.deepEqual(ids, result.grantedCards.map((card) => card.id));
});

test("daily chest separates today's reward from cumulative gains and opening counts", () => {
  const embed = buildDailyChestEmbed(
    {
      dayKey: "2026-06-16",
      totalOpenings: 12,
      reward: { type: "pops", tier: "small", amount: 37 },
      stats: {
        trackedOpenings: 4,
        startedDay: "2026-06-13",
        byTier: { common: 1, small: 1, rare: 1, legendary: 1 },
        byType: { pops: 2, exp: 1, quest_bonus: 2, nothing: 1 },
        totals: { pops: 287, xp: 200, questBonusPct: 11 },
        multiRewardOpenings: 2,
      },
    },
    { username: "Alice" },
  ).toJSON();

  assert.match(embed.footer.text, /12 ouvertures.*1 rare.*1 légendaire/);
  assert.doesNotMatch(embed.footer.text, /1 rares|1 légendaires/);
  assert.equal(embed.description, "♦️ **+37 POPS**");
  assert.deepEqual(embedField(embed, "Bilan des coffres").split("\n"), [
    "♦️ **287 POPS**  ·  ✨ **200 EXP**",
    "🍀 **+11 %** de progression de quête",
  ]);
});

test("daily chest uses nested stats after a card unlock and hides them in previews", () => {
  const result = {
    reward: { type: "nothing", tier: "common" },
    rewardResult: {
      totalOpenings: 7,
      grantedCards: [{ title: "Ouvre-boîte" }],
      stats: { trackedOpenings: 5, totals: { pops: 945, xp: 85 } },
    },
  };
  const embed = buildDailyChestEmbed(result).toJSON();
  assert.match(embed.description, /Ouvre-boîte/);
  assert.equal(embedField(embed, "Bilan des coffres"), "♦️ **945 POPS**  ·  ✨ **85 EXP**");
  assert.match(embed.footer.text, /7 ouvertures/);

  const preview = buildDailyChestEmbed({ ...result, testMode: true }).toJSON();
  assert.match(preview.footer.text, /Aucun gain appliqué/);
  assert.doesNotMatch(JSON.stringify(preview), /Bilan|945 POPS|85 EXP|ouvertures/);
});

test("daily chest cards identify rare and legendary rewards and list each gain", () => {
  const rareEmbed = buildDailyChestEmbed(
    {
      dayKey: "2026-06-16",
      reward: { type: "pops", tier: "rare", amount: 150 },
      rewards: [
        { type: "pops", tier: "rare", amount: 150 },
        { type: "quest_bonus", tier: "rare", amount: 1 },
      ],
    },
    { username: "Alice" },
  ).toJSON();
  const legendaryEmbed = buildDailyChestEmbed(
    {
      dayKey: "2026-06-16",
      reward: { type: "quest_bonus", tier: "legendary", amount: 10 },
      rewards: [
        { type: "quest_bonus", tier: "legendary", amount: 10 },
        { type: "pops", tier: "legendary", amount: 250 },
        { type: "exp", tier: "legendary", amount: 200 },
      ],
    },
    { username: "Alice" },
  ).toJSON();

  assert.equal(rareEmbed.title, "💎 Coffre rare");
  assert.equal(rareEmbed.color, 0xc084fc);
  assert.deepEqual(rareEmbed.description.split("\n"), [
    "♦️ **+150 POPS**",
    "🍀 **+1 %** de progression de quête",
  ]);
  assert.equal(legendaryEmbed.title, "👑 Coffre légendaire");
  assert.equal(legendaryEmbed.color, 0xfacc15);
  assert.deepEqual(legendaryEmbed.description.split("\n").slice(-3), [
    "🍀 **+10 %** de progression de quête",
    "♦️ **+250 POPS**",
    "✨ **+200 EXP**",
  ]);
  assert.doesNotMatch(legendaryEmbed.description, /JACKPOT|TIRAGE|\x60\x60\x60/);
});

test("daily chest nothing embed appends laughing emoji to funny message", () => {
  const embed = buildDailyChestEmbed(
    {
      dayKey: "2026-06-16",
      reward: {
        type: "nothing",
        tier: "common",
        amount: 0,
        message: "Rien, mais avec panache.",
      },
    },
    { username: "Alice" },
  ).toJSON();

  assert.match(embed.description, /Rien, mais avec panache\. \uD83D\uDE02$/);
  assert.equal(embed.title, "💨 Coffre vide");
  assert.equal(embed.color, 0x94a3b8);
  assert.doesNotMatch(embed.description, /Commun/);
  assert.doesNotMatch(embed.description, /TIRAGE/);
});

test("daily chest test reward parser supports forced reward aliases", () => {
  const rng = () => 0;

  assert.deepEqual(forcedDailyChestTestReward("pops", rng), {
    type: "pops",
    tier: "small",
    amount: 225,
    message: "",
  });
  assert.deepEqual(forcedDailyChestTestReward("pops rare", rng), {
    type: "pops",
    tier: "rare",
    amount: 500,
    message: "",
  });
  assert.deepEqual(forcedDailyChestTestReward("exp rare", rng), {
    type: "exp",
    tier: "rare",
    amount: 150,
    message: "",
  });
  assert.deepEqual(forcedDailyChestTestReward("chance", rng), {
    type: "quest_bonus",
    tier: "small",
    amount: 1,
    message: "",
  });
  assert.deepEqual(forcedDailyChestTestReward("legendaire", rng), {
    type: "quest_bonus",
    tier: "legendary",
    amount: 10,
    message: "",
  });

  const nothing = forcedDailyChestTestReward("rien", rng);
  assert.equal(nothing.type, "nothing");
  assert.equal(nothing.tier, "common");
  assert.equal(nothing.amount, 0);
  assert.ok(nothing.message);
});

test("daily chest does not double credit the same day", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      dailyChest: { totalOpenings: 6 },
    }),
  });

  await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "pops", amount: 37 },
  });
  db.resetCalls();

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "pops", amount: 250 },
  });

  assert.equal(result.status, "already_opened");
  assert.equal(db.data("followers_all_time/alice").pops.balance, 47);
  assert.equal(
    db.data("followers_all_time/alice").dailyChest.stats.trackedOpenings,
    1,
  );
  assert.equal(
    db.data("followers_all_time/alice").dailyChest.stats.totals.pops,
    37,
  );
  assert.equal(db.data("followers_all_time/alice").dailyChest.totalOpenings, 7);
  assert.deepEqual(
    db
      .data("followers_all_time/alice")
      .cards_generated.map((card) => card.id),
    ["discord_chest_opener"],
  );
  assert.equal(db.calls.runTransactions, 1);
  assert.equal(db.calls.txUpdates.length, 0);
  assert.equal(db.calls.txSets.length, 0);
});

test("daily chest already opened displays the next reset as a Discord countdown", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower(),
  });

  await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "pops", amount: 37 },
  });
  db.resetCalls();

  const edits = [];
  const interaction = {
    channelId: "1516374903203565621",
    user: { id: "111111111111111111" },
    async reply() {
      this.replied = true;
    },
    async editReply(payload) {
      edits.push(payload);
    },
  };

  const result = await handleDailyChestInteraction(
    interaction,
    db,
    BASE_CONFIG,
    { now: NOW },
  );

  assert.equal(result.status, "already_opened");
  assert.equal(edits.length, 1);
  assert.match(edits[0].content, /Coffre déjà ouvert aujourd’hui/);
  const reset = Date.parse("2026-06-17T00:00:00Z") / 1000;
  assert.ok(edits[0].content.includes(`<t:${reset}:R>`));
  assert.ok(edits[0].content.includes(`<t:${reset}:t>`));
  assert.deepEqual(edits[0].attachments, []);
  assert.equal(db.calls.txUpdates.length, 0);
  assert.equal(db.calls.txSets.length, 0);
});

test("daily chest EXP reward recalculates community level", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      communityLevel: {
        rank: 5,
        level: 1,
        xpTotal: 90,
        xpInLevel: 90,
        xpForNext: 100,
        rankName: "Start",
      },
    }),
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "exp", amount: 15 },
  });

  const community = db.data("followers_all_time/alice").communityLevel;
  assert.equal(result.status, "opened");
  assert.equal(community.level, 2);
  assert.equal(community.xpTotal, 105);
  assert.equal(community.xpInLevel, 5);
  assert.equal(community.xpForNext, 100);
  assert.equal(community.rankName, "Level 2");
  assert.equal(community.dailyChestXpTotal, 15);
  assert.equal(db.data("followers_all_time/alice").dailyChest.stats.byType.exp, 1);
  assert.equal(db.data("followers_all_time/alice").dailyChest.stats.totals.xp, 15);
});

test("daily chest quest bonus caps monthly progress and mirrors participants", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      live_presence: {
        "2026-06": { progress_pct: 98 },
      },
    }),
    "participants/alice": { pseudo: "Alice" },
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "quest_bonus", amount: 10 },
  });

  assert.equal(result.status, "opened");
  assert.equal(
    db.data("followers_all_time/alice").live_presence["2026-06"].progress_pct,
    100,
  );
  assert.equal(db.data("participants/alice").progress_pct, 100);
  assert.equal(db.data("participants/alice").quest_progress_pct, 100);
  assert.equal(
    db.data("participants/alice").live_presence["2026-06"].progress_pct,
    100,
  );
  assert.equal(
    db.data("followers_all_time/alice").dailyChest.stats.byType.quest_bonus,
    1,
  );
  assert.equal(
    db.data("followers_all_time/alice").dailyChest.stats.totals.questBonusPct,
    10,
  );
});

test("daily chest bonus credits the active cycle and keeps its daily claim across cycles", async () => {
  const cycle = { id: "new_cycle", startedAtMs: NOW.getTime() - 1000 };
  const db = new FakeDb({
    "site_config/quest_cycle": cycle,
    "followers_all_time/alice": follower({ live_presence: { "2026-06": { progress_pct: 98 } } }),
    "participants/alice": { pseudo: "Alice" },
  });
  const options = { discordId: "111111111111111111", config: BASE_CONFIG, now: NOW, reward: { type: "quest_bonus", amount: 10 } };
  await openDailyChest(db, options);
  assert.equal(db.data("followers_all_time/alice").quest_cycle.progress_pct, 10);
  assert.equal(db.data("followers_all_time/alice").live_presence["2026-06"].progress_pct, 98);
  assert.equal(db.data("participants/alice").quest_cycle.id, cycle.id);
  await openDailyChest(db, options);
  assert.equal(db.data("followers_all_time/alice").quest_cycle.progress_pct, 10);
});

test("daily chest rare POPS also applies quest bonus", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      live_presence: {
        "2026-06": { progress_pct: 40 },
      },
    }),
    "participants/alice": { pseudo: "Alice" },
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "pops", tier: "rare", amount: 150 },
  });

  const doc = db.data("followers_all_time/alice");
  const claim = db.data(
    "followers_all_time/alice/daily_chest_claims/2026-06-16",
  );
  const transaction = db.data(
    "followers_all_time/alice/pops_transactions/daily_chest_2026-06-16",
  );

  assert.equal(result.status, "opened");
  assert.equal(result.rewards.length, 2);
  assert.deepEqual(
    result.rewards.map((reward) => reward.type),
    ["pops", "quest_bonus"],
  );
  assert.equal(doc.pops.balance, 160);
  assert.equal(doc.live_presence["2026-06"].progress_pct, 41);
  assert.equal(db.data("participants/alice").progress_pct, 41);
  assert.equal(claim.reward.type, "pops");
  assert.equal(claim.rewards.length, 2);
  assert.equal(doc.dailyChest.lastRewards.length, 2);
  assert.equal(transaction.amount, 150);
  assert.equal(transaction.rewards.length, 2);
  assert.equal(doc.dailyChest.stats.trackedOpenings, 1);
  assert.equal(doc.dailyChest.stats.byTier.rare, 1);
  assert.equal(doc.dailyChest.stats.byType.pops, 1);
  assert.equal(doc.dailyChest.stats.byType.quest_bonus, 1);
  assert.equal(doc.dailyChest.stats.totals.pops, 150);
  assert.equal(doc.dailyChest.stats.totals.questBonusPct, 1);
  assert.equal(doc.dailyChest.stats.multiRewardOpenings, 1);
});

test("daily chest rare EXP also applies quest bonus", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      communityLevel: {
        rank: 5,
        level: 1,
        xpTotal: 0,
        xpInLevel: 0,
        xpForNext: 100,
        rankName: "Start",
      },
      live_presence: {
        "2026-06": { progress_pct: 99 },
      },
    }),
    "participants/alice": { pseudo: "Alice" },
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "exp", tier: "rare", amount: 150 },
  });

  const doc = db.data("followers_all_time/alice");
  const claim = db.data(
    "followers_all_time/alice/daily_chest_claims/2026-06-16",
  );

  assert.equal(result.status, "opened");
  assert.deepEqual(
    result.rewards.map((reward) => reward.type),
    ["exp", "quest_bonus"],
  );
  assert.equal(doc.communityLevel.xpTotal, 150);
  assert.equal(doc.communityLevel.dailyChestXpTotal, 150);
  assert.equal(doc.live_presence["2026-06"].progress_pct, 100);
  assert.equal(db.data("participants/alice").quest_progress_pct, 100);
  assert.equal(claim.reward.type, "exp");
  assert.equal(claim.rewards.length, 2);
  assert.equal(doc.dailyChest.stats.byTier.rare, 1);
  assert.equal(doc.dailyChest.stats.byType.exp, 1);
  assert.equal(doc.dailyChest.stats.byType.quest_bonus, 1);
  assert.equal(doc.dailyChest.stats.totals.xp, 150);
  assert.equal(doc.dailyChest.stats.totals.questBonusPct, 1);
  assert.equal(doc.dailyChest.stats.multiRewardOpenings, 1);
  assert.equal(
    db.data(
      "followers_all_time/alice/pops_transactions/daily_chest_2026-06-16",
    ),
    undefined,
  );
});

test("daily chest legendary applies quest bonus POPS and EXP", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      communityLevel: {
        rank: 5,
        level: 1,
        xpTotal: 0,
        xpInLevel: 0,
        xpForNext: 100,
        rankName: "Start",
      },
      live_presence: {
        "2026-06": { progress_pct: 95 },
      },
    }),
    "participants/alice": { pseudo: "Alice" },
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "quest_bonus", tier: "legendary", amount: 10 },
    rng: () => 0.5,
  });

  const doc = db.data("followers_all_time/alice");
  const claim = db.data(
    "followers_all_time/alice/daily_chest_claims/2026-06-16",
  );
  const transaction = db.data(
    "followers_all_time/alice/pops_transactions/daily_chest_2026-06-16",
  );

  assert.equal(result.status, "opened");
  assert.deepEqual(
    result.rewards.map((reward) => reward.type),
    ["quest_bonus", "pops", "exp"],
  );
  assert.equal(doc.live_presence["2026-06"].progress_pct, 100);
  assert.equal(doc.pops.balance, 810);
  assert.equal(doc.pops.lifetimeEarned, 820);
  assert.equal(doc.communityLevel.xpTotal, 200);
  assert.equal(doc.communityLevel.dailyChestXpTotal, 200);
  assert.equal(db.data("participants/alice").progress_pct, 100);
  assert.equal(claim.reward.type, "quest_bonus");
  assert.equal(claim.rewards.length, 3);
  assert.equal(doc.dailyChest.lastRewards.length, 3);
  assert.equal(transaction.amount, 800);
  assert.equal(transaction.rewards.length, 3);
  assert.equal(doc.dailyChest.stats.byTier.legendary, 1);
  assert.equal(doc.dailyChest.stats.byType.quest_bonus, 1);
  assert.equal(doc.dailyChest.stats.byType.pops, 1);
  assert.equal(doc.dailyChest.stats.byType.exp, 1);
  assert.equal(doc.dailyChest.stats.totals.pops, 800);
  assert.equal(doc.dailyChest.stats.totals.xp, 200);
  assert.equal(doc.dailyChest.stats.totals.questBonusPct, 10);
  assert.equal(doc.dailyChest.stats.multiRewardOpenings, 1);
});

test("daily chest does not double credit bundled rewards same day", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower({
      communityLevel: {
        rank: 5,
        level: 1,
        xpTotal: 0,
        xpInLevel: 0,
        xpForNext: 100,
        rankName: "Start",
      },
      live_presence: {
        "2026-06": { progress_pct: 0 },
      },
    }),
  });

  const opened = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "quest_bonus", tier: "legendary", amount: 10 },
    rng: () => 0,
  });
  db.resetCalls();

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "quest_bonus", tier: "legendary", amount: 10 },
    rng: () => 0.999999999,
  });
  const doc = db.data("followers_all_time/alice");

  assert.equal(result.status, "already_opened");
  assert.deepEqual(result.rewards, opened.rewards);
  assert.equal(result.rewards.find((reward) => reward.type === "pops").amount, 600);
  assert.equal(doc.pops.balance, 610);
  assert.equal(doc.communityLevel.xpTotal, 200);
  assert.equal(doc.live_presence["2026-06"].progress_pct, 10);
  assert.equal(doc.dailyChest.stats.trackedOpenings, 1);
  assert.equal(doc.dailyChest.stats.byTier.legendary, 1);
  assert.equal(doc.dailyChest.stats.multiRewardOpenings, 1);
  assert.equal(db.calls.txUpdates.length, 0);
  assert.equal(db.calls.txSets.length, 0);
});

test("daily chest nothing reward records claim without wallet or progress writes", async () => {
  const db = new FakeDb({
    "followers_all_time/alice": follower(),
  });

  const result = await openDailyChest(db, {
    discordId: "111111111111111111",
    config: BASE_CONFIG,
    now: NOW,
    reward: { type: "nothing", message: "Rien, mais avec panache." },
  });

  const doc = db.data("followers_all_time/alice");
  assert.equal(result.status, "opened");
  assert.equal(doc.pops.balance, 10);
  assert.equal(doc.communityLevel, undefined);
  assert.equal(doc.live_presence, undefined);
  assert.equal(doc.dailyChest.totalOpenings, 1);
  assert.deepEqual(doc.dailyChest.stats, {
    trackedOpenings: 1,
    startedDay: "2026-06-16",
    byTier: { common: 1, small: 0, rare: 0, legendary: 0 },
    byType: { pops: 0, exp: 0, quest_bonus: 0, nothing: 1 },
    totals: { pops: 0, xp: 0, questBonusPct: 0 },
    multiRewardOpenings: 0,
  });
  assert.equal(
    db.data("followers_all_time/alice/daily_chest_claims/2026-06-16").reward
      .type,
    "nothing",
  );
  assert.equal(
    db.data(
      "followers_all_time/alice/pops_transactions/daily_chest_2026-06-16",
    ),
    undefined,
  );
});

test("daily chest test message renders preview without Firestore dependencies", async () => {
  const sentMessages = [];
  const message = {
    author: { id: "999999999999999999", username: "Tester" },
    member: { displayName: "Tester" },
    channel: {
      async send(payload) {
        const sent = {
          payload,
          edits: [],
          async edit(nextPayload) {
            this.edits.push(nextPayload);
            this.payload = nextPayload;
          },
        };
        sentMessages.push(sent);
        return sent;
      },
    },
  };

  const result = await sendDailyChestTestMessage(message, {
    config: BASE_CONFIG,
    now: NOW,
    animationDelayMs: 0,
    forceReward: "legendaire",
    rng: () => 0.1,
  });

  assert.equal(result.testMode, true);
  assert.equal(result.reward.type, "quest_bonus");
  assert.equal(result.reward.tier, "legendary");
  assert.equal(result.rewards.length, 3);
  assert.equal(result.rewards.find((reward) => reward.type === "pops").amount, 640);
  assert.equal(sentMessages.length, 1);
  const finalEdit = sentMessages[0].edits.at(-1);
  const finalEmbed = finalEdit.embeds[0].toJSON();
  assert.equal(finalEdit.embeds.length, 1);
  assert.equal(finalEmbed.title, "👑 Coffre légendaire");
  assert.match(finalEmbed.footer.text, /Aucun gain appliqué/);
  assert.match(finalEmbed.description, /\+10 %/);
  assert.match(finalEmbed.description, /\+640 POPS/);
  assert.match(finalEmbed.description, /\+200 EXP/);
  assert.doesNotMatch(JSON.stringify(finalEmbed), /ouvertures|TIRAGE|JACKPOT/i);
  assert.equal(sentMessages[0].edits.length, 1);
});
