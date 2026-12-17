"use strict";

const { BOSS_WEAPON_IDS, GOLEM_BOSS_WEAPON_IDS, DRAGON_BOSS_WEAPON_IDS, QUEEN_BOSS_WEAPON_IDS,
  VOLT_BOSS_WEAPON_IDS, FROST_BOSS_WEAPON_IDS, SYLVAN_BOSS_WEAPON_IDS,
  BOSS_REWARD_IDS, DRAGON_REWARD_IDS, QUEEN_REWARD_IDS, MEDIUM_REWARD_IDS, isBossRewardGrant, hasBossReward } = require("./guardian-boss-ownership.shared.cjs");
const { VOLT_WEAPON_TITLES, FROST_WEAPON_TITLES, SYLVAN_WEAPON_TITLES } = require("./guardian-boss-weapon-titles.shared.cjs");
const { BOSS_WEAPON_EVOLUTION_COSTS, BOSS_MATERIAL_FAMILIES } = require("./guardian-boss-materials.shared.cjs");
const { QUEEN_COSTUME_TITLE, VOLT_COSTUME_TITLE, FROST_COSTUME_TITLE, SYLVAN_COSTUME_TITLE } = require("./guardian-costumes.shared.cjs");
const weaponTitle = id => ({ sword: "Lame", bow: "Arc", hammer: "Marteau", staff: "Sceptre" })[id.split("-")[0]];
const freezeLootItems = items => Object.freeze(items.map(item => Object.freeze({ ...item, acquisitionMode: "boss-reward" })));
const BOSS_LOOT_ITEMS = freezeLootItems([
  { id: BOSS_REWARD_IDS.frameId, type: "profile_frame", rarity: "common", title: "Cadre des Ruines" },
  { id: BOSS_REWARD_IDS.runeId, type: "rune", rarity: "common", title: "Rune du Gardien des Ruines" },
  ...GOLEM_BOSS_WEAPON_IDS.map(id => ({ id, type: "weapon", rarity: "rare", title: weaponTitle(id) + " des Ruines" })),
  { id: BOSS_REWARD_IDS.barId, type: "experience_bar", rarity: "epic", title: "Énergie des Ruines" },
  { id: BOSS_REWARD_IDS.costumeId, type: "costume", rarity: "legendary", title: "Sentinelle des Ruines" },
]);
const DRAGON_LOOT_ITEMS = freezeLootItems([
  { id: DRAGON_REWARD_IDS.frameId, type: "profile_frame", rarity: "common", title: "Cadre des Braises" },
  { id: DRAGON_REWARD_IDS.runeId, type: "rune", rarity: "common", title: "Rune des Braises" },
  ...DRAGON_BOSS_WEAPON_IDS.map(id => ({ id, type: "weapon", rarity: "rare", title: weaponTitle(id) + " du Repaire" })),
  { id: DRAGON_REWARD_IDS.barId, type: "experience_bar", rarity: "epic", title: "Énergie des Braises" },
  { id: DRAGON_REWARD_IDS.costumeId, type: "costume", rarity: "legendary", title: "Sentinelle des Braises" },
]);
const QUEEN_LOOT_ITEMS = freezeLootItems([
  { id: QUEEN_REWARD_IDS.frameId, type: "profile_frame", rarity: "common", title: "Cadre de la Crypte" },
  { id: QUEEN_REWARD_IDS.runeId, type: "rune", rarity: "common", title: "Rune de la Crypte" },
  ...QUEEN_BOSS_WEAPON_IDS.map(id => ({ id, type: "weapon", rarity: "rare", title: weaponTitle(id) + " de la Crypte" })),
  { id: QUEEN_REWARD_IDS.barId, type: "experience_bar", rarity: "epic", title: "Énergie de la Crypte" },
  { id: QUEEN_REWARD_IDS.costumeId, type: "costume", rarity: "legendary", title: QUEEN_COSTUME_TITLE },
]);
function mediumLoot({ frameId, runeId, barId }, runeTitle, frameTitle, barTitle) {
  return freezeLootItems([
    { id: runeId, type: "rune", rarity: "common", title: runeTitle },
    { id: frameId, type: "profile_frame", rarity: "rare", title: frameTitle },
    { id: barId, type: "experience_bar", rarity: "epic", title: barTitle },
  ]);
}
// The v4 frame remains rare on existing encounters and earned chests.
const MEDIUM_LOOT_ITEMS_V4 = Object.freeze({
  "volt-lab": mediumLoot(MEDIUM_REWARD_IDS["volt-lab"], "Rune de la Foudre", "Cadre des Bobines", "Courant galvanique"),
  "frost-bastion": mediumLoot(MEDIUM_REWARD_IDS["frost-bastion"], "Rune du Givre", "Cadre de la Banquise", "Aurore boréale"),
  "sylvan-heart": mediumLoot(MEDIUM_REWARD_IDS["sylvan-heart"], "Rune de la Sève", "Cadre de la Canopée", "Sève du printemps"),
});
function mediumWeaponLoot(bossId, weaponIds, titles) {
  const [rune, frame, bar] = MEDIUM_LOOT_ITEMS_V4[bossId];
  return freezeLootItems([rune, { ...frame, rarity: "common" },
    ...weaponIds.map((id, index) => ({ id, type: "weapon", rarity: "rare", title: titles[index] })), bar]);
}
const VOLT_LOOT_ITEMS_V5 = mediumWeaponLoot("volt-lab", VOLT_BOSS_WEAPON_IDS, VOLT_WEAPON_TITLES);
const VOLT_LOOT_ITEMS = freezeLootItems([
  ...VOLT_LOOT_ITEMS_V5,
  { id: MEDIUM_REWARD_IDS["volt-lab"].costumeId, type: "costume", rarity: "legendary", title: VOLT_COSTUME_TITLE },
]);
const FROST_LOOT_ITEMS_V7 = mediumWeaponLoot("frost-bastion", FROST_BOSS_WEAPON_IDS, FROST_WEAPON_TITLES);
const FROST_LOOT_ITEMS = freezeLootItems([
  ...FROST_LOOT_ITEMS_V7,
  { id: MEDIUM_REWARD_IDS["frost-bastion"].costumeId, type: "costume", rarity: "legendary", title: FROST_COSTUME_TITLE },
]);
const SYLVAN_LOOT_ITEMS = freezeLootItems([
  ...mediumWeaponLoot("sylvan-heart", SYLVAN_BOSS_WEAPON_IDS, SYLVAN_WEAPON_TITLES),
  { id: MEDIUM_REWARD_IDS["sylvan-heart"].costumeId, type: "costume", rarity: "legendary", title: SYLVAN_COSTUME_TITLE },
]);
const ALL_BOSS_LOOT_ITEMS = Object.freeze([...BOSS_LOOT_ITEMS, ...DRAGON_LOOT_ITEMS, ...QUEEN_LOOT_ITEMS,
  ...VOLT_LOOT_ITEMS, ...FROST_LOOT_ITEMS, ...SYLVAN_LOOT_ITEMS]);
const BOSS_RARITY_WEIGHTS = Object.freeze({ common: 50, rare: 30, epic: 15, legendary: 5 });
const MEDIUM_RARITY_WEIGHTS = Object.freeze({ common: 50, rare: 30, epic: 20 });
const BOSS_DUPLICATE_MATERIALS = Object.freeze({ common: { runicShards: 2, ancientCores: 0 }, rare: { runicShards: 5, ancientCores: 1 }, epic: { runicShards: 10, ancientCores: 1 }, legendary: { runicShards: 20, ancientCores: 2 } });
const BOSS_GUARANTEED_MATERIALS = Object.freeze({ runicShards: 10, ancientCores: 1 });
const BOSS_CHEST_XP = 250;
const BOSS_CHEST_VICTORY_XP = Object.freeze({ "golem-ruins": 500, "dragon-lair": 750, "queen-crypt": 1000,
  "volt-lab": 1250, "frost-bastion": 1500, "sylvan-heart": 1750 });
const BOSS_CHEST_POPS = Object.freeze({ "golem-ruins": 250, "dragon-lair": 500, "queen-crypt": 500,
  "volt-lab": 500, "frost-bastion": 500, "sylvan-heart": 500 });
const DRAGON_LOOT_VERSION = 2;
const QUEEN_LOOT_VERSION = 3;
const MEDIUM_LOOT_VERSION = 4;
const VOLT_WEAPONS_LOOT_VERSION = 5;
const VOLT_LOOT_VERSION = 6;
const FROST_WEAPONS_LOOT_VERSION = 7;
const FROST_LOOT_VERSION = 8;
const SYLVAN_LOOT_VERSION = 9;
const LATEST_LOOT_VERSIONS = Object.freeze({ "dragon-lair": DRAGON_LOOT_VERSION, "queen-crypt": QUEEN_LOOT_VERSION,
  "volt-lab": VOLT_LOOT_VERSION, "frost-bastion": FROST_LOOT_VERSION, "sylvan-heart": SYLVAN_LOOT_VERSION });
const MEDIUM_ENCOUNTERS = Object.freeze({ "volt-lab": /^volt_\d{8,}$/, "frost-bastion": /^frost_\d{8,}$/, "sylvan-heart": /^sylvan_\d{8,}$/ });
function bossRarityWeights(bossId, version = LATEST_LOOT_VERSIONS[bossId] ?? 1) {
  return Object.hasOwn(MEDIUM_REWARD_IDS, bossId) && version !== LATEST_LOOT_VERSIONS[bossId]
    ? MEDIUM_RARITY_WEIGHTS : BOSS_RARITY_WEIGHTS;
}
function bossLootItemsFor(bossId, version = LATEST_LOOT_VERSIONS[bossId] ?? 1) {
  if (version === 1 && (bossId === "golem-ruins" || bossId === "dragon-lair")) return BOSS_LOOT_ITEMS;
  if (version === DRAGON_LOOT_VERSION && bossId === "dragon-lair") return DRAGON_LOOT_ITEMS;
  if (version === QUEEN_LOOT_VERSION && bossId === "queen-crypt") return QUEEN_LOOT_ITEMS;
  if (version === MEDIUM_LOOT_VERSION && Object.hasOwn(MEDIUM_LOOT_ITEMS_V4, bossId)) return MEDIUM_LOOT_ITEMS_V4[bossId];
  if (version === VOLT_WEAPONS_LOOT_VERSION && bossId === "volt-lab") return VOLT_LOOT_ITEMS_V5;
  if (version === VOLT_LOOT_VERSION && bossId === "volt-lab") return VOLT_LOOT_ITEMS;
  if (version === FROST_WEAPONS_LOOT_VERSION && bossId === "frost-bastion") return FROST_LOOT_ITEMS_V7;
  if (version === FROST_LOOT_VERSION && bossId === "frost-bastion") return FROST_LOOT_ITEMS;
  if (version === SYLVAN_LOOT_VERSION && bossId === "sylvan-heart") return SYLVAN_LOOT_ITEMS;
  return null;
}
function createBossLootSnapshot(bossId) {
  const version = LATEST_LOOT_VERSIONS[bossId] ?? 1;
  return { version, xp: BOSS_CHEST_XP, guaranteedMaterials: { ...BOSS_GUARANTEED_MATERIALS },
    duplicateMaterials: Object.fromEntries(Object.entries(BOSS_DUPLICATE_MATERIALS).map(([key, value]) => [key, { ...value }])),
    items: bossLootItemsFor(bossId, version).map(item => ({ ...item })), weights: { ...bossRarityWeights(bossId, version) },
    ...(version >= QUEEN_LOOT_VERSION ? { pops: BOSS_CHEST_POPS[bossId], materialFamily: BOSS_MATERIAL_FAMILIES[bossId] } : {}) };
}
function getBossLootItem(id) { return ALL_BOSS_LOOT_ITEMS.find(item => item.id === id) || null; }
function bossLootDisplayTitle(id, title) { return id === QUEEN_REWARD_IDS.costumeId ? QUEEN_COSTUME_TITLE : title; }
function normalizeBossRewardGrant(input, twitchUserId, itemId) {
  return isBossRewardGrant(input, twitchUserId, itemId) ? { source: "guardian-boss", schemaVersion: 1,
    twitchUserId: String(input.twitchUserId), encounterId: input.encounterId, claimId: "reward",
    itemId: input.itemId, grantedAtMs: input.grantedAtMs } : null;
}
const isSoloBattleId = id => typeof id === "string" && /^battle_[A-Za-z0-9_-]{16,80}$/.test(id);
function bossRewardProofFromClaim(claim, itemId = claim?.reward?.item?.id) {
  if (claim?.id !== "reward" || claim.schemaVersion !== 1 || claim.source !== "guardian-boss") return null;
  const personal = claim.mode === "solo" || claim.mode === "expert";
  if ((claim.mode !== undefined && claim.mode !== "community" && !personal) || personal !== isSoloBattleId(claim.encounterId)) return null;
  if (personal && (typeof claim.bossId !== "string" || !Number.isSafeInteger(claim.lootVersion)
    || claim.lootVersion === 1 && claim.bossId !== "golem-ruins")) return null;
  const known = bossLootItemsFor(claim.bossId ?? "golem-ruins", claim.lootVersion ?? 1)?.find(item => item.id === itemId);
  if (!known || claim.reward?.item?.id !== itemId || claim.reward?.item?.type !== known.type || claim.reward?.item?.rarity !== known.rarity) return null;
  if (!personal && (claim.lootVersion === DRAGON_LOOT_VERSION && !/^dragon_\d{8,}$/.test(claim.encounterId)
    || claim.lootVersion === QUEEN_LOOT_VERSION && !/^queen_\d{8,}$/.test(claim.encounterId)
    || Object.hasOwn(MEDIUM_ENCOUNTERS, claim.bossId) && !MEDIUM_ENCOUNTERS[claim.bossId].test(claim.encounterId))) return null;
  return normalizeBossRewardGrant({ source: "guardian-boss", schemaVersion: 1, twitchUserId: claim.twitchUserId,
    encounterId: claim.encounterId, claimId: "reward", itemId, grantedAtMs: claim.claimedAtMs });
}
function drawBossLoot({ rarityRoll, itemRoll, owns = () => false, items = BOSS_LOOT_ITEMS, weights = BOSS_RARITY_WEIGHTS, duplicateMaterials = BOSS_DUPLICATE_MATERIALS }) {
  if (!Number.isInteger(rarityRoll) || rarityRoll < 0 || rarityRoll >= 100 || !Number.isInteger(itemRoll) || itemRoll < 0) throw new Error("invalid_boss_loot_roll");
  let boundary = 0, rarity = "legendary";
  for (const [key, weight] of Object.entries(weights)) { boundary += weight; if (rarityRoll < boundary) { rarity = key; break; } }
  const candidates = items.filter(item => item.rarity === rarity);
  const missing = candidates.filter(item => !owns(item.id));
  if (missing.length) return { rarity, item: { ...missing[itemRoll % missing.length] }, duplicateMaterials: { runicShards: 0, ancientCores: 0 } };
  return { rarity, item: null, duplicateMaterials: { ...duplicateMaterials[rarity] },
    ...(candidates.length ? { duplicateItem: { ...candidates[itemRoll % candidates.length] } } : {}) };
}
module.exports = { BOSS_WEAPON_IDS, BOSS_REWARD_IDS, DRAGON_REWARD_IDS, QUEEN_REWARD_IDS, BOSS_LOOT_ITEMS, DRAGON_LOOT_ITEMS, QUEEN_LOOT_ITEMS, ALL_BOSS_LOOT_ITEMS,
  BOSS_RARITY_WEIGHTS, BOSS_DUPLICATE_MATERIALS, BOSS_GUARANTEED_MATERIALS, BOSS_CHEST_XP, BOSS_CHEST_VICTORY_XP, BOSS_CHEST_POPS,
  DRAGON_LOOT_VERSION, QUEEN_LOOT_VERSION, MEDIUM_LOOT_VERSION, VOLT_WEAPONS_LOOT_VERSION, VOLT_LOOT_VERSION,
  FROST_WEAPONS_LOOT_VERSION, FROST_LOOT_VERSION, SYLVAN_LOOT_VERSION,
  MEDIUM_REWARD_IDS, bossRarityWeights, bossLootItemsFor, createBossLootSnapshot,
  BOSS_WEAPON_EVOLUTION_COSTS, getBossLootItem, bossLootDisplayTitle, normalizeBossRewardGrant, isSoloBattleId, bossRewardProofFromClaim, hasBossReward, drawBossLoot };
