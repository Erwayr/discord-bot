"use strict";

const { BOSS_WEAPON_IDS, DRAGON_BOSS_WEAPON_IDS, QUEEN_BOSS_WEAPON_IDS, VOLT_BOSS_WEAPON_IDS,
  FROST_BOSS_WEAPON_IDS, SYLVAN_BOSS_WEAPON_IDS, MEDIUM_REWARD_IDS } = require("./guardian-boss-ownership.shared.cjs");

const DRAGON_MATERIAL_FAMILY = "dragon-braises";
const QUEEN_MATERIAL_FAMILY = "queen-crypt";
const BOSS_MATERIAL_FAMILIES = Object.freeze({ "dragon-lair": DRAGON_MATERIAL_FAMILY, "queen-crypt": QUEEN_MATERIAL_FAMILY,
  ...Object.fromEntries(Object.keys(MEDIUM_REWARD_IDS).map(id => [id, id])) });
const BOSS_WEAPON_EVOLUTION_COSTS = Object.freeze([
  Object.freeze({ runicShards: 20, ancientCores: 2 }), Object.freeze({ runicShards: 40, ancientCores: 4 }), Object.freeze({ runicShards: 80, ancientCores: 8 }),
]);

function bossRewardMaterialAmounts(bossId, amounts) {
  const { runicShards, ancientCores } = amounts;
  if (bossId === "dragon-lair") return { emberShards: runicShards, dragonHearts: ancientCores };
  if (bossId === "queen-crypt") return { cryptShards: runicShards, cryptHearts: ancientCores };
  if (bossId === "volt-lab") return { voltShards: runicShards, voltHearts: ancientCores };
  if (bossId === "frost-bastion") return { frostShards: runicShards, frostHearts: ancientCores };
  if (bossId === "sylvan-heart") return { sylvanShards: runicShards, sylvanHearts: ancientCores };
  return { runicShards, ancientCores };
}

// Each rank consumes one more chest's worth than the previous one.
const runeBossIds = new Map(Object.entries(MEDIUM_REWARD_IDS).map(([bossId, { runeId }]) => [runeId, bossId]));
function bossRuneEvolutionCost(artifactId, currentRank) {
  const bossId = runeBossIds.get(artifactId);
  if (!bossId || !Number.isInteger(currentRank) || currentRank < 1 || currentRank >= 5) return null;
  return bossRewardMaterialAmounts(bossId, { runicShards: currentRank * 10, ancientCores: currentRank });
}
function hasBossRuneMaterials(artifactId, currentRank, materials) {
  const cost = bossRuneEvolutionCost(artifactId, currentRank);
  return !cost || Object.entries(cost).every(([key, amount]) => Number.isSafeInteger(materials?.[key]) && materials[key] >= amount);
}

const themedEvolutionCosts = bossId => Object.freeze(BOSS_WEAPON_EVOLUTION_COSTS.map(cost => Object.freeze(bossRewardMaterialAmounts(bossId, cost))));
const DRAGON_WEAPON_EVOLUTION_COSTS = themedEvolutionCosts("dragon-lair");
const QUEEN_WEAPON_EVOLUTION_COSTS = themedEvolutionCosts("queen-crypt");
const VOLT_WEAPON_EVOLUTION_COSTS = themedEvolutionCosts("volt-lab");
const SYLVAN_WEAPON_EVOLUTION_COSTS = themedEvolutionCosts("sylvan-heart");
const FROST_WEAPON_EVOLUTION_COSTS = themedEvolutionCosts("frost-bastion");

function bossWeaponEvolutionCost(weaponKey, currentForm) {
  if (!BOSS_WEAPON_IDS.includes(weaponKey)) return null;
  const costs = QUEEN_BOSS_WEAPON_IDS.includes(weaponKey) ? QUEEN_WEAPON_EVOLUTION_COSTS
    : VOLT_BOSS_WEAPON_IDS.includes(weaponKey) ? VOLT_WEAPON_EVOLUTION_COSTS
    : SYLVAN_BOSS_WEAPON_IDS.includes(weaponKey) ? SYLVAN_WEAPON_EVOLUTION_COSTS
    : FROST_BOSS_WEAPON_IDS.includes(weaponKey) ? FROST_WEAPON_EVOLUTION_COSTS
    : DRAGON_BOSS_WEAPON_IDS.includes(weaponKey) ? DRAGON_WEAPON_EVOLUTION_COSTS : BOSS_WEAPON_EVOLUTION_COSTS;
  return costs[currentForm - 1] ?? null;
}

module.exports = { BOSS_WEAPON_EVOLUTION_COSTS, DRAGON_MATERIAL_FAMILY, QUEEN_MATERIAL_FAMILY, BOSS_MATERIAL_FAMILIES,
  bossRewardMaterialAmounts, bossWeaponEvolutionCost, bossRuneEvolutionCost, hasBossRuneMaterials };
