"use strict";

const {
  AUTO_CLOSE_DELAY,
  electionTimestampMillis,
  finishElection,
} = require("./electionSettlement");

const RETRY_DELAY = 60_000;
const MAX_TIMEOUT = 2 ** 31 - 1;

function reportError(error, operation) {
  console.error(`[guardian-election] ${operation} failed:`, error?.message || error);
}

function startElectionAutoClose({
  db,
  watchDb = db,
  client,
  fallbackChannelId,
  cardNotifications,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  closeElection = finishElection,
  onError = reportError,
}) {
  let stopped = false;
  let subscription = null;
  let subscriptionRetry = null;
  let watchRevision = 0;
  let fallbackReadInFlight = false;
  let pending = new Map();
  let wake = null;
  let closing = false;

  function nextElection() {
    return [...pending.values()].sort((first, second) =>
      first.readyAt - second.readyAt ||
      first.deadline - second.deadline ||
      first.election.docId.localeCompare(second.election.docId),
    )[0];
  }

  function clearWake() {
    if (wake) clearTimer(wake.timer);
    wake = null;
  }

  function scheduleWake() {
    if (stopped || closing) return;
    const next = nextElection();
    if (next && wake?.at === next.readyAt) return;
    clearWake();
    if (!next) return;

    const alarm = { at: next.readyAt };
    wake = alarm;
    alarm.timer = setTimer(() => {
      if (stopped || wake !== alarm) return;
      wake = null;
      return closeDueElections();
    }, Math.min(MAX_TIMEOUT, Math.max(0, alarm.at - now())));
  }

  async function getChannel({ data }) {
    if (!data.pollMessageId) return null;
    if (client.isReady?.() === false) throw new Error("Discord client is not ready");

    const channelId = data.channelId || fallbackChannelId;
    if (!channelId) throw new Error("Election channel is missing");
    const channel = await client.channels.fetch(channelId);
    if (typeof channel?.send !== "function" ||
        (data.guildId && channel.guild?.id !== data.guildId)) {
      throw new Error("Election channel is unavailable in the publication guild");
    }
    return channel;
  }

  function currentEntry(entry) {
    const latest = pending.get(entry.election.docId);
    return latest?.generation === entry.generation ? latest : null;
  }

  async function closeDueElections() {
    closing = true;
    try {
      while (!stopped) {
        const entry = nextElection();
        if (!entry || entry.readyAt > now()) return;

        try {
          const channel = await getChannel(entry.election);
          const latest = currentEntry(entry);
          if (stopped || !latest) continue;

          await closeElection({ db, election: latest.election, channel, isAuto: true, cardNotifications, now });
          if (currentEntry(entry)) pending.delete(entry.election.docId);
        } catch (error) {
          const latest = currentEntry(entry);
          if (latest) latest.readyAt = now() + RETRY_DELAY;
          if (!stopped) onError(error, `automatic close (${entry.election.docId})`);
        }
      }
    } finally {
      closing = false;
      scheduleWake();
    }
  }

  function reconcile(snapshot) {
    const previous = pending;
    pending = new Map();
    for (const doc of snapshot.docs) {
      const data = doc.data();
      const startedAt = electionTimestampMillis(data?.startedAt);
      if (!Number.isFinite(startedAt)) continue;

      const generation = `${startedAt}:${data.pollMessageId || ""}`;
      const deadline = startedAt + AUTO_CLOSE_DELAY;
      const last = previous.get(doc.id);
      pending.set(doc.id, {
        election: {
          docRef: watchDb === db ? doc.ref : db.collection("elections").doc(doc.id),
          docId: doc.id,
          data,
        },
        generation,
        deadline,
        readyAt: last?.generation === generation ? last.readyAt : deadline,
      });
    }
    scheduleWake();
  }

  async function readWhileDisconnected(watchQuery) {
    if (fallbackReadInFlight) return;
    fallbackReadInFlight = true;
    const revision = watchRevision;
    try {
      const query = watchDb === db && watchQuery
        ? watchQuery
        : db.collection("elections").where("endedAt", "==", null);
      if (typeof query.get !== "function") return;
      const snapshot = await query.get();
      if (!stopped && revision === watchRevision) reconcile(snapshot);
    } catch (error) {
      if (!stopped) onError(error, "read open elections");
    } finally {
      fallbackReadInFlight = false;
    }
  }

  function listen() {
    if (stopped) return;
    const registration = { unsubscribe: null, probe: null, receivedSnapshot: false };
    subscription = registration;
    let query;

    function scheduleInitialReadFallback() {
      if (subscription !== registration || registration.receivedSnapshot) return;
      registration.probe = setTimer(() => {
        registration.probe = null;
        if (subscription !== registration || registration.receivedSnapshot) return;
        void readWhileDisconnected(query);
        scheduleInitialReadFallback();
      }, RETRY_DELAY);
    }

    function onListenerError(error) {
      if (stopped || subscription !== registration) return;
      subscription = null;
      if (registration.probe !== null) clearTimer(registration.probe);
      registration.unsubscribe?.();
      subscriptionRetry = setTimer(() => {
        subscriptionRetry = null;
        listen();
      }, RETRY_DELAY);
      onError(error, "watch open elections");
      void readWhileDisconnected(query);
    }

    try {
      query = watchDb.collection("elections").where("endedAt", "==", null);
      registration.unsubscribe = query.onSnapshot((snapshot) => {
        if (stopped || subscription !== registration) return;
        registration.receivedSnapshot = true;
        if (registration.probe !== null) clearTimer(registration.probe);
        registration.probe = null;
        watchRevision += 1;
        reconcile(snapshot);
      }, onListenerError);
      scheduleInitialReadFallback();
      if (subscription !== registration) registration.unsubscribe?.();
    } catch (error) {
      onListenerError(error);
    }
  }

  listen();

  return function stop() {
    stopped = true;
    clearWake();
    if (subscriptionRetry !== null) clearTimer(subscriptionRetry);
    subscriptionRetry = null;
    const active = subscription;
    subscription = null;
    if (active && active.probe !== null) clearTimer(active.probe);
    active?.unsubscribe?.();
  };
}

module.exports = { startElectionAutoClose };
