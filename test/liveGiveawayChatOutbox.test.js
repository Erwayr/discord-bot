"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createMemoryFirestore } = require("./helpers/live-chest-firestore.cjs");
const { createLiveGiveawayChatTransport } = require("../script/liveGiveawayChatTransport");
const { createLiveGiveawayChatOutbox } = require("../script/liveGiveawayChatOutbox");

const NOW = Date.UTC(2026, 11, 6, 18);
const JOB_PATH = "live_giveaway_chat/raffle";
const DRAW_PATH = "live_giveaways/raffle";

function fixture({ override = {}, draw = {}, job = {}, getLiveState = async () => ({ streamId: "123" }) } = {}) {
  let time = NOW;
  const calls = [];
  const timers = new Set();
  const db = createMemoryFirestore({
    [DRAW_PATH]: { id: "raffle", prize: "Boîte", streamId: "123", status: "open", ...draw },
    [JOB_PATH]: { drawId: "raffle", prize: "Boîte", openedAtMs: NOW, cleanupAtMs: NOW + 100_000, nextAtMs: NOW, status: "pending", ...job },
  });
  const worker = createLiveGiveawayChatOutbox({ db, getLiveState, now: () => time,
    logger: { warn() {} },
    scheduleTimer(callback, delay) {
      const timer = { callback, at: time + delay };
      timers.add(timer);
      return timer;
    },
    cancelTimer(timer) { timers.delete(timer); },
    transport: {
    configured: true,
    isOrdinarySender: async () => true,
    sendMessage: async message => { calls.push(["send", message]); return "twitch-gift"; },
    getPinnedMessageId: async () => { calls.push(["get-pin"]); return null; },
    pin: async id => { calls.push(["pin", id]); },
    unpin: async id => { calls.push(["unpin", id]); },
    remove: async id => { calls.push(["delete", id]); },
    ...override,
  } });
  return {
    db, calls, worker,
    get job() { return db.documents.get(JOB_PATH); },
    get scheduled() { return [...timers].map(timer => timer.at).sort(); },
    async runTimer() {
      const timer = [...timers].sort((a, b) => a.at - b.at)[0];
      assert.ok(timer && timer.at <= time);
      timers.delete(timer);
      await timer.callback();
    },
    advance(ms) { time += ms; },
    close(status, cleanupAt = time) {
      db.documents.set(DRAW_PATH, { ...db.documents.get(DRAW_PATH), status });
      db.documents.set(JOB_PATH, { ...db.documents.get(JOB_PATH), cleanupAtMs: cleanupAt, nextAtMs: cleanupAt });
    },
  };
}

test("posts once for an open confirmed live, records its ID, pins and removes that exact message", async () => {
  const f = fixture();
  await Promise.all([f.worker.drain(), f.worker.drain()]);
  assert.equal(f.job.messageId, "twitch-gift");
  assert.equal(f.calls.filter(([action]) => action === "send").length, 1);
  assert.match(f.calls[0][1], /Boîte.*Suis la chaîne, puis tape !cadeau.*avant la fermeture/);
  await f.worker.drain();
  assert.equal(f.job.status, "pinned");
  assert.equal(f.job.nextAtMs, NOW + 100_000);

  f.close("completed", NOW + 500);
  await f.worker.drain();
  assert.equal(f.job.status, "pinned");
  f.advance(500);
  await f.worker.drain();
  assert.deepEqual(f.calls.slice(1), [["get-pin"], ["pin", "twitch-gift"], ["unpin", "twitch-gift"], ["delete", "twitch-gift"]]);
  assert.equal(f.job.status, "removed");
  assert.equal(f.job.nextAtMs, null);
});

test("announces the raffle without adding a phrase for a missing prize", async () => {
  for (const prize of ["", "   ", undefined, null]) {
    const f = fixture({ draw: { prize } });
    await f.worker.drain();
    assert.equal(f.calls[0][1], "🎁 Tirage !cadeau ouvert. Suis la chaîne, puis tape !cadeau dans le chat avant la fermeture des inscriptions.");
  }
});

test("the due-time listener wakes for future work, drains through a disconnect and watches again", async () => {
  const f = fixture({ job: { nextAtMs: NOW + 2000 } });
  f.worker.start();
  assert.deepEqual(f.scheduled, [NOW + 2000]);
  f.db.failWatches(new Error("unavailable"));
  assert.deepEqual(f.scheduled, [NOW, NOW + 15_000]);
  await f.runTimer();
  assert.deepEqual(f.calls, []);
  f.advance(2000);
  await f.runTimer();
  await f.runTimer();
  assert.equal(f.job.status, "pinned");

  f.advance(13_000);
  await f.runTimer();
  f.close("cancelled");
  f.db.emitWatchUpdates();
  await f.runTimer();
  assert.equal(f.job.status, "removed");
  f.worker.stop();
  assert.deepEqual(f.scheduled, []);
});

test("leaves a foreign pin alone and still closes its own announcement", async () => {
  const f = fixture({ override: { getPinnedMessageId: async () => "unrelated" } });
  await f.worker.drain();
  await f.worker.drain();
  assert.equal(f.job.status, "sent");
  assert.equal(f.job.reason, "pin_conflict");
  f.close("cancelled");
  await f.worker.drain();
  assert.deepEqual(f.calls.slice(1), [["unpin", "twitch-gift"], ["delete", "twitch-gift"]]);
});

test("refuses an unavailable sender, a moderator sender, a closed draw and a different stream", async () => {
  for (const [setup, reason] of [
    [{ override: { configured: false } }, "sender_unconfigured"],
    [{ override: { isOrdinarySender: async () => false } }, "sender_is_moderator"],
    [{ draw: { status: "verifying" } }, "draw_closed"],
    [{ getLiveState: async () => ({ streamId: "456" }) }, "live_ended"],
  ]) {
    const f = fixture(setup);
    await f.worker.drain();
    assert.deepEqual(f.calls, []);
    assert.equal(f.job.status, "skipped");
    assert.equal(f.job.reason, reason);
    assert.equal(f.job.nextAtMs, null);
  }
});

test("cleans a delayed send receipt immediately when the draw closed during the request", async () => {
  let finishSend;
  let beganSend;
  const pending = new Promise(resolve => { finishSend = resolve; });
  const began = new Promise(resolve => { beganSend = resolve; });
  const f = fixture({ override: { sendMessage: async () => { beganSend(); return pending; } } });
  const sending = f.worker.drain();
  await began;
  f.close("completed", NOW + 12_000);
  finishSend("late-message");
  await sending;
  assert.equal(f.job.cleanupAtMs, NOW + 12_000);
  assert.equal(f.job.nextAtMs, NOW);
  await f.worker.drain();
  assert.deepEqual(f.calls, [["unpin", "late-message"], ["delete", "late-message"]]);
  assert.equal(f.job.status, "removed");
});

test("an ambiguous POST or a lost send lease is never blindly retried", async () => {
  let calls = 0;
  const f = fixture({ override: { sendMessage: async () => { calls++; throw new Error("socket timed out"); } } });
  await f.worker.drain();
  await f.worker.drain();
  assert.equal(calls, 1);
  assert.equal(f.job.reason, "send_ambiguous");
  assert.equal(f.job.messageId, undefined);

  const restarted = fixture({ job: { sendAttemptId: "lost-lease", lease: { id: "lost-lease", expiresAtMs: NOW - 1 } } });
  await restarted.worker.drain();
  assert.deepEqual(restarted.calls, []);
  assert.equal(restarted.job.reason, "send_ambiguous");
});

test("cleanup survives missing sender configuration, transient delete and the six-hour limit", async () => {
  let deletions = 0;
  const stored = { status: "pinned", messageId: "previous", sentAtMs: NOW - 1000, cleanupAtMs: NOW };
  const f = fixture({ job: stored, override: { configured: false, remove: async () => {
    if (++deletions === 1) throw { response: { status: 429, headers: { "ratelimit-reset": String((NOW + 15_000) / 1000) } } };
  } } });
  await f.worker.drain();
  assert.equal(f.job.nextAtMs, NOW + 15_000);
  assert.equal(f.job.unpinDone, true);
  f.advance(15_000);
  await f.worker.drain();
  assert.equal(f.job.status, "removed");
  assert.equal(deletions, 2);
  assert.deepEqual(f.calls, [["unpin", "previous"]]);

  const expired = fixture({ job: { ...stored, sentAtMs: NOW - 6 * 60 * 60 * 1000 } });
  await expired.worker.drain();
  assert.deepEqual(expired.calls, [["unpin", "previous"]]);
  assert.equal(expired.job.reason, "cleanup_expired");
});

test("Twitch transport uses app authorization for local-only send and targets exact IDs for all mutations", async () => {
  const appRequests = [];
  const moderatorRequests = [];
  let senderIsModerator = false;
  const transport = createLiveGiveawayChatTransport({
    broadcasterId: "123", moderatorId: "123", senderId: "456", clientId: "app-id", clientSecret: "fixture-secret", now: () => NOW,
    async request(request) {
      appRequests.push(request);
      return request.url.includes("oauth2/token") ? { data: { access_token: "app-token", expires_in: 600 } }
        : { status: 200, data: { data: [{ message_id: "target", is_sent: true }] } };
    },
    async moderatorHelix(request) {
      moderatorRequests.push(request);
      if (request.url.endsWith("/moderators")) return { status: 200, data: { data: senderIsModerator ? [{ user_id: "456" }] : [] } };
      if (request.method === "GET") return { status: 200, data: { data: [{ message_id: "existing" }] } };
      if (request.method === "DELETE") throw { response: { status: 404 } };
      return { status: 204 };
    },
  });
  assert.equal(await transport.isOrdinarySender(), true);
  senderIsModerator = true;
  assert.equal(await transport.isOrdinarySender(), false);
  assert.deepEqual(moderatorRequests[0].params, { broadcaster_id: "123", user_id: "456" });

  assert.equal(await transport.sendMessage("Message"), "target");
  assert.equal(await transport.sendMessage("Message"), "target");
  assert.equal(appRequests.length, 3);
  assert.equal(appRequests[0].data.get("grant_type"), "client_credentials");
  assert.deepEqual(appRequests[1].data, { broadcaster_id: "123", sender_id: "456", message: "Message", for_source_only: true });
  assert.equal(appRequests[1].headers.Authorization, "Bearer app-token");

  assert.equal(await transport.getPinnedMessageId(), "existing");
  await transport.pin("target");
  await transport.unpin("target");
  await transport.remove("target");
  await assert.rejects(transport.remove(""), /message_id_required/);
  assert.deepEqual(moderatorRequests.slice(3).map(({ method, url, params }) => [method, url.split("/helix/")[1], params]), [
    ["PUT", "chat/pins", { broadcaster_id: "123", moderator_id: "123", message_id: "target" }],
    ["DELETE", "chat/pins", { broadcaster_id: "123", moderator_id: "123", message_id: "target" }],
    ["DELETE", "moderation/chat", { broadcaster_id: "123", moderator_id: "123", message_id: "target" }],
  ]);
});
