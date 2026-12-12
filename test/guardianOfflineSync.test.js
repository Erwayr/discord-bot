"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createGuardianLive } = require("../script/guardianLive");
const { createMemoryFirestore } = require("./helpers/live-chest-firestore.cjs");

const channel = "guardian_live_channels/123";
const viewer = { message: "!perso", login: "viewer", tags: { "user-id": "42" } };

function monitor() {
  const db = createMemoryFirestore();
  const state = { time: 1_000_000, streamId: "", calls: 0, warnings: [] };
  const app = createGuardianLive({
    db, channelId: "123", now: () => state.time,
    getLiveState: async () => {
      state.calls++;
      if (state.read) return state.read();
      return { streamId: state.streamId };
    },
    sendMessage: async () => {},
    logger: { warn: (...args) => state.warnings.push(args) },
  });
  return { app, db, state, current: () => db.documents.get(channel) };
}

test("one offline day still checks Twitch 2880 times but syncs the Guardian 288 times", async () => {
  const { app, db, state, current } = monitor();
  const start = state.time;
  for (let i = 0; i < 2880; i++) {
    state.time = start + i * 30_000;
    await app.tick();
    assert.equal(current().liveCheckedAtMs, start + Math.floor(i / 10) * 300_000);
  }
  assert.equal(state.calls, 2880);
  assert.equal(db.reads.length, 288);
  assert.equal(db.writes.filter(path => path === channel).length, 288);
  assert.deepEqual(state.warnings, []);
});

test("stream starts, renewals, replacements and ends are immediate, even inside five minutes", async () => {
  const { app, state, current } = monitor();
  for (const streamId of ["", "first", "first", "second", "", "third", ""]) {
    state.streamId = streamId;
    await app.tick();
    assert.equal(current().streamId, streamId);
    assert.equal(current().liveCheckedAtMs, state.time);
    assert.equal(current().liveUntilMs, streamId ? state.time + 90_000 : 0);
    state.time += 30_000;
  }
});

test("Twitch or Firestore failure forces reconciliation at the next tick", async () => {
  const { app, db, state, current } = monitor();
  await app.tick();
  state.time += 30_000;
  state.read = () => { throw new Error("Twitch unavailable"); };
  await app.tick();
  state.read = null;
  state.time += 30_000;
  await app.tick();
  assert.equal(current().liveCheckedAtMs, state.time);
  state.time += 300_000;
  const run = db.runTransaction;
  db.runTransaction = async () => { throw new Error("Firestore unavailable"); };
  await app.tick();
  db.runTransaction = run;
  state.time += 30_000;
  await app.tick();
  assert.equal(current().liveCheckedAtMs, state.time);
  assert.equal(state.warnings.length, 2);
});

test("stopping invalidates offline sync and prevents a pending check from reopening a live", async () => {
  const { app, state, current } = monitor();
  await app.tick();
  let release;
  state.read = () => new Promise(resolve => { release = resolve; });
  state.time += 30_000;
  const pending = app.tick();
  await app.tick();
  assert.equal(state.calls, 2);
  app.stop();
  state.read = null;
  state.time += 1000;
  await app.tick();
  release({ streamId: "old" });
  await pending;
  assert.equal(current().liveCheckedAtMs, state.time);
  assert.equal(current().streamId, "");
});

test("a delayed offline acknowledgement cannot hide a concurrent viewer's live", async () => {
  const { app, db, state, current } = monitor();
  const run = db.runTransaction;
  let release;
  const committed = new Promise(ready => {
    db.runTransaction = async callback => {
      db.runTransaction = run;
      await run(callback);
      return new Promise(resolve => { release = resolve; ready(); });
    };
  });
  const pending = app.tick();
  await committed;
  state.time += 1000;
  state.streamId = "new";
  assert.equal((await app.handleMessage(viewer)).accepted, true);
  release();
  await pending;
  assert.equal(current().streamId, "new");
  state.time += 29_000;
  state.streamId = "";
  await app.tick();
  assert.equal(current().streamId, "");
});

const enter = {
  viewer: app => app.handleMessage(viewer),
  subscription: (app, now) => app.handleSubscription({
    event: { user_id: "42", user_login: "viewer" }, messageId: "sub", sentAtMs: now,
  }),
};
for (const [kind, request] of Object.entries(enter)) {
  test(`${kind} opening a live between checks invalidates the offline interval`, async () => {
    const { app, state, current } = monitor();
    await app.tick();
    state.streamId = "short";
    state.time += 1000;
    assert.equal((await request(app, state.time)).accepted, true);
    assert.equal(current().streamId, "short");
    state.streamId = "";
    state.time += 29_000;
    await app.tick();
    assert.equal(current().streamId, "");
    assert.deepEqual(current().queue, []);
  });

  test(`a delayed ${kind} cannot revive a stream after an offline tick that skipped Firestore`, async () => {
    const { app, db, state, current } = monitor();
    await app.tick();
    let release;
    const started = new Promise(ready => {
      state.read = () => new Promise(resolve => { release = resolve; ready(); });
    });
    state.time += 1000;
    const pending = request(app, state.time);
    await started;
    state.read = null;
    state.time += 29_000;
    await app.tick();
    assert.equal(db.reads.length, 1);
    release({ streamId: "old" });
    assert.equal((await pending).reason, "offline");
    assert.equal(current().streamId, "");
    assert.equal(db.documents.has(channel + "/viewers/42"), false);
  });
}
