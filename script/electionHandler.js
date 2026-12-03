"use strict";

const { EmbedBuilder, PermissionsBitField } = require("discord.js");
const { electionTimestampMillis, finishElection } = require("./electionSettlement");

async function getActiveElectionDoc(db, electionDoc) {
  const current = await electionDoc.get();
  if (current.exists && !current.data()?.endedAt) {
    return { docRef: electionDoc, docId: electionDoc.id, data: current.data() };
  }

  const active = await db.collection("elections").where("endedAt", "==", null).get();
  let latest = null;
  let latestStart = -Infinity;
  for (const doc of active.docs) {
    const data = doc.data();
    const startedAt = electionTimestampMillis(data?.startedAt);
    if (!latest || startedAt > latestStart) {
      latest = { docRef: doc.ref, docId: doc.id, data };
      latestStart = Number.isFinite(startedAt) ? startedAt : -Infinity;
    }
  }
  return latest;
}

module.exports = async function electionHandler(
  message,
  db,
  channelId,
  { cardNotifications } = {},
) {
  const [cmd, sub] = message.content.trim().split(/ +/);
  if (cmd !== "!election") return;

  if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) {
    return message.reply("❌ Tu n'as pas la permission pour gérer les élections.");
  }

  if (sub !== "start" && sub !== "end") {
    return message.reply(
      "Usage : `!election start` pour lancer ou `!election end` pour terminer."
    );
  }

  const monthId = new Date().toISOString().slice(0, 7);
  const electionDoc = db.collection("elections").doc(monthId);
  const activeElection = await getActiveElectionDoc(db, electionDoc);
  const guild = message.guild;

  if (sub === "end") {
    if (!activeElection) {
      return message.reply("Pas d'election en cours a terminer.");
    }
    const channel = await guild.channels.fetch(activeElection.data.channelId || channelId);
    await finishElection({ db, election: activeElection, channel, cardNotifications });
    return;
  }

  if (activeElection) {
    return message.reply(`Une élection est déja en cours (${activeElection.docId}).`);
  }

  const channel = await guild.channels.fetch(channelId);
  await electionDoc.set({
    startedAt: new Date(),
    guildId: guild.id,
    channelId: channel.id,
    winnerId: null,
    endedAt: null,
    pollMessageId: null,
    voters: [],
  });

  const embed = new EmbedBuilder()
    .setTitle(`📊 Élection du Gardien du Stream ? ${monthId}`)
    .setDescription(
      "Réagis avec 👍 pour participer et tenter de devenir le prochain Gardien du Stream !"
    )
    .setFooter({ text: "Fin des votes dans 2 jours" });

  const poll = await channel.send({ embeds: [embed] });
  await poll.react("👍");
  await electionDoc.update({ pollMessageId: poll.id });

  return channel.send("✅ Élection lancée : réaction 👍 pour participer !");
};
