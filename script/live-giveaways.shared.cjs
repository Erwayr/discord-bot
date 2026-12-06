"use strict";

const { randomInt: secureRandomInt } = require("node:crypto");
const { writeOverlaySignal } = require("./overlay-state-signals.shared.cjs");

const SIGNAL_ID = "live_giveaway";
const DRAW_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const TWITCH_ID = /^\d{1,32}$/;
const SPIN_LEAD_MS = 1500;
const SPIN_MS = 7000;
const WINNER_MS = 12000;
const EMPTY_MS = 8000;
const WHEEL_LIMIT = 12;
const DEMO_LEAD_MS = 6500;
const DEMO_COOLDOWN_MS = 60_000;
const DEMO_NAMES = Object.freeze(["Astra", "Brume", "Lumen", "Nox", "Solaire", "Violette"]);
const CHAT_CLEANUP_LIMIT_MS = (5 * 60 + 55) * 60_000;

function giveawayError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

function requireDrawId(value) {
  if (typeof value !== "string" || !DRAW_ID.test(value)) throw giveawayError(400, "invalid_draw_id");
  return value;
}

function normalizeStream(value) {
  if (!value || typeof value.streamId !== "string" || !TWITCH_ID.test(value.streamId)) return null;
  const startedAtMs = typeof value.startedAt === "number" ? value.startedAt : Date.parse(value.startedAt);
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs <= 0) return null;
  return { streamId: value.streamId, startedAtMs };
}

function activeDraw(draw) {
  return draw?.status === "open" || draw?.status === "verifying";
}

function visibleDraw(draw, time) {
  return activeDraw(draw) || (draw?.status === "completed" && draw.expiresAtMs > time);
}

function presentDraw(draw) {
  if (!draw) return null;
  const { id, status, test, prize, hasImage, entrantCount, openedAtMs, cancelReason, completedAtMs,
    spinAtMs, winnerAtMs, expiresAtMs, winnerName, winnerAvatarUrl, wheelNames, wheelAvatars, winnerIndex } = draw;
  return { id, status, test, prize, hasImage, entrantCount, openedAtMs, cancelReason, completedAtMs,
    spinAtMs, winnerAtMs, expiresAtMs, winnerName, winnerAvatarUrl, wheelNames, wheelAvatars, winnerIndex };
}

function createLiveGiveawayStore({ db, now = Date.now, randomInt = secureRandomInt }) {
  const draws = db.collection("live_giveaways");
  const demos = db.collection("live_giveaway_tests");
  const chatJobs = db.collection("live_giveaway_chat");
  const currentRef = draws.doc("current");
  const imageRef = drawRef => drawRef.collection("media").doc("prize");

  async function readDraw(drawId) {
    if (!drawId || !DRAW_ID.test(drawId)) return null;
    return (await draws.doc(drawId).get()).data() || null;
  }

  async function readCurrent() {
    const pointer = (await currentRef.get()).data() || {};
    const [draw, demo] = await Promise.all([
      readDraw(pointer.drawId),
      pointer.demoId && pointer.demoExpiresAtMs > now() ? readDemo(pointer.demoId) : null,
    ]);
    return { draw, demo, lastWinner: pointer.lastWinner || null };
  }

  async function readImage(drawId) {
    const { draw, demo } = await readCurrent();
    const time = now();
    const active = visibleDraw(draw, time) ? draw : visibleDraw(demo, time) ? demo : null;
    if (active?.id !== drawId || !active.hasImage) return null;
    return (await imageRef((active.test ? demos : draws).doc(drawId)).get()).data()?.bytes || null;
  }

  async function readDemo(drawId) {
    if (!drawId || !DRAW_ID.test(drawId)) return null;
    return (await demos.doc(drawId).get()).data() || null;
  }

  async function readChatStatus(drawId) {
    if (!drawId || !DRAW_ID.test(drawId)) return null;
    const job = (await chatJobs.doc(drawId).get()).data();
    if (!job) return null;
    return { status: job.status, reason: job.reason || null };
  }

  async function chatCleanupUpdate(tx, drawId, time) {
    const ref = chatJobs.doc(drawId);
    const job = (await tx.get(ref)).data();
    if (!job || !Number.isFinite(job.nextAtMs)) return null;
    const cleanupAtMs = Math.min(job.cleanupAtMs, time);
    return { ref, updates: { cleanupAtMs, nextAtMs: Math.min(job.nextAtMs, cleanupAtMs) } };
  }

  async function open({ drawId, stream, prize, image }) {
    const ref = draws.doc(drawId);
    return db.runTransaction(async tx => {
      const existing = (await tx.get(ref)).data();
      if (existing) return existing;
      const pointer = (await tx.get(currentRef)).data() || {};
      const previousRef = pointer.drawId ? draws.doc(pointer.drawId) : null;
      const previous = previousRef ? (await tx.get(previousRef)).data() : null;
      const time = now();
      if (stream.startedAtMs > time) throw giveawayError(409, "live_required");
      if (previous?.streamId === stream.streamId && visibleDraw(previous, time)) {
        throw giveawayError(409, "draw_busy");
      }
      const cleanup = activeDraw(previous) ? await chatCleanupUpdate(tx, previous.id, time) : null;
      if (activeDraw(previous)) {
        tx.update(previousRef, { status: "cancelled", cancelReason: "live_ended", cancelledAtMs: time });
      }
      if (cleanup) tx.update(cleanup.ref, cleanup.updates);
      const data = {
        id: drawId, streamId: stream.streamId, streamStartedAtMs: stream.startedAtMs,
        status: "open", prize, hasImage: Boolean(image), entrantCount: 0, openedAtMs: time,
      };
      tx.set(ref, data);
      tx.set(chatJobs.doc(drawId), {
        drawId, prize, openedAtMs: time, cleanupAtMs: time + CHAT_CLEANUP_LIMIT_MS,
        nextAtMs: time, status: "pending",
      });
      if (image) tx.set(imageRef(ref), { bytes: image });
      tx.set(currentRef, { drawId, demoId: null, demoExpiresAtMs: 0 }, { merge: true });
      writeOverlaySignal(tx, db, SIGNAL_ID, { now: time });
      return data;
    });
  }

  async function startDemo({ drawId, prize, image }) {
    const ref = demos.doc(drawId);
    let winnerIndex;
    return db.runTransaction(async tx => {
      const existing = (await tx.get(ref)).data();
      if (existing) return existing;
      const pointer = (await tx.get(currentRef)).data() || {};
      const real = pointer.drawId ? (await tx.get(draws.doc(pointer.drawId))).data() : null;
      const time = now();
      if (visibleDraw(real, time) || pointer.demoExpiresAtMs > time) throw giveawayError(409, "test_busy");
      if (pointer.demoStartedAtMs != null && time - pointer.demoStartedAtMs < DEMO_COOLDOWN_MS) {
        throw giveawayError(409, "test_cooldown");
      }
      winnerIndex ??= randomInt(DEMO_NAMES.length);
      const spinAtMs = time + DEMO_LEAD_MS;
      const winnerAtMs = spinAtMs + SPIN_MS;
      const demo = {
        id: drawId, status: "completed", test: true, prize, hasImage: Boolean(image),
        entrantCount: DEMO_NAMES.length, openedAtMs: time, completedAtMs: time, spinAtMs, winnerAtMs,
        expiresAtMs: winnerAtMs + WINNER_MS, winnerName: DEMO_NAMES[winnerIndex], wheelNames: [...DEMO_NAMES], winnerIndex,
      };
      tx.set(ref, demo);
      if (image) tx.set(imageRef(ref), { bytes: image });
      tx.set(currentRef, { demoId: drawId, demoStartedAtMs: time, demoExpiresAtMs: demo.expiresAtMs }, { merge: true });
      writeOverlaySignal(tx, db, SIGNAL_ID, { now: time });
      return demo;
    });
  }

  async function enter({ drawId, streamId, userId, login, displayName, sentAtMs, followedAtMs }) {
    if (typeof drawId !== "string" || !DRAW_ID.test(drawId) || typeof userId !== "string" ||
        !TWITCH_ID.test(userId) || !Number.isSafeInteger(sentAtMs) || !Number.isSafeInteger(followedAtMs) ||
        followedAtMs <= 0 || followedAtMs > sentAtMs) return false;
    const normalizedLogin = typeof login === "string" ? login.trim().toLowerCase() : "";
    if (!/^[a-z0-9_]{1,25}$/.test(normalizedLogin)) return false;
    const name = typeof displayName === "string"
      ? Array.from(displayName.replace(/[\p{Cc}\p{Cf}]/gu, "").trim()).slice(0, 40).join("") : "";
    const ref = draws.doc(drawId);
    const entry = ref.collection("entries").doc(userId);
    return db.runTransaction(async tx => {
      const draw = (await tx.get(ref)).data();
      const time = now();
      if (draw?.status !== "open" || draw.streamId !== streamId || sentAtMs < draw.openedAtMs ||
          sentAtMs < draw.streamStartedAtMs || sentAtMs > time + 5000) return false;
      if ((await tx.get(entry)).exists) return false;
      tx.set(entry, { login: normalizedLogin, displayName: name || normalizedLogin, sentAtMs, followedAtMs, ordinal: draw.entrantCount });
      tx.update(ref, { entrantCount: draw.entrantCount + 1 });
      writeOverlaySignal(tx, db, SIGNAL_ID, { now: time });
      return true;
    });
  }

  async function cancel({ drawId, reason, streamId }) {
    const ref = draws.doc(drawId);
    return db.runTransaction(async tx => {
      const draw = (await tx.get(ref)).data();
      if (!draw) throw giveawayError(404, "draw_not_found");
      if (draw.status === "cancelled" || (streamId && draw.streamId !== streamId)) return draw;
      if (!activeDraw(draw)) {
        if (reason === "live_ended") return draw;
        throw giveawayError(409, "draw_closed");
      }
      const time = now();
      const changes = { status: "cancelled", cancelReason: reason, cancelledAtMs: time };
      const cleanup = await chatCleanupUpdate(tx, drawId, time);
      tx.update(ref, changes);
      if (cleanup) tx.update(cleanup.ref, cleanup.updates);
      writeOverlaySignal(tx, db, SIGNAL_ID, { now: time });
      return { ...draw, ...changes };
    });
  }

  async function beginCompletion({ drawId, streamId }) {
    const ref = draws.doc(drawId);
    return db.runTransaction(async tx => {
      const pointer = (await tx.get(currentRef)).data();
      const draw = (await tx.get(ref)).data();
      if (!draw) throw giveawayError(404, "draw_not_found");
      if (draw.status === "completed") return draw;
      if (!activeDraw(draw) || pointer?.drawId !== drawId) throw giveawayError(409, "draw_closed");
      if (draw.streamId !== streamId) throw giveawayError(409, "live_required");
      if (draw.status === "verifying") return draw;
      const time = now();
      const changes = { status: "verifying", closedAtMs: time };
      tx.update(ref, changes);
      writeOverlaySignal(tx, db, SIGNAL_ID, { now: time });
      return { ...draw, ...changes };
    });
  }

  async function readCandidates({ id, entrantCount }) {
    if (!entrantCount) return [];
    const snapshot = await draws.doc(id).collection("entries").orderBy("ordinal", "asc").get();
    if (snapshot.size !== entrantCount) throw giveawayError(503, "entries_unavailable");
    return snapshot.docs.map(entry => ({ userId: entry.id, displayName: entry.data().displayName }));
  }

  async function complete({ drawId, streamId, contenders, winnerIndex }) {
    const ref = draws.doc(drawId);
    return db.runTransaction(async tx => {
      const pointer = (await tx.get(currentRef)).data();
      const draw = (await tx.get(ref)).data();
      if (!draw) throw giveawayError(404, "draw_not_found");
      if (draw.status === "completed") return draw;
      if (draw.status !== "verifying" || pointer?.drawId !== drawId) throw giveawayError(409, "draw_closed");
      if (draw.streamId !== streamId) throw giveawayError(409, "live_required");
      const winner = contenders[winnerIndex];
      const time = now();
      const spinAtMs = winner ? time + SPIN_LEAD_MS : time;
      const winnerAtMs = winner ? spinAtMs + SPIN_MS : time;
      const cleanup = await chatCleanupUpdate(tx, drawId, winnerAtMs);
      const changes = {
        status: "completed", completedAtMs: time, spinAtMs, winnerAtMs,
        expiresAtMs: winnerAtMs + (winner ? WINNER_MS : EMPTY_MS),
        winnerName: winner?.displayName || null, winnerUserId: winner?.userId || null,
        winnerAvatarUrl: winner?.avatarUrl || null,
        wheelNames: contenders.map(entry => entry.displayName),
        wheelAvatars: contenders.map(entry => entry.avatarUrl || null), winnerIndex,
      };
      tx.update(ref, changes);
      if (cleanup) tx.update(cleanup.ref, cleanup.updates);
      if (winner) {
        tx.set(currentRef, { lastWinner: { drawId, prize: draw.prize, winnerName: winner.displayName, winnerAtMs } }, { merge: true });
      }
      writeOverlaySignal(tx, db, SIGNAL_ID, { now: time });
      return { ...draw, ...changes };
    });
  }

  return { currentRef, readCurrent, readDraw, readDemo, readImage, readChatStatus, open, startDemo, enter, cancel,
    beginCompletion, readCandidates, complete };
}

module.exports = { createLiveGiveawayStore, giveawayError, normalizeStream, presentDraw, requireDrawId, visibleDraw,
  activeDraw, WHEEL_LIMIT };
