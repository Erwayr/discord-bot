"use strict";

// Lightweight account ownership contract. Loot rolls and reward presentation
// stay out of profile/header bundles and the bot's avatar normalization path.
const themeWeapons = theme => Object.freeze(["sword", "bow", "hammer", "staff"].map(weapon => `${weapon}-${theme}`));
const GOLEM_BOSS_WEAPON_IDS = themeWeapons("ruins");
const DRAGON_BOSS_WEAPON_IDS = themeWeapons("dragon-braises");
const QUEEN_BOSS_WEAPON_IDS = themeWeapons("queen-crypt");
const VOLT_BOSS_WEAPON_IDS = themeWeapons("volt-lab");
const VOLT_WEAPON_TITLES = Object.freeze(["Suture de Galvan", "Arc des Bobines", "Poing du Ressuscité", "Sceptre du Réveil"]);
const FROST_BOSS_WEAPON_IDS = themeWeapons("frost-bastion");
const FROST_WEAPON_TITLES = Object.freeze(["Croc de Boréal", "Arc des Aurores", "Heurtoir du Bastion", "Sceptre de l’Étoile polaire"]);
const BOSS_WEAPON_IDS = Object.freeze([...GOLEM_BOSS_WEAPON_IDS, ...DRAGON_BOSS_WEAPON_IDS, ...QUEEN_BOSS_WEAPON_IDS,
  ...VOLT_BOSS_WEAPON_IDS, ...FROST_BOSS_WEAPON_IDS]);
const themeRewards = (theme, rune) => Object.freeze({
  frameId: `card-frame-boss-${theme}`, barId: `boss-${theme}`, costumeId: `${theme}-warden`, runeId: `rune-${rune}`,
});
const BOSS_REWARD_IDS = themeRewards("ruins", "warden");
const DRAGON_REWARD_IDS = themeRewards("dragon-braises", "braises");
const QUEEN_REWARD_IDS = themeRewards("queen-crypt", "crypt");
const mediumRewards = (bossId, runeId) => Object.freeze({
  frameId: `card-frame-boss-${bossId}`, barId: `boss-${bossId}`, runeId,
});
const MEDIUM_REWARD_IDS = Object.freeze({
  "volt-lab": themeRewards("volt-lab", "volt"),
  "frost-bastion": themeRewards("frost-bastion", "frost"),
  "sylvan-heart": mediumRewards("sylvan-heart", "rune-sylvan"),
});
const REWARD_TYPES = new Map([
  ...BOSS_WEAPON_IDS.map(id => [id, "weapon"]),
  ...[BOSS_REWARD_IDS, DRAGON_REWARD_IDS, QUEEN_REWARD_IDS, ...Object.values(MEDIUM_REWARD_IDS)]
    .flatMap(({ frameId, barId, costumeId, runeId }) =>
      [[frameId, "profile_frame"], [barId, "experience_bar"], [runeId, "rune"], ...(costumeId ? [[costumeId, "costume"]] : [])]),
]);
const isBossRewardId = id => REWARD_TYPES.has(id);
const bossRewardType = id => REWARD_TYPES.get(id);
function isBossRewardGrant(input, twitchUserId, itemId) {
  const { source, schemaVersion, twitchUserId: owner, encounterId, claimId, itemId: rewardId, grantedAtMs } = input || {};
  return source === "guardian-boss" && schemaVersion === 1
    && /^\d{1,25}$/.test(String(owner || ""))
    && (twitchUserId == null || String(owner) === String(twitchUserId))
    && typeof encounterId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(encounterId)
    && claimId === "reward" && isBossRewardId(rewardId)
    && (itemId == null || rewardId === itemId) && Number.isSafeInteger(grantedAtMs) && grantedAtMs > 0;
}
function hasBossReward(profile = {}, itemId) {
  const type = bossRewardType(itemId);
  if (!type) return false;
  if (type === "rune") return Boolean(profile.ownedRunes?.includes(itemId));
  const store = type === "costume" ? profile.guardianCosmetics?.costumes
    : profile.popsShop?.[{ weapon: "weaponSkins", profile_frame: "profileFrames", experience_bar: "experienceBars" }[type]];
  const value = store?.owned?.[itemId];
  const ids = [profile.twitch_id, profile.twitchId, profile.twitchUserId, profile.user_id].filter(value => value != null && value !== "").map(String);
  return Boolean(ids.length && ids.every(id => id === String(value?.twitchUserId)) && isBossRewardGrant(value, ids[0], itemId));
}
module.exports = { BOSS_WEAPON_IDS, GOLEM_BOSS_WEAPON_IDS, DRAGON_BOSS_WEAPON_IDS, QUEEN_BOSS_WEAPON_IDS, BOSS_REWARD_IDS, DRAGON_REWARD_IDS, QUEEN_REWARD_IDS,
  VOLT_BOSS_WEAPON_IDS, VOLT_WEAPON_TITLES, FROST_BOSS_WEAPON_IDS, FROST_WEAPON_TITLES,
  MEDIUM_REWARD_IDS, bossRewardType, isBossRewardId, isBossRewardGrant, hasBossReward };
