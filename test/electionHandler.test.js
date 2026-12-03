"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const electionHandler = require("../script/electionHandler");
const { startElectionAutoClose } = require("../script/electionAutoClose");
const { AUTO_CLOSE_DELAY, finishElection } = require("../script/electionSettlement");

const GUILD_ID = "123456789012345678";
const CHANNEL_ID = "223456789012345678";
const POLL_ID = "323456789012345678";
const PREVIOUS = "423456789012345678";
const RETURNING = "523456789012345678";
const NOW = Date.UTC(2026, 11, 3, 10);
const TEST_ELECTION_ID = "2026-11";
const CARD_PATH = "cards_collections/guardian";
const FOLLOWER_PATH = "followers_all_time/returning";

function fakeFirestore(actions, initialDocs) {
  const docs = new Map(Object.entries(initialDocs));
  const listeners = new Set();
  const owner = Symbol("Firestore client");
  let transactions = Promise.resolve();

  function write(ref, values, merge) {
    const data = merge ? { ...docs.get(ref.path) } : {};
    for (const [key, value] of Object.entries(values)) {
      if (value?.constructor.name === "NumericIncrementTransform") {
        data[key] = (data[key] ?? 0) + value.operand;
      } else if (value?.constructor.name === "ArrayUnionTransform") {
        data[key] = [...new Set([...(data[key] ?? []), ...value.elements])];
      } else {
        data[key] = value;
      }
    }
    docs.set(ref.path, data);
    if (ref.path === "overlay_state_signals/guardian") {
      assert.ok(data.configRevision);
      actions.push("signal");
    }
  }

  function doc(path) {
    const ref = {
      path,
      owner,
      id: path.split("/").at(-1),
      async get() {
        const data = docs.get(path);
        return { ref, id: ref.id, exists: data != null, data: () => data };
      },
      async set(value) { write(ref, value, false); actions.push("create"); },
      async update(value) { write(ref, value, true); actions.push("update"); },
    };
    return ref;
  }

  function query(collection, { filters = [], order, limit, cursor } = {}) {
    const options = { filters, order, limit, cursor };
    const ref = {
      owner,
      doc: (id) => doc(`${collection}/${id}`),
      where: (field, op, value) => query(collection, { ...options, filters: [...filters, { field, op, value }] }),
      orderBy: (field, direction) => query(collection, { ...options, order: { field, direction } }),
      limit: (count) => query(collection, { ...options, limit: count }),
      startAfter: (snapshot) => query(collection, { ...options, cursor: snapshot.id }),
      async get() {
        let matches = [...docs.entries()].filter(([path, data]) =>
          path.startsWith(`${collection}/`) && filters.every(({ field, op, value }) => {
            if (op === "==") return data[field] === value;
            assert.equal(op, ">");
            return data[field] > value;
          }),
        );
        if (order) {
          matches = matches.filter(([, data]) => Object.hasOwn(data, order.field));
          assert.equal(order.direction, "desc");
          matches.sort(([, a], [, b]) => Number(b[order.field]) - Number(a[order.field]));
        }
        if (cursor) matches = matches.slice(matches.findIndex(([path]) => path.endsWith(`/${cursor}`)) + 1);
        matches = matches.slice(0, limit);
        const snapshots = await Promise.all(matches.map(([path]) => doc(path).get()));
        return { empty: snapshots.length === 0, size: snapshots.length, docs: snapshots };
      },
      onSnapshot(next, error) {
        const listener = { next, error, ref };
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    return ref;
  }

  const db = {
    collection: query,
    runTransaction(callback) {
      const current = transactions.then(async () => {
        const pending = [];
        const result = await callback({
          get(ref) {
            assert.equal(ref.owner, owner, "transactions need refs from their Firestore client");
            return ref.get();
          },
          update: (ref, value) => pending.push(() => write(ref, value, true)),
          set: (ref, value, { merge = false } = {}) => pending.push(() => write(ref, value, merge)),
        });
        for (const commit of pending) commit();
        return result;
      });
      transactions = current.catch(() => {});
      return current;
    },
  };
  return {
    db,
    docs,
    listeners,
    async emit() {
      for (const listener of listeners) listener.next(await listener.ref.get());
      await new Promise(setImmediate);
    },
  };
}

function fixture(initialDocs = {}) {
  const actions = [];
  const firestore = fakeFirestore(actions, initialDocs);
  const monthId = new Date().toISOString().slice(0, 7);
  const poll = {
    id: POLL_ID,
    async react(emoji) { actions.push(`react:${emoji}`); },
  };
  const guild = {
    id: GUILD_ID,
    channels: { fetch: fetchChannel },
    roles: { cache: [{ name: "🛡️ Gardien" }] },
    members: {
      async fetch(id) {
        return {
          user: { username: id },
          roles: { async add() { actions.push(`role:${id}`); } },
        };
      },
    },
  };
  const channel = {
    id: CHANNEL_ID,
    guildId: GUILD_ID,
    guild,
    isTextBased: () => true,
    isSendable: () => true,
    async send(content) {
      actions.push(typeof content === "string" ? content : "publish");
      return poll;
    },
  };
  const fetchedChannels = [];
  async function fetchChannel(id) {
    fetchedChannels.push(id);
    return { ...channel, id };
  }
  const message = {
    content: "!election start",
    channelId: "923456789012345678",
    member: { permissions: { has: () => true } },
    guild,
    async reply(content) { actions.push(content); },
  };
  const client = { isReady: () => true, channels: { fetch: fetchChannel } };
  const cardNotifications = {
    async enqueueFollowerDoc(ref) { actions.push(`notify:${ref.id}`); },
  };
  return {
    ...firestore,
    actions, message, channel, poll, client, fetchedChannels, cardNotifications,
    data: (id = monthId) => firestore.docs.get(`elections/${id}`),
    election(id = TEST_ELECTION_ID) {
      return { docId: id, docRef: firestore.db.collection("elections").doc(id), data: this.data(id) };
    },
  };
}

function pollData(startedAt, voters = [], extra = {}) {
  return {
    startedAt: new Date(startedAt),
    endedAt: null, winnerId: null,
    guildId: GUILD_ID, channelId: CHANNEL_ID, pollMessageId: POLL_ID, voters,
    ...extra,
  };
}

function startScheduler(t, ctx, options = {}) {
  let now = NOW;
  const timers = new Map();
  const errors = [];
  let nextId = 0;
  const stop = startElectionAutoClose({
    db: ctx.db,
    client: ctx.client,
    fallbackChannelId: CHANNEL_ID,
    cardNotifications: ctx.cardNotifications,
    now: () => now,
    setTimer(callback, delay) {
      nextId += 1;
      timers.set(nextId, { at: now + delay, callback });
      return nextId;
    },
    clearTimer(id) { timers.delete(id); },
    onError: (...args) => errors.push(args),
    ...options,
  });
  t.after(stop);
  return {
    errors, stop, timers,
    async advance(ms) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        await timer.callback();
      }
      await new Promise(setImmediate);
    },
  };
}

function settle(ctx, options = {}) {
  return finishElection({
    db: ctx.db,
    election: ctx.election(),
    channel: ctx.channel,
    cardNotifications: ctx.cardNotifications,
    now: () => NOW,
    ...options,
  });
}

test("start records publication coordinates and saves the message after adding thumbs-up", async () => {
  const ctx = fixture();
  await electionHandler(ctx.message, ctx.db, ctx.channel.id);
  const data = ctx.data();
  assert.equal(data.guildId, ctx.message.guild.id);
  assert.equal(data.channelId, ctx.channel.id);
  assert.notEqual(data.channelId, ctx.message.channelId);
  assert.equal(data.pollMessageId, ctx.poll.id);
  assert.ok(data.startedAt instanceof Date);
  assert.equal(data.endedAt, null);
  assert.equal(data.winnerId, null);
  assert.deepEqual(data.voters, []);
  assert.deepEqual(ctx.actions.slice(0, 4), ["create", "publish", "react:👍", "update"]);

  await electionHandler(ctx.message, ctx.db, ctx.channel.id);
  assert.equal(ctx.actions.filter((action) => action === "create").length, 1);
  assert.match(ctx.actions.at(-1), /en cours/);
});

test("closing an empty election preserves its Discord coordinates", async () => {
  const ctx = fixture();
  await electionHandler(ctx.message, ctx.db, ctx.channel.id);
  ctx.message.content = "!election end";
  await electionHandler(ctx.message, ctx.db, ctx.channel.id);
  assert.ok(ctx.data().endedAt instanceof Date);
  assert.ok(ctx.actions.includes("signal"));
  assert.equal(ctx.data().guildId, ctx.message.guild.id);
  assert.equal(ctx.data().channelId, ctx.channel.id);
  assert.equal(ctx.data().pollMessageId, ctx.poll.id);
  assert.match(ctx.actions.at(-1), /Aucun participant/);
});

test("startup recovery closes the overdue election in its publication channel", async (t) => {
  const publicationChannel = "876543210987654321";
  const ctx = fixture({
    [`elections/${TEST_ELECTION_ID}`]: pollData(NOW - AUTO_CLOSE_DELAY - 60_000, [RETURNING], { channelId: publicationChannel }),
    [FOLLOWER_PATH]: { discord_id: RETURNING, pseudo: "Returning" },
    [CARD_PATH]: { title: "Gardien", section: "Discord" },
  });
  const scheduler = startScheduler(t, ctx);
  await ctx.emit();
  await scheduler.advance(0);

  assert.equal(ctx.data(TEST_ELECTION_ID).winnerId, RETURNING);
  assert.deepEqual(ctx.fetchedChannels, [publicationChannel]);
  assert.equal(ctx.docs.get(FOLLOWER_PATH).guardianWins, 1);
  assert.ok(ctx.actions.some((action) => /clôture automatique/.test(action)));
});

test("startup recovers legacy publication and silently cancels an unpublished draft", async (t) => {
  const ctx = fixture({
    [`elections/${TEST_ELECTION_ID}`]: pollData(NOW - AUTO_CLOSE_DELAY, [], { channelId: null, guildId: null }),
    "elections/2026-10": pollData(NOW - AUTO_CLOSE_DELAY - 1_000, [RETURNING], { pollMessageId: null }),
    [FOLLOWER_PATH]: { discord_id: RETURNING, pseudo: "Returning" },
  });
  const scheduler = startScheduler(t, ctx);
  await ctx.emit();
  await scheduler.advance(0);

  assert.ok(ctx.data(TEST_ELECTION_ID).endedAt instanceof Date);
  assert.ok(ctx.data("2026-10").endedAt instanceof Date);
  assert.deepEqual(ctx.fetchedChannels, [CHANNEL_ID]);
  assert.equal(ctx.docs.get(FOLLOWER_PATH).guardianWins, undefined);
  assert.equal(ctx.actions.filter((action) => /annul/i.test(action)).length, 1);
});

test("startup schedules the remaining time and ignores the replaced poll's old deadline", async (t) => {
  const original = pollData(NOW - AUTO_CLOSE_DELAY + 100);
  const ctx = fixture({ [`elections/${TEST_ELECTION_ID}`]: original });
  const scheduler = startScheduler(t, ctx);
  await ctx.emit();
  await scheduler.advance(99);
  assert.equal(ctx.data(TEST_ELECTION_ID).endedAt, null);
  ctx.docs.set(`elections/${TEST_ELECTION_ID}`, pollData(NOW, [], { pollMessageId: "623456789012345678" }));

  // The replacement can reach Firestore before its listener update reaches the bot.
  await scheduler.advance(1);
  assert.equal(ctx.data(TEST_ELECTION_ID).endedAt, null);
  await ctx.emit();
  await scheduler.advance(AUTO_CLOSE_DELAY - 101);
  assert.equal(ctx.data(TEST_ELECTION_ID).endedAt, null);
  await scheduler.advance(1);
  assert.ok(ctx.data(TEST_ELECTION_ID).endedAt instanceof Date);
});

test("failed settlement publishes nothing and is retried after one minute", async (t) => {
  const ctx = fixture({
    [`elections/${TEST_ELECTION_ID}`]: pollData(NOW - AUTO_CLOSE_DELAY, [RETURNING]),
    [FOLLOWER_PATH]: { discord_id: RETURNING, pseudo: "Returning" },
  });
  const scheduler = startScheduler(t, ctx);
  await ctx.emit();
  await scheduler.advance(0);
  assert.equal(scheduler.errors.length, 1);
  assert.equal(ctx.data(TEST_ELECTION_ID).endedAt, null);
  assert.equal(ctx.docs.get(FOLLOWER_PATH).guardianWins, undefined);
  assert.deepEqual(ctx.actions, []);

  ctx.docs.set(CARD_PATH, { title: "Gardien", section: "Discord" });
  await scheduler.advance(59_999);
  assert.equal(ctx.data(TEST_ELECTION_ID).endedAt, null);
  await scheduler.advance(1);
  assert.equal(ctx.data(TEST_ELECTION_ID).winnerId, RETURNING);
});

test("terminal listener failure reconnects without leaving a timer after shutdown", async (t) => {
  const ctx = fixture();
  const scheduler = startScheduler(t, ctx);
  assert.equal(ctx.listeners.size, 1);
  [...ctx.listeners][0].error(new Error("listener disconnected"));
  assert.equal(scheduler.errors.length, 1);
  await scheduler.advance(60_000);
  assert.equal(ctx.listeners.size, 1);
  scheduler.stop();
  assert.equal(ctx.listeners.size, 0);
  assert.equal(scheduler.timers.size, 0);
});

test("a stalled watch recovers through the primary client and stops polling after connection", async (t) => {
  const futureId = "2026-12";
  const upcoming = pollData(NOW - AUTO_CLOSE_DELAY + 70_000, [], { pollMessageId: "623456789012345678" });
  const ctx = fixture({
    [`elections/${TEST_ELECTION_ID}`]: pollData(NOW - AUTO_CLOSE_DELAY),
    [`elections/${futureId}`]: upcoming,
  });
  const watch = fakeFirestore([], { [`elections/${futureId}`]: upcoming });
  const scheduler = startScheduler(t, ctx, { watchDb: watch.db });
  assert.equal(watch.listeners.size, 1);
  assert.equal(ctx.listeners.size, 0);

  await scheduler.advance(59_999);
  assert.equal(ctx.data(TEST_ELECTION_ID).endedAt, null);
  await scheduler.advance(1);
  await scheduler.advance(0);
  assert.ok(ctx.data(TEST_ELECTION_ID).endedAt instanceof Date);
  assert.equal(ctx.data(futureId).endedAt, null);

  await watch.emit();
  await scheduler.advance(10_000);
  assert.ok(ctx.data(futureId).endedAt instanceof Date);
  assert.equal(watch.docs.get(`elections/${futureId}`).endedAt, null);
  watch.docs.delete(`elections/${futureId}`);
  await watch.emit();
  assert.equal(scheduler.timers.size, 0);
  assert.deepEqual(scheduler.errors, []);
});

test("manual and automatic closure award once and keep the last winner out of the draw", async (t) => {
  t.mock.method(Math, "random", () => 0.99);
  const ctx = fixture({
    [`elections/${TEST_ELECTION_ID}`]: pollData(NOW - AUTO_CLOSE_DELAY, [PREVIOUS, RETURNING]),
    "elections/2026-10": {
      endedAt: new Date("2026-10-11"), winnerId: null,
      winnerInfo: { discord_id: RETURNING },
    },
    "elections/2026-09": { endedAt: new Date("2026-09-11"), winnerId: PREVIOUS },
    "elections/2026-08": { endedAt: new Date("2026-08-11"), winnerId: RETURNING },
    "followers_all_time/previous": { discord_id: PREVIOUS, pseudo: "Previous" },
    [FOLLOWER_PATH]: { discord_id: RETURNING, pseudo: "Returning", guardianWins: 1 },
    [CARD_PATH]: { title: "Gardien", section: "Discord" },
  });
  await Promise.all([settle(ctx, { isAuto: true }), settle(ctx)]);
  assert.equal(ctx.data(TEST_ELECTION_ID).winnerId, RETURNING);
  assert.deepEqual(ctx.data(TEST_ELECTION_ID).voters, [PREVIOUS, RETURNING]);
  assert.equal(ctx.docs.get("followers_all_time/previous").guardianWins, undefined);
  assert.equal(ctx.docs.get(FOLLOWER_PATH).guardianWins, 2);
  assert.deepEqual(ctx.docs.get(FOLLOWER_PATH).guardianWonMonths, [TEST_ELECTION_ID]);
  assert.equal(ctx.docs.get(FOLLOWER_PATH).cards_generated.length, 1);
  assert.equal(ctx.docs.get(FOLLOWER_PATH).cards_generated[0].id, "guardian");
  assert.equal(ctx.actions.filter((action) => action === "signal").length, 1);
  assert.equal(ctx.actions.filter((action) => /nouveau Gardien/.test(action)).length, 1);
  assert.equal(ctx.actions.filter((action) => action === `role:${RETURNING}`).length, 1);
  assert.equal(ctx.actions.filter((action) => action === "notify:returning").length, 1);
});

test("a new win preserves the existing Guardian card and only announces the election", async (t) => {
  const original = {
    month: "2026-09",
    sentAt: "2026-10-01T10:00:00.000Z",
    notifiedAt: "2026-10-01T10:00:01.000Z",
    isAlreadyView: true,
  };
  const fixtures = [
    ["legacy title and section", [{ ...original, title: "Gardien", section: "Discord" }]],
    ["legacy flag", [{ ...original, title: "Gardien du Stream", isAlreadyWinGuardian: true }]],
    ["canonical ID", [{ ...original, id: "guardian", title: "Ancien titre" }]],
    ["legacy map", { guardian: { ...original, title: "Ancien titre" }, other: { title: "Autre carte" } }],
  ];
  for (const [name, cards] of fixtures) {
    await t.test(name, async () => {
      const ctx = fixture({
        [`elections/${TEST_ELECTION_ID}`]: pollData(NOW - AUTO_CLOSE_DELAY, [RETURNING]),
        [FOLLOWER_PATH]: { discord_id: RETURNING, guardianWins: 1, cards_generated: structuredClone(cards) },
        [CARD_PATH]: { title: "Gardien", section: "Discord", isAlreadyView: false },
      });

      await settle(ctx);

      const follower = ctx.docs.get(FOLLOWER_PATH);
      assert.deepEqual(follower.cards_generated, cards);
      assert.equal(follower.guardianWins, 2);
      assert.deepEqual(follower.guardianWonMonths, [TEST_ELECTION_ID]);
      assert.equal(follower.guardianLastWonAt.getTime(), NOW);
      assert.equal(ctx.actions.filter((action) => /nouveau Gardien/.test(action)).length, 1);
      assert.equal(ctx.actions.includes(`role:${RETURNING}`), true);
      assert.equal(ctx.actions.includes("notify:returning"), false);
    });
  }
});

test("a first Guardian card preserves other cards stored in a legacy map", async () => {
  const otherCard = { title: "Gardien Nv1", isAlreadyView: true };
  const ctx = fixture({
    [`elections/${TEST_ELECTION_ID}`]: pollData(NOW - AUTO_CLOSE_DELAY, [RETURNING]),
    [FOLLOWER_PATH]: { discord_id: RETURNING, cards_generated: { badge_guardian_1: otherCard } },
    [CARD_PATH]: { title: "Gardien", section: "Discord" },
  });

  await settle(ctx);

  const { cards_generated: cards, guardianWins } = ctx.docs.get(FOLLOWER_PATH);
  assert.equal(guardianWins, 1);
  assert.equal(cards.length, 2);
  assert.deepEqual(cards[0], { ...otherCard, id: "badge_guardian_1" });
  assert.equal(cards[1].title, "Gardien");
  assert.equal(cards[1].month, TEST_ELECTION_ID);
  assert.equal(ctx.actions.filter((action) => action === "notify:returning").length, 1);
});

test("same-month replacement recovers the last win from the follower profile", async () => {
  const ctx = fixture({
    [`elections/${TEST_ELECTION_ID}`]: pollData(NOW - AUTO_CLOSE_DELAY, [PREVIOUS]),
    "elections/2026-10": { endedAt: new Date("2026-10-11"), winnerId: RETURNING },
    "followers_all_time/previous": {
      discord_id: PREVIOUS, pseudo: "Previous",
      guardianLastWonAt: new Date("2026-11-25"), guardianWins: 1,
    },
    [CARD_PATH]: { title: "Gardien", section: "Discord" },
  });
  await settle(ctx);
  assert.ok(ctx.data(TEST_ELECTION_ID).endedAt instanceof Date);
  assert.equal(ctx.data(TEST_ELECTION_ID).winnerId, null);
  assert.equal(ctx.docs.get("followers_all_time/previous").guardianWins, 1);
  const messages = ctx.actions.filter((action) => action !== "signal");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /annul/i);
  assert.doesNotMatch(messages[0], /Previous|dernier|profil follower/i);
});
