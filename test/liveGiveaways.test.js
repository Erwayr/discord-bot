"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createLiveGiveawayChat, createLiveGiveawayFollowerCheck, parseHelixStream } = require("../script/liveGiveaways");

const NOW = Date.UTC(2026, 11, 6, 18);
const FOLLOWED_AT = NOW - 24 * 60 * 60 * 1000;

test("recognizes offline only from a valid empty Helix response", () => {
  const stream = { id: "10", user_id: "123", started_at: new Date(NOW).toISOString() };
  assert.equal(parseHelixStream({ data: [] }, "123"), null);
  assert.deepEqual(parseHelixStream({ data: [stream] }, "123"), { streamId: "10", startedAtMs: NOW });
  for (const payload of [
    null, {}, { data: {} }, { data: [null] }, { data: [stream, stream] },
    { data: [{ ...stream, user_id: "456" }] },
    { data: [{ ...stream, id: "" }] },
    { data: [{ ...stream, started_at: "invalid" }] },
  ]) assert.throws(() => parseHelixStream(payload, "123"), /invalid_helix_stream/);
});

test("accepts only a matching Twitch follower with a timestamp from a successful filtered Helix lookup", async () => {
  const record = { user_id: "789", followed_at: new Date(FOLLOWED_AT).toISOString() };
  let response = { status: 200, data: { total: 145, data: [record] } };
  const requests = [];
  const lookup = createLiveGiveawayFollowerCheck({
    broadcasterId: "123",
    helix: async request => { requests.push(request); return response; },
  });
  assert.equal(await lookup("789"), FOLLOWED_AT);
  assert.deepEqual(requests[0], {
    url: "https://api.twitch.tv/helix/channels/followers",
    params: { broadcaster_id: "123", user_id: "789" },
  });

  response = { status: 200, data: { total: 145, data: [] } };
  assert.equal(await lookup("789"), null);
  for (const invalid of [
    { status: 401, data: { data: [record] } }, { status: 429, data: { data: [record] } },
    { status: 200, data: { total: 145 } }, { status: 200, data: { data: [record, record] } },
    { status: 200, data: { data: [{ ...record, user_id: "987" }] } },
    { status: 200, data: { data: [{ ...record, followed_at: "invalid" }] } },
  ]) {
    response = invalid;
    await assert.rejects(lookup("789"), /invalid_helix_follower/);
  }
});

function fixture() {
  const first = { id: "first", status: "open", streamId: "10", streamStartedAtMs: NOW - 60_000, openedAtMs: NOW - 1000 };
  const draws = new Map([[first.id, first]]);
  const entries = [];
  const cancellations = [];
  const timers = new Set();
  const warnings = [];
  const followerChecks = [];
  let drawId = first.id;
  let readStream = async () => ({ streamId: "10" });
  let readFollowedAt = async () => FOLLOWED_AT;
  let liveChecks = 0;
  let pointerReads = 0;
  let watches = 0;
  let watcher;
  let onWatchError;

  const snapshot = () => ({ data: () => (drawId ? { drawId } : undefined) });
  const service = createLiveGiveawayChat({
    broadcasterId: "123", broadcasterLogin: "erwayr", senderId: "456", now: () => NOW,
    getLiveState() {
      liveChecks += 1;
      return readStream();
    },
    getFollowedAt(userId) {
      followerChecks.push(userId);
      return readFollowedAt(userId);
    },
    store: {
      currentRef: {
        async get() {
          pointerReads += 1;
          return snapshot();
        },
        onSnapshot(callback, error) {
          watches += 1;
          watcher = callback;
          onWatchError = error;
          watcher(snapshot());
          return () => { watcher = null; };
        },
      },
      async readDraw(id) { return draws.get(id); },
      async enter(entry) { entries.push(entry); },
      async cancel(cancellation) {
        cancellations.push(cancellation);
        draws.get(cancellation.drawId).status = "cancelled";
      },
    },
    logger: { warn(...args) { warnings.push(args); } },
    scheduleTimer(callback, delay) {
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    },
    cancelTimer(timer) { timers.delete(timer); },
  });

  return {
    first, service, entries, cancellations, warnings, followerChecks,
    setDraw(draw) {
      drawId = draw?.id;
      if (drawId) draws.set(drawId, draw);
      watcher?.(snapshot());
    },
    setLive(read) { readStream = read; },
    setFollower(read) { readFollowedAt = read; },
    get checks() { return liveChecks; },
    get reads() { return pointerReads; },
    get watches() { return watches; },
    get delays() { return Array.from(timers, timer => timer.delay); },
    loseWatch() { onWatchError(new Error("unavailable")); },
    async runTimer(delay) {
      const timer = Array.from(timers).find(entry => entry.delay === delay);
      assert.ok(timer, `Expected a timer at ${delay} ms`);
      timers.delete(timer);
      await timer.callback();
    },
    message(overrides = {}) {
      const { tags, ...details } = overrides;
      return service.handleMessage({
        channel: "#erwayr", message: "!cadeau", login: "viewer", displayName: "Viewer",
        tags: { "user-id": "789", "room-id": "123", "tmi-sent-ts": String(NOW), ...tags },
        ...details,
      });
    },
  };
}

test("recognizes the exact command and forwards only a verified channel actor and Twitch timestamp", async () => {
  const f = fixture();
  assert.equal(await f.message({ message: "!cadeau texte" }), false);
  for (const invalid of [
    { channel: "#ailleurs" },
    { tags: { "room-id": "99" } },
    { tags: { "source-room-id": "99" } },
    { tags: { "user-id": "123" } },
    { tags: { "user-id": "456" } },
    { tags: { "user-id": "anonymous" } },
    { login: "wzbot" },
    { tags: { "tmi-sent-ts": undefined } },
    { tags: { "tmi-sent-ts": String(NOW + 5001) } },
  ]) assert.equal(await f.message(invalid), true);
  assert.equal(f.reads, 0);

  await f.message({ tags: { "tmi-sent-ts": String(NOW - 1001) } });
  assert.equal(f.checks, 0);
  assert.equal(await f.message({ message: "  !CaDeAu   ", tags: { "source-room-id": "123" } }), true);
  assert.deepEqual(f.entries, [{
    drawId: "first", streamId: "10", userId: "789", login: "viewer", displayName: "Viewer",
    sentAtMs: NOW, followedAtMs: FOLLOWED_AT,
  }]);
});

test("checks Helix for candidates and refuses offline, replaced, unavailable, or closed draws", async () => {
  const f = fixture();
  await f.message();
  assert.equal(f.entries.length, 1);

  for (const live of [null, { streamId: "20" }]) {
    f.setLive(async () => live);
    await f.message();
  }
  f.setLive(async () => { throw new Error("unavailable"); });
  await f.message();
  assert.equal(f.entries.length, 1);
  assert.equal(f.warnings.length, 1);
  assert.equal(f.checks, 4);
  assert.deepEqual(f.followerChecks, ["789"]);

  f.first.status = "completed";
  await f.message();
  f.setDraw(null);
  await f.message();
  assert.equal(f.checks, 4);
});

test("blocks entries when the viewer has not followed yet or the follower lookup is unavailable", async () => {
  const f = fixture();
  for (const followedAt of [null, NOW + 1000]) {
    f.setFollower(async () => followedAt);
    await f.message();
  }
  f.setFollower(async () => { throw new Error("unavailable"); });
  await f.message();
  assert.equal(f.entries.length, 0);
  assert.equal(f.warnings.length, 1);

  f.setFollower(async () => NOW);
  await f.message();
  assert.equal(f.entries[0].followedAtMs, NOW);
});

test("shares a simultaneous follower lookup for the same viewer without freezing a negative result", async () => {
  const f = fixture();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  f.setFollower(() => pending);
  const first = f.message();
  const second = f.message();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.followerChecks, ["789"]);
  release(null);
  await Promise.all([first, second]);
  assert.equal(f.entries.length, 0);

  f.setFollower(async () => NOW);
  await f.message();
  assert.deepEqual(f.followerChecks, ["789", "789"]);
  assert.equal(f.entries.length, 1);
});

test("shares a simultaneous Helix check without reusing its completed response", async () => {
  const f = fixture();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  f.setLive(() => pending);
  const entries = [f.message(), f.message({ tags: { "user-id": "987" } })];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.checks, 1);
  release({ streamId: "10" });
  await Promise.all(entries);
  assert.equal(f.entries.length, 2);

  await f.message();
  assert.equal(f.checks, 2);
});

test("monitors an open draw, retries failed stream checks and cancels after a confirmed stop", async () => {
  const f = fixture();
  f.setLive(async () => { throw new Error("unavailable"); });
  f.service.start();
  await f.runTimer(0);
  assert.deepEqual(f.cancellations, []);
  assert.deepEqual(f.delays, [15000]);

  f.setLive(async () => ({ streamId: "10" }));
  await f.runTimer(15000);
  assert.deepEqual(f.delays, [15000]);

  f.setLive(async () => null);
  await f.runTimer(15000);
  assert.deepEqual(f.cancellations, [{ drawId: "first", reason: "live_ended", streamId: "10" }]);
  assert.deepEqual(f.delays, []);
  f.service.stop();
});

test("keeps monitoring during follower verification without accepting further entries", async () => {
  const f = fixture();
  f.first.status = "verifying";
  f.service.start();
  await f.runTimer(0);
  assert.deepEqual(f.delays, [15000]);

  await f.message();
  assert.deepEqual(f.entries, []);
  assert.deepEqual(f.followerChecks, []);

  f.setLive(async () => ({ streamId: "20" }));
  await f.runTimer(15000);
  assert.deepEqual(f.cancellations, [{ drawId: "first", reason: "live_ended", streamId: "10" }]);
  assert.deepEqual(f.delays, []);
  f.service.stop();
});

test("rewatches after a terminal Firestore listener error and stops the timer once a draw closes", async () => {
  const f = fixture();
  f.setDraw(null);
  f.service.start();
  assert.deepEqual(f.delays, []);
  f.loseWatch();
  f.setDraw(f.first);
  await f.runTimer(15000);
  assert.equal(f.watches, 2);
  await f.runTimer(0);
  f.first.status = "completed";
  await f.runTimer(15000);
  assert.equal(f.checks, 1);
  assert.deepEqual(f.delays, []);
  f.service.stop();
});
