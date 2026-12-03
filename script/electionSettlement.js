"use strict";

const { FieldValue } = require("firebase-admin/firestore");
const { runTransactionWithRetry } = require("../helper/firestoreRetry");
const { writeOverlaySignal } = require("./overlay-state-signals.shared.cjs");

const AUTO_CLOSE_DELAY = 48 * 60 * 60 * 1000;
const HISTORY_PAGE_SIZE = 10;
const GUARDIAN_CARD_ID = "guardian";

function electionTimestampMillis(value) {
  if (typeof value?.toMillis === "function") return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  return typeof value === "string" ? Date.parse(value) : NaN;
}

function discordId(value) {
  return typeof value === "string" ? value.trim() : "";
}

function cardsFromInventory(cards) {
  if (Array.isArray(cards)) return cards;
  if (!cards || typeof cards !== "object") return [];
  return Object.entries(cards).map(([id, card]) =>
    card && typeof card === "object" ? { ...card, id: card.id || id } : card
  );
}

function cardToken(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isGuardianElectionCard(card) {
  return cardToken(card?.id) === GUARDIAN_CARD_ID ||
    cardToken(card?.cardId) === GUARDIAN_CARD_ID ||
    card?.isAlreadyWinGuardian === true ||
    (cardToken(card?.section) === "discord" && cardToken(card?.title) === "gardien");
}

async function readLatestElectionWinner(tx, elections) {
  const history = elections
    .where("endedAt", ">", new Date(0))
    .orderBy("endedAt", "desc")
    .limit(HISTORY_PAGE_SIZE);
  let page = history;

  while (true) {
    const snapshot = await tx.get(page);
    for (const doc of snapshot.docs) {
      const { winnerId, winnerInfo, endedAt } = doc.data();
      const id = discordId(winnerId === undefined ? winnerInfo?.discord_id : winnerId);
      const wonAt = electionTimestampMillis(endedAt);
      if (id && Number.isFinite(wonAt)) return { id, wonAt };
    }
    if (snapshot.docs.length < HISTORY_PAGE_SIZE) return null;
    page = history.startAfter(snapshot.docs.at(-1));
  }
}

async function readLastWinnerId(tx, db, followers) {
  const [historyWinner, recentFollowers] = await Promise.all([
    readLatestElectionWinner(tx, db.collection("elections")),
    tx.get(followers.orderBy("guardianLastWonAt", "desc").limit(1)),
  ]);
  const recentFollower = recentFollowers.docs[0]?.data();
  const lastWonAt = electionTimestampMillis(recentFollower?.guardianLastWonAt);

  // Starting another election in the same month replaces its election document.
  // The follower's win timestamp preserves the result in that case.
  if (Number.isFinite(lastWonAt) && (!historyWinner || lastWonAt > historyWinner.wonAt)) {
    return discordId(recentFollower.discord_id);
  }
  return historyWinner?.id || "";
}

async function pickEligibleWinner(tx, followers, candidates) {
  for (let i = candidates.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  for (const id of candidates) {
    const snapshot = await tx.get(followers.where("discord_id", "==", id).limit(1));
    if (!snapshot.empty) return { winnerId: id, userDoc: snapshot.docs[0] };
  }
  return null;
}

function cancelElection(tx, db, electionRef, { endedAt, voterCount, published }) {
  tx.update(electionRef, { endedAt, winnerId: null });
  writeOverlaySignal(tx, db, "guardian", {
    configChanged: true,
    now: endedAt.getTime(),
  });
  return { endedAt, winnerId: null, voterCount, published };
}

async function publishElectionResult({ channel, electionId, result, isAuto, cardNotifications }) {
  const actions = [];
  if (!result.winnerId) {
    const message = result.voterCount
      ? "Aucun participant éligible. Élection annulée."
      : isAuto
        ? "Aucun participant, élection annulée automatiquement."
        : "Aucun participant, élection annulée.";
    actions.push(["announcement", () => channel.send(message)]);
  } else {
    actions.push(
      ["announcement", () => channel.send(
        `🏆 ${isAuto ? "(clôture automatique) " : ""} @${result.winnerPseudo} est le nouveau Gardien du Stream pour ${electionId} !`,
      )],
      ["role-message", () => channel.send(
        "Tu as été élu Gardien du Stream ! Tu peux maintenant profiter de ton rôle spécial.",
      )],
      ["role", async () => {
        const role = channel.guild.roles.cache.find((entry) => entry.name === "🛡️ Gardien");
        if (!role) return;
        const member = await channel.guild.members.fetch(result.winnerId);
        await member.roles.add(role, "Gagnant de l'élection Gardien du Stream");
      }],
    );
    if (cardNotifications && result.cardGranted) {
      actions.push(["card-notification", () => cardNotifications.enqueueFollowerDoc(result.userRef)]);
    }
  }

  await Promise.all(actions.map(async ([name, action]) => {
    try {
      await action();
    } catch (error) {
      console.error(`[election] ${name} failed for ${electionId}:`, error?.message || error);
    }
  }));
}

async function finishElection({ db, election, channel, isAuto = false, cardNotifications, now = Date.now }) {
  const { docRef, docId, data: selected } = election;
  const result = await runTransactionWithRetry(db, async (tx) => {
    const snapshot = await tx.get(docRef);
    const data = snapshot.data();
    if (!snapshot.exists || data?.endedAt != null) return null;

    const startedAt = electionTimestampMillis(data.startedAt);
    if (!Object.is(startedAt, electionTimestampMillis(selected.startedAt)) ||
      (data.pollMessageId || null) !== (selected.pollMessageId || null)) return null;

    const time = now();
    if (isAuto && (!Number.isFinite(startedAt) || time - startedAt < AUTO_CLOSE_DELAY)) return null;

    const voters = Array.isArray(data.voters) ? data.voters : [];
    const endedAt = new Date(time);
    const published = !isAuto || Boolean(data.pollMessageId);
    if (!published || voters.length === 0) {
      return cancelElection(tx, db, docRef, { endedAt, voterCount: voters.length, published });
    }

    const followers = db.collection("followers_all_time");
    const lastWinnerId = await readLastWinnerId(tx, db, followers);
    const candidates = [...new Set(voters.map(discordId))].filter((id) => id && id !== lastWinnerId);
    const winner = await pickEligibleWinner(tx, followers, candidates);
    if (!winner) {
      return cancelElection(tx, db, docRef, { endedAt, voterCount: voters.length, published });
    }

    const { winnerId, userDoc } = winner;
    const { cards_generated: cards, ...winnerInfo } = userDoc.data();
    const winnerPseudo = winnerInfo.pseudo || winnerInfo.login || winnerInfo.user_login || userDoc.id;
    const winnerPatch = {
      guardianWins: FieldValue.increment(1),
      guardianWonMonths: FieldValue.arrayUnion(docId),
      guardianLastWonAt: endedAt,
    };
    const ownedCards = cardsFromInventory(cards);
    const cardGranted = !ownedCards.some(isGuardianElectionCard);
    if (cardGranted) {
      const cardDoc = await tx.get(db.collection("cards_collections").doc(GUARDIAN_CARD_ID));
      if (!cardDoc.exists) throw new Error(`cards_collections/${GUARDIAN_CARD_ID} missing!`);
      winnerPatch.cards_generated = [...ownedCards, {
        ...cardDoc.data(),
        id: GUARDIAN_CARD_ID,
        pseudo: winnerPseudo,
        month: docId,
        sentAt: endedAt.toISOString(),
      }];
    }

    tx.update(docRef, { winnerId, endedAt, winnerInfo });
    tx.update(userDoc.ref, winnerPatch);
    writeOverlaySignal(tx, db, "guardian", { configChanged: true, now: time });
    return { endedAt, winnerId, voterCount: voters.length, published, winnerPseudo, userRef: userDoc.ref, cardGranted };
  }, { label: "election-finish" });

  if (result?.published) {
    await publishElectionResult({ channel, electionId: docId, result, isAuto, cardNotifications });
  }
  return result;
}

module.exports = { AUTO_CLOSE_DELAY, electionTimestampMillis, finishElection };
