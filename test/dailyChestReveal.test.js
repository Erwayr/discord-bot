"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setImmediate: flush } = require("node:timers/promises");
const { Client, MessagePayload } = require("discord.js");
const {
  handleDailyChestInteraction,
  sendDailyChestTestMessage,
} = require("../script/dailyChest");
const { createMemoryFirestore } = require("./helpers/live-chest-firestore.cjs");

const PROFILE = "followers_all_time/alice";
const CLAIM = PROFILE + "/daily_chest_claims/2026-06-16";
const USER = { id: "111111111111111111", username: "Alice" };
const CONFIG = { timezone: "UTC", discord: { dailyChestChannelId: "chest" } };
const OPENING_GIF = "quest-chest-opening.gif";
const CLICK_MS = 1500;
const REVEAL_MS = 2500;

// Advance both network latency and the reveal on the same virtual clock.
function fixture({ validationMs = 0, clickMs = 0, rejectCall, missing, claimed } = {}) {
  let time = 0;
  const timers = new Set();
  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = {
        at: time + ms,
        finish() {
          timers.delete(timer);
          resolve();
        },
      };
      timers.add(timer);
      signal?.addEventListener("abort", timer.finish, { once: true });
    });
  }
  async function advanceTo(ms) {
    time = ms;
    for (const timer of timers) if (timer.at <= time) timer.finish();
    await flush();
  }

  const docs = {};
  if (!missing) docs[PROFILE] = { pseudo: "Alice", discord_id: USER.id };
  if (claimed) docs[CLAIM] = { reward: { type: "pops", amount: 225, tier: "small" } };
  const db = createMemoryFirestore(docs);
  const transactions = [];
  const runTransaction = db.runTransaction;
  db.runTransaction = async (callback) => {
    transactions.push(time);
    if (validationMs) await sleep(validationMs);
    return runTransaction(callback);
  };
  const calls = [];
  async function record(method, payload) {
    calls.push({ method, payload, time, reads: db.reads.length });
    if (calls.length === rejectCall) throw new Error("Discord request rejected");
    if (clickMs && calls.length === 2) await sleep(clickMs);
  }
  const interaction = {
    user: USER,
    channelId: CONFIG.discord.dailyChestChannelId,
    async reply(payload) {
      await record("reply", payload);
      this.replied = true;
    },
    editReply: (payload) => record("editReply", payload),
  };
  function open(options = {}) {
    return handleDailyChestInteraction(interaction, db, CONFIG, {
      now: new Date("2026-06-16T10:00:00Z"),
      rng: () => 0.5, // 225 POPS
      clock: () => time,
      sleep,
      ...options,
    });
  }
  return { db, calls, transactions, open, advanceTo };
}

for (const validationMs of [1900, 2900]) {
  test(`daily chest overlaps suspense with ${validationMs} ms of validation`, async () => {
    const { calls, transactions, open, advanceTo } = fixture({ validationMs });
    const result = open();
    await flush();
    assert.deepEqual(transactions, [0]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "reply");
    assert.equal(calls[0].reads, 0);
    const opening = calls[0].payload;
    assert.equal(opening.files.length, 1);
    assert.equal(opening.files[0].name, OPENING_GIF);
    assert.equal(opening.embeds.length, 1);
    const banner = opening.embeds[0].toJSON();
    assert.equal(banner.image.url, `attachment://${OPENING_GIF}`);
    assert.equal(banner.thumbnail, undefined);
    assert.match(opening.content, /rouleaux/i);
    assert.doesNotMatch(opening.content, /aperçu/i);

    await advanceTo(CLICK_MS - 1);
    assert.equal(calls.length, 1);
    await advanceTo(CLICK_MS);
    assert.equal(calls.length, 2);
    const click = calls[1].payload;
    assert.equal(click.files, undefined);
    assert.equal(click.attachments, undefined);
    assert.equal(click.embeds, undefined);
    assert.match(click.content, /Déclic !/);
    const revealAt = Math.max(validationMs, REVEAL_MS);
    await advanceTo(Math.min(validationMs, REVEAL_MS));
    await advanceTo(revealAt - 1);
    assert.equal(calls.length, 2);
    await advanceTo(revealAt);
    assert.deepEqual(calls.map(({ method, time }) => [method, time]), [
      ["reply", 0], ["editReply", CLICK_MS], ["editReply", revealAt],
    ]);
    const final = calls[2].payload;
    assert.deepEqual(final.attachments, []);
    assert.equal(final.files.length, 1);
    assert.match(final.files[0].name, /runic-v2-open\.webp$/);
    assert.equal(final.embeds[0].toJSON().image, undefined);
    assert.match(JSON.stringify(final.embeds), /225 POPS/);
    assert.equal((await result).status, "opened");
  });
}

test("the first two messages conceal even an already confirmed legendary reward", async () => {
  const ordinary = fixture();
  const legendary = fixture();
  const smallResult = ordinary.open();
  const legendaryResult = legendary.open({ rng: () => 0.999 });
  await flush();
  assert.equal(ordinary.db.documents.get(CLAIM).reward.tier, "small");
  assert.equal(legendary.db.documents.get(CLAIM).reward.tier, "legendary");
  for (const run of [ordinary, legendary]) {
    await run.advanceTo(CLICK_MS);
    assert.equal(run.calls.length, 2);
  }
  for (const index of [0, 1]) {
    const first = ordinary.calls[index].payload;
    const second = legendary.calls[index].payload;
    assert.equal(first.content, second.content);
    assert.deepEqual(first.embeds, second.embeds);
    assert.deepEqual(first.files, second.files);
  }
  for (const run of [ordinary, legendary]) await run.advanceTo(REVEAL_MS);
  assert.equal((await smallResult).status, "opened");
  assert.equal((await legendaryResult).status, "opened");
  assert.match(legendary.calls[2].payload.embeds[0].toJSON().title, /légendaire/i);
});

test("the result waits for an in-flight click edit and adds no further delay", async () => {
  const { calls, open, advanceTo } = fixture({ clickMs: 1200 });
  const result = open();
  await flush();
  await advanceTo(CLICK_MS);
  await advanceTo(REVEAL_MS);
  assert.equal(calls.length, 2);
  await advanceTo(2700);
  assert.deepEqual(calls.map((call) => call.time), [0, CLICK_MS, 2700]);
  assert.equal((await result).status, "opened");
});

for (const status of ["profile_missing", "already_opened"]) {
  test(`daily chest skips suspense on immediate ${status}`, async () => {
    const { db, calls, open, advanceTo } = fixture({
      missing: status === "profile_missing",
      claimed: status === "already_opened",
    });
    const result = open();
    await flush();
    assert.deepEqual(calls.map((call) => call.time), [0, 0]);
    assert.equal((await result).status, status);
    assert.deepEqual(calls[1].payload.attachments, []);
    await advanceTo(REVEAL_MS);
    assert.equal(calls.length, 2);
    assert.deepEqual(db.writes, []);
  });
}

test("daily chest acknowledges in text before reading if the first upload fails", async () => {
  const { calls, transactions, open } = fixture({ rejectCall: 1 });
  const result = await open({ animationDelayMs: 0 });
  assert.equal(result.status, "opened");
  assert.deepEqual(calls.map((call) => call.method), ["reply", "reply", "editReply"]);
  const fallback = calls[1];
  assert.equal(fallback.reads, 0);
  assert.match(fallback.payload.content, /rouleaux/i);
  assert.ok(!fallback.payload.files?.length);
  assert.deepEqual(transactions, [0]);
});

test("a failed profile lookup cancels the click and clears the opening GIF", async () => {
  const { db, calls, open, advanceTo } = fixture();
  db.collection = () => { throw new Error("profile lookup failed"); };
  const result = await open();
  await advanceTo(REVEAL_MS);
  assert.equal(result.status, "error");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].payload.attachments, []);
  assert.deepEqual(calls[1].payload.embeds, []);
  assert.match(calls[1].payload.content, /erreur/i);
  assert.deepEqual(db.writes, []);
});

for (const [day, start, reset] of [
  ["2026-03-29", "2026-03-28T23:00:00Z", "2026-03-29T22:00:00Z"],
  ["2026-10-25", "2026-10-24T22:00:00Z", "2026-10-25T23:00:00Z"],
]) {
  test(`the countdown targets Warsaw midnight on ${day} despite the clock change`, async () => {
    const db = createMemoryFirestore({
      [PROFILE]: { discord_id: USER.id },
      [PROFILE + "/daily_chest_claims/" + day]: {
        reward: { type: "exp", amount: 10, tier: "small" },
      },
    });
    const edits = [];
    const result = await handleDailyChestInteraction(
      {
        channelId: "chest",
        user: USER,
        async reply() {},
        async editReply(payload) { edits.push(payload); },
      },
      db,
      { ...CONFIG, timezone: "Europe/Warsaw" },
      { now: new Date(start), rng: () => 0.5 },
    );
    assert.equal(result.status, "already_opened");
    assert.equal(edits.length, 1);
    assert.ok(edits[0].content.includes(`<t:${Date.parse(reset) / 1000}:R>`));
    assert.deepEqual(db.writes, []);
  });
}

test("a rejected click edit does not prevent the final reveal", async () => {
  const { calls, open, advanceTo } = fixture({ rejectCall: 2 });
  const result = open();
  await flush();
  await advanceTo(CLICK_MS);
  await advanceTo(REVEAL_MS);
  assert.deepEqual(calls.map((call) => call.time), [0, CLICK_MS, REVEAL_MS]);
  assert.match(JSON.stringify(calls[2].payload.embeds), /225 POPS/);
  assert.equal((await result).status, "opened");
});

test("a rejected result upload falls back to text without reopening or double credit", async () => {
  const { db, calls, transactions, open } = fixture({ rejectCall: 2 });
  const result = await open({ animationDelayMs: 0 });
  assert.equal(result.status, "opened");
  assert.deepEqual(transactions, [0]);
  assert.equal(db.documents.get(PROFILE).pops.balance, 225);
  assert.equal(db.writes.filter((path) => path === CLAIM).length, 1);
  assert.deepEqual(calls.map((call) => call.method), ["reply", "editReply", "editReply"]);
  assert.equal(calls[1].payload.files.length, 1);
  const fallback = calls[2].payload;
  assert.match(fallback.content, /\+225 POPS.*Bilan des coffres.*225 POPS.*0 EXP.*1 ouverture/s);
  assert.deepEqual(fallback.attachments, []);
  assert.deepEqual(fallback.embeds, []);
  assert.ok(!fallback.files?.length);
});

test("a text-only preview retains the test notice and all gains when both uploads fail", async () => {
  const uploads = [];
  const captions = [];
  let time = 0;
  async function send(payload) {
    if (payload.files?.length) {
      uploads.push(payload.files[0].name);
      throw new Error("Missing attachment permission");
    }
    captions.push({ time, text: payload.content });
    return { edit: send };
  }
  const result = await sendDailyChestTestMessage({ channel: { send } }, {
    forceReward: "legendaire",
    rng: () => 0.1,
    clock: () => time,
    sleep: async (ms) => { time += ms; },
  });
  assert.equal(result.testMode, true);
  assert.deepEqual(uploads, [OPENING_GIF, "quest-chest-legendary-v2-open.webp"]);
  assert.deepEqual(captions.map(({ time }) => time), [0, CLICK_MS, REVEAL_MS]);
  for (const { text } of captions) assert.match(text, /Aucun gain appliqué/);
  assert.match(captions[0].text, /rouleaux/i);
  assert.match(captions[1].text, /Déclic !/);
  assert.match(captions[2].text, /640 POPS/);
  assert.match(captions[2].text, /200 EXP/);
  assert.match(captions[2].text, /10 %/);
});

test("Discord sends one opening GIF, a caption-only click and one result WebP for all previews", async (t) => {
  const client = new Client({ intents: [] });
  t.after(() => client.destroy());
  for (const [forceReward, artwork] of [
    ["rien", "empty-guardian"],
    ["pops", "runic-v2-open"],
    ["rare", "epic-v2-open"],
    ["legendaire", "legendary-v2-open"],
  ]) {
    const messages = [];
    let time = 0;
    async function send(payload) {
      // Use the installed discord.js serializer without logging in or sending a request.
      const { body, files } = await MessagePayload.create({ client }, payload)
        .resolveBody().resolveFiles();
      messages.push({ body, files, time });
      return { edit: send };
    }

    await sendDailyChestTestMessage({ channel: { send } }, {
      forceReward,
      rng: () => 0.5,
      clock: () => time,
      sleep: async (ms) => { time += ms; },
    });
    assert.deepEqual(messages.map((item) => item.time), [0, CLICK_MS, REVEAL_MS]);
    const [opening, click, revealed] = messages;
    assert.match(opening.body.content, /Aucun gain appliqué/);
    assert.match(opening.body.content, /rouleaux/i);
    assert.equal(opening.files.length, 1);
    assert.equal(opening.body.attachments.length, 1);
    assert.equal(opening.files[0].name, OPENING_GIF);
    assert.equal(opening.body.embeds[0].image.url, `attachment://${OPENING_GIF}`);
    assert.equal(opening.body.embeds[0].thumbnail, undefined);
    const gif = opening.files[0].data;
    assert.equal(gif.toString("ascii", 0, 6), "GIF89a");
    assert.equal(gif.readUInt16LE(6), 384);
    assert.equal(gif.readUInt16LE(8), 192);
    assert.ok(gif.length < 800000);
    assert.ok(!gif.includes("NETSCAPE2.0") && !gif.includes("ANIMEXTS1.0"));

    assert.match(click.body.content, /Aucun gain appliqué/);
    assert.match(click.body.content, /Déclic !/);
    assert.equal(click.body.attachments, undefined);
    assert.equal(click.body.embeds, undefined);
    assert.deepEqual(click.files, []);
    const { body, files } = revealed;
    assert.match(body.embeds[0].footer.text, /Aucun gain appliqué/);
    assert.equal(files.length, 1);
    assert.equal(body.attachments.length, 1);
    assert.equal(files[0].name, `quest-chest-${artwork}.webp`);
    assert.equal(body.embeds[0].image, undefined);
    assert.equal(body.embeds[0].thumbnail.url, `attachment://${files[0].name}`);
    assert.equal(files[0].data.toString("ascii", 8, 12), "WEBP");
    assert.ok(files[0].data.length < 64 * 1024);
  }
});
