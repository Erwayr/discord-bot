"use strict";

const { BOSS_WEAPON_IDS, BOSS_REWARD_IDS, isBossRewardGrant, hasBossReward } = require("./guardian-boss-ownership.shared.cjs");
const { BOSS_WEAPON_EVOLUTION_COSTS } = require("./guardian-boss-materials.shared.cjs");
const BOSS_LOOT_ITEMS = Object.freeze([
  { id: BOSS_REWARD_IDS.frameId, type: "profile_frame", rarity: "common", title: "Cadre des Ruines" },
  { id: BOSS_REWARD_IDS.runeId, type: "rune", rarity: "common", title: "Rune du Gardien des Ruines" },
  ...BOSS_WEAPON_IDS.map(id => ({ id, type: "weapon", rarity: "rare", title: ({ sword: "Lame", bow: "Arc", hammer: "Marteau", staff: "Sceptre" })[id.split("-")[0]] + " des Ruines" })),
  { id: BOSS_REWARD_IDS.barId, type: "experience_bar", rarity: "epic", title: "Énergie des Ruines" },
  { id: BOSS_REWARD_IDS.costumeId, type: "costume", rarity: "legendary", title: "Sentinelle des Ruines" },
].map(item => Object.freeze({ ...item, acquisitionMode: "boss-reward" })));
const BOSS_RARITY_WEIGHTS = Object.freeze({ common: 50, rare: 30, epic: 15, legendary: 5 });
const BOSS_DUPLICATE_MATERIALS = Object.freeze({ common: { runicShards: 2, ancientCores: 0 }, rare: { runicShards: 5, ancientCores: 1 }, epic: { runicShards: 10, ancientCores: 1 }, legendary: { runicShards: 20, ancientCores: 2 } });
function getBossLootItem(id) { return BOSS_LOOT_ITEMS.find(item => item.id === id) || null; }
function normalizeBossRewardGrant(input, twitchUserId, itemId) {
  return isBossRewardGrant(input, twitchUserId, itemId) ? { source: "guardian-boss", schemaVersion: 1,
    twitchUserId: String(input.twitchUserId), encounterId: input.encounterId, claimId: "reward",
    itemId: input.itemId, grantedAtMs: input.grantedAtMs } : null;
}
function bossRewardProofFromClaim(claim, itemId = claim?.reward?.item?.id) {
  const known = getBossLootItem(itemId);
  if (claim?.id !== "reward" || claim.schemaVersion !== 1 || claim.source !== "guardian-boss"
    || claim?.reward?.item?.id !== itemId || claim?.reward?.item?.type !== known?.type || claim?.reward?.item?.rarity !== known?.rarity) return null;
  return normalizeBossRewardGrant({ source: "guardian-boss", schemaVersion: 1, twitchUserId: claim.twitchUserId,
    encounterId: claim.encounterId, claimId: "reward", itemId, grantedAtMs: claim.claimedAtMs });
}
function drawBossLoot({ rarityRoll, itemRoll, owns = () => false, items = BOSS_LOOT_ITEMS, weights = BOSS_RARITY_WEIGHTS, duplicateMaterials = BOSS_DUPLICATE_MATERIALS }) {
  if (!Number.isInteger(rarityRoll) || rarityRoll < 0 || rarityRoll >= 100 || !Number.isInteger(itemRoll) || itemRoll < 0) throw new Error("invalid_boss_loot_roll");
  let boundary = 0, rarity = "legendary";
  for (const [key, weight] of Object.entries(weights)) { boundary += weight; if (rarityRoll < boundary) { rarity = key; break; } }
  const missing = items.filter(item => item.rarity === rarity && !owns(item.id));
  return { rarity, item: missing.length ? { ...missing[itemRoll % missing.length] } : null,
    duplicateMaterials: missing.length ? { runicShards: 0, ancientCores: 0 } : { ...duplicateMaterials[rarity] } };
}
module.exports = { BOSS_WEAPON_IDS, BOSS_REWARD_IDS, BOSS_LOOT_ITEMS, BOSS_RARITY_WEIGHTS, BOSS_DUPLICATE_MATERIALS,
  BOSS_WEAPON_EVOLUTION_COSTS, getBossLootItem, normalizeBossRewardGrant, bossRewardProofFromClaim, hasBossReward, drawBossLoot };
