"use strict";

// Lightweight account ownership contract. Loot rolls and reward presentation
// stay out of profile/header bundles and the bot's avatar normalization path.
const BOSS_WEAPON_IDS = Object.freeze(["sword-ruins", "bow-ruins", "hammer-ruins", "staff-ruins"]);
const BOSS_REWARD_IDS = Object.freeze({ frameId: "card-frame-boss-ruins", barId: "boss-ruins", costumeId: "ruins-warden", runeId: "rune-warden" });
const isBossRewardId = id => BOSS_WEAPON_IDS.includes(id) || Object.values(BOSS_REWARD_IDS).includes(id);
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
  if (itemId === BOSS_REWARD_IDS.runeId) return Boolean(profile.ownedRunes?.includes(itemId));
  const store = itemId === BOSS_REWARD_IDS.costumeId ? profile.guardianCosmetics?.costumes
    : profile.popsShop?.[BOSS_WEAPON_IDS.includes(itemId) ? "weaponSkins" : itemId === BOSS_REWARD_IDS.frameId ? "profileFrames" : "experienceBars"];
  const value = store?.owned?.[itemId];
  const ids = [profile.twitch_id, profile.twitchId, profile.twitchUserId, profile.user_id].filter(value => value != null && value !== "").map(String);
  return Boolean(ids.length && ids.every(id => id === String(value?.twitchUserId)) && isBossRewardGrant(value, ids[0], itemId));
}
module.exports = { BOSS_WEAPON_IDS, BOSS_REWARD_IDS, isBossRewardId, isBossRewardGrant, hasBossReward };
