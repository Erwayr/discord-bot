"use strict";

const { randomUUID } = require("node:crypto");
const { responseStatus, validMessageId } = require("./liveGiveawayChatTransport");

const LEASE_MS = 90_000;
const REWATCH_MS = 15_000;
const DELETE_DEADLINE_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = [5000, 15_000, 45_000, 60_000];

function retryAt(error, attempts, now) {
  const reset = Number(error?.response?.headers?.["ratelimit-reset"]) * 1000;
  const delay = RETRY_MS[attempts - 1];
  if (!delay) return null;
  return Math.max(now + delay, Number.isFinite(reset) ? reset : 0);
}

function retryable(error) {
  const status = responseStatus(error);
  return !status || status === 429 || status >= 500;
}

function announcement(prize) {
  const title = typeof prize === "string" ? Array.from(prize.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim()).slice(0, 120).join("") : "";
  const subject = title ? `Tirage !cadeau ouvert — ${title}` : "Tirage !cadeau ouvert";
  return `🎁 ${subject}. Suis la chaîne, puis tape !cadeau dans le chat avant la fermeture des inscriptions.`;
}

function createLiveGiveawayChatOutbox({
  db, transport, getLiveState, now = Date.now, logger = console,
  scheduleTimer = setTimeout, cancelTimer = clearTimeout,
}) {
  const jobs = db.collection("live_giveaway_chat");
  const draws = db.collection("live_giveaways");
  const queue = jobs.where("nextAtMs", ">=", 0).orderBy("nextAtMs", "asc").limit(15);
  const pendingReceipts = new Map();
  let running = false;
  let draining = false;
  let wakeAgain = false;
  let timer;
  let timerAt = Infinity;
  let watchTimer;
  let unsubscribe;

  function report(error) {
    logger.warn("[live-giveaway-chat] worker failed", error?.code || responseStatus(error) || "internal_error");
  }

  function cleanupDue(job, time) {
    return job.cleanupUrgent === true || job.cleanupAtMs <= time;
  }

  function stopped(status, reason) {
    return { status, reason, nextAtMs: null, lease: null };
  }

  async function claim(ref) {
    const leaseId = randomUUID();
    return db.runTransaction(async tx => {
      const job = (await tx.get(ref)).data();
      const time = now();
      if (!job || !Number.isFinite(job.nextAtMs) || job.nextAtMs > time) return null;
      if (job.lease?.expiresAtMs > time) {
        tx.update(ref, { nextAtMs: job.lease.expiresAtMs });
        return null;
      }

      if (job.status === "removed" || (job.status === "failed" && validMessageId(job.messageId))) {
        tx.update(ref, { nextAtMs: null, lease: null });
        return null;
      }

      let action;
      if (validMessageId(job.messageId)) {
        if (cleanupDue(job, time)) action = "cleanup";
        else if (!job.pinFinished) action = "pin";
        else {
          tx.update(ref, { lease: null, nextAtMs: job.cleanupAtMs });
          return null;
        }
      } else {
        let terminal;
        if (job.sendAttemptId) terminal = stopped("failed", "send_ambiguous");
        else if (job.status !== "pending") terminal = { nextAtMs: null, lease: null };
        else if (cleanupDue(job, time)) terminal = stopped("skipped", "draw_closed");
        else if (!transport.configured) terminal = stopped("skipped", "sender_unconfigured");
        if (terminal) {
          tx.update(ref, terminal);
          return null;
        }
        action = "send";
      }

      const attempts = (job.attempts?.[action] || 0) + 1;
      if (attempts > RETRY_MS.length + 1) {
        if (action === "pin") tx.update(ref, { pinFinished: true, reason: "pin_failed", lease: null, nextAtMs: job.cleanupAtMs });
        else tx.update(ref, stopped("failed", action === "send" ? "send_failed" : "cleanup_failed"));
        return null;
      }
      const lease = { id: leaseId, expiresAtMs: time + LEASE_MS };
      tx.update(ref, { lease, attempts: { ...job.attempts, [action]: attempts }, nextAtMs: lease.expiresAtMs });
      return { job, action, attempts, leaseId };
    });
  }

  async function release(ref, leaseId, buildUpdate) {
    await db.runTransaction(async tx => {
      const job = (await tx.get(ref)).data();
      if (job?.lease?.id !== leaseId) return;
      tx.update(ref, { ...buildUpdate(job, now()), lease: null });
    });
  }

  async function beginSend(ref, leaseId, streamId) {
    return db.runTransaction(async tx => {
      const draw = (await tx.get(draws.doc(ref.id))).data();
      const job = (await tx.get(ref)).data();
      if (job?.lease?.id !== leaseId || job.lease.expiresAtMs <= now()) return null;
      if (draw?.status !== "open" || draw.streamId !== streamId || cleanupDue(job, now())) {
        tx.update(ref, stopped("skipped", "draw_closed"));
        return null;
      }
      const sentAtMs = now();
      tx.update(ref, { sendAttemptId: leaseId });
      return sentAtMs;
    });
  }

  async function recordMessage(ref, attemptId, messageId, sentAtMs) {
    await db.runTransaction(async tx => {
      const draw = (await tx.get(draws.doc(ref.id))).data();
      const job = (await tx.get(ref)).data();
      if (job?.sendAttemptId !== attemptId || validMessageId(job.messageId)) return;
      tx.update(ref, {
        status: "sent", reason: null, lease: null, messageId, sentAtMs,
        cleanupUrgent: cleanupDue(job, now()) || draw?.status !== "open", nextAtMs: now(),
      });
    });
  }

  async function saveReceipt(ref, receipt) {
    await recordMessage(ref, receipt.attemptId, receipt.messageId, receipt.sentAtMs);
    pendingReceipts.delete(ref.id);
  }

  async function send(ref, { attempts, leaseId }) {
    let sending = false;
    let sentAtMs;
    let messageId;
    try {
      const draw = (await draws.doc(ref.id).get()).data();
      if (draw?.status !== "open") return release(ref, leaseId, () => stopped("skipped", "draw_closed"));
      const live = await getLiveState();
      if (live?.streamId !== draw.streamId) return release(ref, leaseId, () => stopped("skipped", "live_ended"));
      if (!await transport.isOrdinarySender()) return release(ref, leaseId, () => stopped("skipped", "sender_is_moderator"));
      sentAtMs = await beginSend(ref, leaseId, draw.streamId);
      if (sentAtMs == null) return;
      sending = true;
      messageId = await transport.sendMessage(announcement(draw.prize));
      if (!validMessageId(messageId)) throw new Error("message_id_unavailable");
    } catch (error) {
      const status = responseStatus(error);
      const ambiguous = sending && !error?.beforeSend && (!status || status >= 500);
      return release(ref, leaseId, (job, time) => {
        if (ambiguous) return stopped("failed", "send_ambiguous");
        const next = retryable(error) ? retryAt(error, attempts, time) : null;
        if (next != null && !cleanupDue(job, time)) {
          return { sendAttemptId: null, nextAtMs: Math.min(next, job.cleanupAtMs) };
        }
        return { ...stopped("failed", sending && !error?.beforeSend && status < 500 && status !== 429 ? "send_rejected" : "send_failed"), sendAttemptId: null };
      });
    }
    // Keep a known Twitch ID even when closure or an expired lease raced the POST.
    const receipt = { attemptId: leaseId, messageId, sentAtMs };
    pendingReceipts.set(ref.id, receipt);
    await saveReceipt(ref, receipt);
  }

  async function mayPin(ref, leaseId) {
    return db.runTransaction(async tx => {
      const draw = (await tx.get(draws.doc(ref.id))).data();
      const job = (await tx.get(ref)).data();
      if (job?.lease?.id !== leaseId || job.lease.expiresAtMs <= now()) return false;
      if (!cleanupDue(job, now()) && draw?.status === "open") return true;
      tx.update(ref, { lease: null, pinFinished: true, nextAtMs: job.cleanupUrgent ? now() : job.cleanupAtMs });
      return false;
    });
  }

  async function pin(ref, { job, attempts, leaseId }) {
    let reason = null;
    try {
      const current = await transport.getPinnedMessageId();
      if (current && current !== job.messageId) reason = "pin_conflict";
      else if (current !== job.messageId) {
        if (!await mayPin(ref, leaseId)) return;
        await transport.pin(job.messageId);
      }
    } catch (error) {
      const next = retryable(error) ? retryAt(error, attempts, now()) : null;
      return release(ref, leaseId, current => {
        const cleanupAt = current.cleanupUrgent ? now() : current.cleanupAtMs;
        return next != null ? { nextAtMs: Math.min(next, cleanupAt) }
          : { pinFinished: true, reason: "pin_failed", nextAtMs: cleanupAt };
      });
    }
    return release(ref, leaseId, (current, time) => ({
      status: reason ? "sent" : "pinned", reason, pinFinished: true,
      nextAtMs: current.cleanupUrgent ? time : current.cleanupAtMs,
    }));
  }

  async function cleanup(ref, { job, attempts, leaseId }) {
    let unpinDone = job.unpinDone === true;
    let deleteDone = job.deleteDone === true;
    const errors = [];
    if (!unpinDone) {
      try { await transport.unpin(job.messageId); unpinDone = true; }
      catch (error) { errors.push(error); }
    }
    const expired = !Number.isFinite(job.sentAtMs) || now() >= job.sentAtMs + DELETE_DEADLINE_MS;
    if (!deleteDone && !expired) {
      try { await transport.remove(job.messageId); deleteDone = true; }
      catch (error) { errors.push(error); }
    }

    return release(ref, leaseId, (_job, time) => {
      if (unpinDone && deleteDone) return { ...stopped("removed", null), unpinDone, deleteDone };
      const retryTimes = errors.filter(retryable).map(error => retryAt(error, attempts, time)).filter(value => value != null);
      if (retryTimes.length) return { unpinDone, deleteDone, nextAtMs: Math.max(...retryTimes) };
      return { ...stopped("failed", expired && !deleteDone ? "cleanup_expired" : "cleanup_failed"), unpinDone, deleteDone };
    });
  }

  async function drain() {
    for (const [drawId, receipt] of pendingReceipts) await saveReceipt(jobs.doc(drawId), receipt);
    const snapshot = await queue.get();
    const due = snapshot.docs.filter(doc => doc.data().nextAtMs <= now());
    for (const doc of due) {
      const job = await claim(doc.ref);
      if (!job) continue;
      if (job.action === "send") await send(doc.ref, job);
      if (job.action === "pin") await pin(doc.ref, job);
      if (job.action === "cleanup") await cleanup(doc.ref, job);
    }
    return (due.length ? await queue.get() : snapshot).docs[0]?.data().nextAtMs;
  }

  function wake(nextAtMs) {
    if (!running || !Number.isFinite(nextAtMs) || nextAtMs >= timerAt) return;
    cancelTimer(timer);
    timerAt = nextAtMs;
    timer = scheduleTimer(run, Math.max(0, nextAtMs - now()));
    timer?.unref?.();
  }

  async function run() {
    timer = null;
    timerAt = Infinity;
    if (!running) return;
    if (draining) { wakeAgain = true; return; }
    draining = true;
    try { wake(await drain()); }
    catch (error) { report(error); wake(now() + REWATCH_MS); }
    finally {
      draining = false;
      if (wakeAgain) { wakeAgain = false; wake(now()); }
    }
  }

  function retryWatch(error) {
    report(error);
    unsubscribe?.();
    unsubscribe = null;
    if (!running) return;
    wake(now());
    watchTimer = scheduleTimer(watch, REWATCH_MS);
    watchTimer?.unref?.();
  }

  function watch() {
    try { unsubscribe = queue.onSnapshot(snapshot => wake(snapshot.docs[0]?.data().nextAtMs), retryWatch); }
    catch (error) { retryWatch(error); }
  }

  function start() {
    if (running) return;
    running = true;
    watch();
  }

  function stop() {
    running = false;
    timerAt = Infinity;
    unsubscribe?.();
    unsubscribe = null;
    cancelTimer(timer);
    cancelTimer(watchTimer);
  }

  return { start, stop, drain };
}

module.exports = { createLiveGiveawayChatOutbox };
