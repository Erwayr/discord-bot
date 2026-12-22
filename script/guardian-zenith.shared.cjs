"use strict";

const ZENITH_TITLE = Object.freeze({
  id: "exclusive-guardian-zenith", title: "Gardien du Zénith", theme: "guardian-zenith",
});
const FRAME_ASSETS = "images/profile-frames/zenith";
const ZENITH_FRAME = Object.freeze({
  id: "card-frame-guardian-zenith", title: "Couronne du Zénith", className: "profile-frame-card-guardian-zenith",
  acquisitionMode: "rpg-reward", section: "Arène", tone: "guardian-zenith", price: 0,
  description: "Atteins le niveau RPG 100 avec ton Gardien.",
  imageUrl: `${FRAME_ASSETS}/guardian-zenith.webp`,
  overlayImageUrl: `${FRAME_ASSETS}/overlay/guardian-zenith.webp`,
  backdropImageUrl: `${FRAME_ASSETS}/guardian-zenith-backdrop.webp`,
  overlayBackdropImageUrl: `${FRAME_ASSETS}/overlay/guardian-zenith-backdrop.webp`,
  frameOutsetX: 30, frameOutsetY: 45, usesImageAsset: true,
});
const ZENITH_BAR = Object.freeze({
  id: "guardian-zenith", title: "Éclat du Zénith", className: "experience-bar-guardian-zenith",
  acquisitionMode: "rpg-reward", collectionSection: "Arène", tone: "guardian-zenith", price: 0,
  description: ZENITH_FRAME.description, schemaVersion: 2,
  imageUrl: "images/experience-bars/fills/guardian-zenith.png",
  fillImageUrl: "images/experience-bars/fills/guardian-zenith.png",
  frameImageUrl: "images/experience-bars/frames/guardian-zenith.png",
  levelFrameImageUrl: "images/experience-bars/level-frames/guardian-zenith.png",
  unlockRequirement: Object.freeze({ type: "rpg-reward", label: "Niveau RPG 100 du Gardien" }),
});
const ZENITH_SOURCE = "guardian-rpg-100";

function ownsZenith(follower, twitchUserId = "") {
  const grant = follower?.guardianCosmetics?.zenith;
  if (!grant || grant.schemaVersion !== 1 || grant.source !== ZENITH_SOURCE
    || typeof grant.twitchUserId !== "string" || !/^\d{1,25}$/.test(grant.twitchUserId)
    || !Number.isSafeInteger(grant.grantedAtMs) || grant.grantedAtMs <= 0) return false;
  const ids = [follower.twitch_id, follower.twitchId, follower.twitchUserId, follower.user_id]
    .filter(id => id != null && id !== "").map(String);
  return ids.length > 0 && ids.every(id => id === grant.twitchUserId)
    && (!twitchUserId || String(twitchUserId) === grant.twitchUserId);
}

function zenithFrameOwnership(grant) {
  return { ...ZENITH_FRAME, ...grant, unlocked: true, missingDescription: "" };
}

function zenithBarOwnership(grant) {
  return { ...grant, ...ZENITH_BAR, unlockType: "rpg-reward", requiredLevel: null, requiredCardId: "" };
}

module.exports = { ZENITH_TITLE, ZENITH_FRAME, ZENITH_BAR, ZENITH_SOURCE, ownsZenith, zenithFrameOwnership, zenithBarOwnership };
