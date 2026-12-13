"use strict";

const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const { EmbedBuilder } = require("discord.js");

const OPENING_MS = 2500;
const OPENING = {
  file: "quest-chest-opening.gif",
  title: "Trois rouleaux tournent puis le coffre s’ouvre.",
};
const PREVIEW = "🧪 Aperçu du coffre · Aucun gain appliqué";
const CLOSED = {
  color: 0x67e8f9,
  title: "Coffre quotidien",
  file: "quest-chest-runic-v2-closed.webp",
};
const CHESTS = {
  empty: {
    color: 0x94a3b8,
    title: "💨 Coffre vide",
    file: "quest-chest-empty-guardian.webp",
  },
  small: {
    color: 0x67e8f9,
    title: "🔹 Coffre runique",
    file: "quest-chest-runic-v2-open.webp",
  },
  rare: {
    color: 0xc084fc,
    title: "💎 Coffre rare",
    file: "quest-chest-epic-v2-open.webp",
  },
  legendary: {
    color: 0xfacc15,
    title: "👑 Coffre légendaire",
    file: "quest-chest-legendary-v2-open.webp",
  },
};

function chestFor(reward) {
  if (!reward) return CLOSED;
  if (reward.type === "nothing") return CHESTS.empty;
  if (reward.tier === "legendary") return CHESTS.legendary;
  if (reward.tier === "rare") return CHESTS.rare;
  return CHESTS.small;
}

function illustrated(embed, chest) {
  const url = `attachment://${chest.file}`;
  if (chest === OPENING) embed.setImage(url);
  else embed.setThumbnail(url);
  return {
    embeds: [embed],
    files: [{
      attachment: path.join(__dirname, "..", "assets", "daily-chest", chest.file),
      name: chest.file,
      description: chest.title,
    }],
  };
}

function rewardLine(reward) {
  const amount = Math.max(0, Math.floor(Number(reward.amount) || 0));
  if (reward.type === "pops") return `♦️ **+${amount} POPS**`;
  if (reward.type === "exp") return `✨ **+${amount} EXP**`;
  if (reward.type === "quest_bonus") return `🍀 **+${amount} %** de progression de quête`;
  return "💨 Aucun gain";
}

function countLabel(value, label) {
  return `${value} ${label}${value > 1 ? "s" : ""}`;
}

function cumulativeGains(totals, { compact = false } = {}) {
  const { pops = 0, xp = 0, questBonusPct = 0 } = totals ?? {};
  const gains = [`♦️ **${pops} POPS**`, `✨ **${xp} EXP**`];
  const lines = compact ? [gains.join("  ·  ")] : gains;
  if (!compact || questBonusPct > 0) {
    lines.push(`🍀 **+${questBonusPct} %** de progression de quête`);
  }
  return lines.join("\n");
}

function buildDailyChestEmbed(result) {
  const { reward, rewards, rewardResult, testMode } = result;
  const chest = chestFor(reward);
  const lines = [];
  if (reward.type === "nothing") {
    lines.push(`${reward.message || "Le Gardien a tout pris !"} 😂`);
  } else {
    if (chest === CHESTS.legendary) lines.push("*Un trésor exceptionnel !*\n");
    const gains = rewards?.length ? rewards : [reward];
    lines.push(...gains.map(rewardLine));
  }

  const cards = result.grantedCards || rewardResult?.grantedCards || [];
  if (cards.length) {
    const labels = cards.map((card) => `**${card.title || "Carte mystère"}**`);
    const title = cards.length > 1 ? "Cartes débloquées" : "Carte débloquée";
    lines.push(`\n🃏 ${title} · ${labels.join(", ")}`);
  }

  const embed = new EmbedBuilder()
    .setTitle(chest.title)
    .setColor(chest.color)
    .setDescription(lines.join("\n"));

  const stats = result.stats || rewardResult?.stats;
  if (testMode) {
    embed.setFooter({ text: PREVIEW });
  } else if (stats) {
    embed.addFields({
      name: "📊 Bilan des coffres",
      value: cumulativeGains(stats.totals, { compact: true }),
    });
    const total = result.totalOpenings ?? rewardResult?.totalOpenings ?? stats.trackedOpenings;
    const summary = [
      `📦 ${countLabel(total, "ouverture")}`,
      `💎 ${countLabel(stats.byTier?.rare ?? 0, "rare")}`,
      `👑 ${countLabel(stats.byTier?.legendary ?? 0, "légendaire")}`,
    ];
    embed.setFooter({ text: summary.join("  ·  ") });
  }
  return embed;
}

function frenchDate(day) {
  return day.split("-").reverse().join("/");
}

function buildDailyChestStatsEmbed(result, user) {
  const { totalOpenings, stats, lastOpenedDay, lastRewards, lastReward } = result;
  const { byTier, totals, trackedOpenings, multiRewardOpenings } = stats;
  const name = result.profile?.displayName || user?.globalName || user?.username || "Profil";
  const last = lastRewards?.length ? lastRewards : lastReward ? [lastReward] : [];
  const chest = chestFor(last[0]);
  return new EmbedBuilder()
    .setTitle(`📦 Coffres · ${name.slice(0, 180)}`)
    .setColor(chest.color)
    .addFields(
      {
        name: "🗝️ Ouvertures",
        value: `**${totalOpenings}** au total\n**${trackedOpenings}** suivie${trackedOpenings > 1 ? "s" : ""}`,
        inline: true,
      },
      {
        name: "✨ Coffres spéciaux",
        value: [
          `💎 ${countLabel(byTier.rare, "rare")}`,
          `👑 ${countLabel(byTier.legendary, "légendaire")}`,
          `🎁 ${multiRewardOpenings} à gains multiples`,
        ].join("\n"),
        inline: true,
      },
      {
        name: "💰 Gains cumulés",
        value: cumulativeGains(totals),
      },
      {
        name: lastOpenedDay ? `🔓 Dernier coffre · ${frenchDate(lastOpenedDay)}` : "🔓 Dernier coffre",
        value: last.length ? last.map(rewardLine).join("\n") : "Aucun gain enregistré.",
      },
    )
    .setFooter({
      text: stats.startedDay
        ? `Suivi des gains depuis le ${frenchDate(stats.startedDay)}`
        : "Le suivi des gains commence à la première ouverture enregistrée.",
    });
}

function textOnly(content) {
  return { content, embeds: [], attachments: [], allowedMentions: { parse: [] } };
}

// Keep a confirmed claim separate from delivery. Never rerun a draw on a Discord error.
async function showDailyChestCard(edit, embed, reward) {
  try {
    await edit({ content: "", attachments: [], ...illustrated(embed, chestFor(reward)) });
  } catch (error) {
    console.warn("[daily-chest] card failed:", error.message);
    const { title, description, fields, footer } = embed.data;
    const text = [
      `**${title}**`,
      description,
      ...(fields || []).map((field) => `**${field.name}**\n${field.value}`),
      footer?.text,
    ].filter(Boolean).join("\n");
    await edit(textOnly(text));
  }
}

async function showChestOpening(send, testMode) {
  const embed = new EmbedBuilder()
    .setColor(CLOSED.color)
    .setTitle(CLOSED.title);
  const content = `${testMode ? PREVIEW + "\n" : ""}🎰 *Les rouleaux tournent…*`;
  try {
    return await send({ content, ...illustrated(embed, OPENING) });
  } catch (error) {
    console.warn("[daily-chest] opening GIF failed:", error.message);
    return send({ content });
  }
}

// Change only the caption at 60% so the original GIF can keep playing.
// Wait for any edit in flight before replacing it with the result or a refusal.
async function revealDailyChest(edit, open, {
  animationDelayMs = OPENING_MS,
  clock = () => performance.now(),
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
  testMode = false,
} = {}) {
  const deadline = clock() + animationDelayMs;
  const controller = new AbortController();
  const { signal } = controller;
  async function click() {
    if (animationDelayMs <= 0) return;
    try {
      await sleep(animationDelayMs * 0.6, signal);
      if (signal.aborted || clock() >= deadline) return;
      const content = "🔓 **Déclic !** Le coffre s’ouvre…";
      await edit({ content: testMode ? `${PREVIEW}\n${content}` : content });
    } catch (error) {
      if (!signal.aborted) console.warn("[daily-chest] click failed:", error.message);
    }
  }

  const pendingClick = click();
  let result;
  try {
    result = await open();
  } finally {
    if (result?.status !== "opened") controller.abort();
    await pendingClick;
  }
  if (result.status !== "opened") return result;

  const remaining = deadline - clock();
  if (remaining > 0) await sleep(remaining, signal);
  try {
    await showDailyChestCard(edit, buildDailyChestEmbed(result), result.reward);
  } catch (error) {
    if (testMode) throw error;
    console.error("[daily-chest] result delivery failed:", error.message);
  }
  return result;
}

module.exports = {
  buildDailyChestEmbed,
  buildDailyChestStatsEmbed,
  showDailyChestCard,
  showChestOpening,
  revealDailyChest,
  textOnly,
};
