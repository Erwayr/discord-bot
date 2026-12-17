"use strict";
const { COMMUNITY_PACK, LEGACY_COMMUNITY_PACK, isCommunityPackCosmeticId, normalizeCommunityPackGrant } = require("./community-pack.shared.cjs");
const { NOEL_2026_EVENT, getSeasonalEventById } = require("./seasonal-cosmetics.shared.cjs");
const { normalizeNoelPackGrant } = require("./noel-pack.shared.cjs");
const { BOSS_REWARD_IDS, DRAGON_REWARD_IDS, QUEEN_REWARD_IDS, MEDIUM_REWARD_IDS, bossRewardType, hasBossReward } = require("./guardian-boss-ownership.shared.cjs");

// Credential-free catalog, shared by the site, Functions and the presence bot.
const HALLOWEEN_COSTUME_ID = "halloween-2026";
const NOEL_COSTUME_ID = NOEL_2026_EVENT.costumeId;
const COMMUNITY_ASTRAL_COSTUME_ID = LEGACY_COMMUNITY_PACK.costumeId;
const COMMUNITY_BUS_DRIVER_COSTUME_ID = COMMUNITY_PACK.costumeId;
const BASE_COSTUME = "none";
const COSTUME_TIMEZONE = "Europe/Warsaw";
// Local midnight boundaries have different UTC offsets across the autumn change.
const HALLOWEEN_EVENT_START_MS = Date.parse("2026-10-23T22:00:00.000Z");
const HALLOWEEN_EVENT_END_MS = Date.parse("2026-11-07T23:00:00.000Z");
const BOSS_COSTUME_PATH = `assets/guardian/costumes/${BOSS_REWARD_IDS.costumeId}/`;
const BOSS_COSTUME_TITLE = "Sentinelle des Ruines";
const DRAGON_COSTUME_PATH = `assets/guardian/costumes/${DRAGON_REWARD_IDS.costumeId}/`;
const DRAGON_COSTUME_TITLE = "Sentinelle des Braises";
const QUEEN_COSTUME_PATH = `assets/guardian/costumes/${QUEEN_REWARD_IDS.costumeId}/`;
const QUEEN_COSTUME_TITLE = "Voile des Lames";
const VOLT_COSTUME_PATH = `assets/guardian/costumes/${MEDIUM_REWARD_IDS["volt-lab"].costumeId}/`;
const VOLT_COSTUME_TITLE = "Cuirasse du Ressuscité";
const FROST_COSTUME_PATH = `assets/guardian/costumes/${MEDIUM_REWARD_IDS["frost-bastion"].costumeId}/`;
const FROST_COSTUME_TITLE = "Pelisse de Boréal";
const SYLVAN_COSTUME_PATH = `assets/guardian/costumes/${MEDIUM_REWARD_IDS["sylvan-heart"].costumeId}/`;
const SYLVAN_COSTUME_TITLE = "Armure du Cœur sylvestre";
const COSTUMES = Object.freeze([Object.freeze({
  id: HALLOWEEN_COSTUME_ID,
  title: "Épouvantail d’Halloween",
  label: "Épouvantail d’Halloween",
  edition: 2026,
  description: "Une tête de citrouille et une tenue d’épouvantail sombre, édition Halloween 2026.",
  model: "assets/guardian/costumes/halloween-2026/costume.glb",
  thumbnail: "assets/guardian/costumes/halloween-2026/preview.webp",
  fallback: "assets/guardian/costumes/halloween-2026/fallback.png",
  appearanceMode: "full-body",
}), Object.freeze({
  id: NOEL_COSTUME_ID, eventId: NOEL_2026_EVENT.id,
  title: "Lutin de Noël", label: "Lutin de Noël", edition: 2026,
  description: "Manteau d’artisan vert sapin, revers bordeaux, fermoirs en laiton et bonnet à clochette. Ton visage et ta coiffure restent visibles.",
  model: "assets/guardian/costumes/noel-2026/costume.glb",
  thumbnail: "assets/guardian/costumes/noel-2026/preview.webp",
  fallback: "assets/guardian/costumes/noel-2026/fallback.png",
  appearanceMode: "clothes", hideHair: false, animateNativeHair: true, acquisitionMode: "event-reward",
}), Object.freeze({
  id: COMMUNITY_BUS_DRIVER_COSTUME_ID,
  title: "Chauffeur de la commu", label: "Chauffeur de la commu",
  description: "Veste jaune, casquette et détails de conducteur humoristique, assortis à la bordure de bus communautaire.",
  model: "assets/guardian/costumes/community-bus-driver/costume.glb",
  thumbnail: "assets/guardian/costumes/community-bus-driver/preview.webp",
  fallback: "assets/guardian/costumes/community-bus-driver/fallback.png",
  appearanceMode: "clothes", hideHair: true,
  nativeNeckFit: Object.freeze({ yMin: -.12, yMax: .025, zMax: .035, minNeckWeight: .12,
    radiusX: .055, radiusZ: .067, centerZ: -.002, blendStartY: -.025, blendEndY: .025 }),
  acquisitionMode: "community-reward", campaignId: COMMUNITY_PACK.id,
}), Object.freeze({
  id: BOSS_REWARD_IDS.costumeId, title: BOSS_COSTUME_TITLE, label: BOSS_COSTUME_TITLE,
  description: "Armure runique de pierre et de bronze.",
  model: `${BOSS_COSTUME_PATH}costume.glb`,
  thumbnail: `${BOSS_COSTUME_PATH}preview.webp`,
  fallback: `${BOSS_COSTUME_PATH}fallback.png`,
  appearanceMode: "clothes", hideHair: false, coversHands: true, acquisitionMode: "boss-reward",
}), Object.freeze({
  id: DRAGON_REWARD_IDS.costumeId, title: DRAGON_COSTUME_TITLE, label: DRAGON_COSTUME_TITLE,
  description: "Armure d’obsidienne, écailles forgées et liserés de braise.",
  model: `${DRAGON_COSTUME_PATH}costume.glb`,
  thumbnail: `${DRAGON_COSTUME_PATH}preview.webp`,
  fallback: `${DRAGON_COSTUME_PATH}fallback.png`,
  appearanceMode: "clothes", hideHair: false, coversHands: true, acquisitionMode: "boss-reward",
}), Object.freeze({
  id: QUEEN_REWARD_IDS.costumeId, title: QUEEN_COSTUME_TITLE, label: QUEEN_COSTUME_TITLE,
  description: "Capuche gris cendre, bandeau sombre et longs pans de tissu fendus aux avant-bras.",
  model: `${QUEEN_COSTUME_PATH}costume.glb`,
  thumbnail: `${QUEEN_COSTUME_PATH}preview.webp`,
  fallback: `${QUEEN_COSTUME_PATH}fallback.png`,
  appearanceMode: "clothes", hideHair: true, coversHands: true, acquisitionMode: "boss-reward",
}), Object.freeze({
  id: MEDIUM_REWARD_IDS["volt-lab"].costumeId, title: VOLT_COSTUME_TITLE, label: VOLT_COSTUME_TITLE,
  description: "Masque de Galvan en métal patiné, bobines de cuivre et cœur de verre turquoise.",
  model: `${VOLT_COSTUME_PATH}costume.glb`,
  thumbnail: `${VOLT_COSTUME_PATH}preview.webp`,
  fallback: `${VOLT_COSTUME_PATH}fallback.png`,
  appearanceMode: "full-body", acquisitionMode: "boss-reward",
}), Object.freeze({
  id: MEDIUM_REWARD_IDS["frost-bastion"].costumeId, title: FROST_COSTUME_TITLE, label: FROST_COSTUME_TITLE,
  description: "Capuche d’ours blanc, épaulières de glace cerclées d’or et étoile polaire sur le plastron.",
  model: `${FROST_COSTUME_PATH}costume.glb`,
  thumbnail: `${FROST_COSTUME_PATH}preview.webp`,
  fallback: `${FROST_COSTUME_PATH}fallback.png`,
  appearanceMode: "clothes", hideHair: true, coversHands: true, acquisitionMode: "boss-reward",
}), Object.freeze({
  id: MEDIUM_REWARD_IDS["sylvan-heart"].costumeId, title: SYLVAN_COSTUME_TITLE, label: SYLVAN_COSTUME_TITLE,
  description: "Écorce sculptée, ramures feuillues et fleurs roses autour du cœur d’ambre de Sylvar.",
  model: `${SYLVAN_COSTUME_PATH}costume.glb`,
  thumbnail: `${SYLVAN_COSTUME_PATH}preview.webp`,
  fallback: `${SYLVAN_COSTUME_PATH}fallback.png`,
  appearanceMode: "clothes", hideHair: true, coversHands: true, acquisitionMode: "boss-reward",
})]);
const TWITCH_ID_FIELDS = Object.freeze(["twitch_id", "twitchId", "twitchUserId", "user_id"]);

function normalizeCostumeId(id) { return id === LEGACY_COMMUNITY_PACK.costumeId ? COMMUNITY_BUS_DRIVER_COSTUME_ID : id; }
function getCostume(id) { return COSTUMES.find(costume => costume.id === normalizeCostumeId(id)) || null; }
function getCostumeAppearanceMode(id) { return getCostume(id)?.appearanceMode || "full-body"; }
function costumeEventState(now = Date.now(), costumeId = HALLOWEEN_COSTUME_ID) {
  const at = Number(now);
  const event = getSeasonalEventById(costumeId);
  if (!event || !Number.isFinite(at) || at >= event.endsAtMs) return "closed";
  return at < event.startsAtMs ? "upcoming" : "open";
}
function isCostumePresenceEligible(id, observedAtMs) {
  const event = getSeasonalEventById(id);
  return Boolean(event && [HALLOWEEN_COSTUME_ID, NOEL_COSTUME_ID].includes(id) && Number.isSafeInteger(observedAtMs)
    && observedAtMs >= event.startsAtMs && observedAtMs < event.endsAtMs);
}
function costumeGrantId(twitchUserId, id) {
  const userId = String(twitchUserId || "");
  if (!/^\d{1,25}$/.test(userId) || !getCostume(id)) {
    throw Object.assign(new Error("guardian_costume_grant_invalid"), { code: "guardian_costume_grant_invalid", status: 400 });
  }
  // Receipt identity is never canonicalized: historical records stay readable
  // at their original immutable key.
  return `${userId}_${id}`;
}
function ownsCostume(profile = {}, id) {
  if (id === BASE_COSTUME) return true;
  if (!getCostume(id)) return false;
  if (bossRewardType(id) === "costume") return hasBossReward(profile, id);
  const linkedIds = TWITCH_ID_FIELDS.map(field => profile?.[field]).filter(value => value != null && value !== "").map(String);
  const canonical = normalizeCostumeId(id);
  const candidates = canonical === COMMUNITY_BUS_DRIVER_COSTUME_ID ? [canonical, LEGACY_COMMUNITY_PACK.costumeId] : [canonical];
  return candidates.some(candidate => {
    const owned = profile?.guardianCosmetics?.costumes?.owned?.[candidate];
    if (owned?.costumeId !== candidate || !/^\d{1,25}$/.test(String(owned?.twitchUserId || ""))) return false;
    if (isCommunityPackCosmeticId(candidate) && !normalizeCommunityPackGrant(owned)) return false;
    if (candidate === NOEL_COSTUME_ID && !normalizeNoelPackGrant(owned)) return false;
    return linkedIds.length > 0 && linkedIds.every(value => value === String(owned.twitchUserId));
  });
}

module.exports = { HALLOWEEN_COSTUME_ID, NOEL_COSTUME_ID, COMMUNITY_ASTRAL_COSTUME_ID, COMMUNITY_BUS_DRIVER_COSTUME_ID,
  QUEEN_COSTUME_TITLE, VOLT_COSTUME_TITLE, FROST_COSTUME_TITLE, SYLVAN_COSTUME_TITLE, BASE_COSTUME, COSTUMES, COSTUME_TIMEZONE,
  HALLOWEEN_EVENT_START_MS, HALLOWEEN_EVENT_END_MS, TWITCH_ID_FIELDS,
  normalizeCostumeId, getCostume, getCostumeAppearanceMode, costumeEventState, isCostumePresenceEligible, ownsCostume, costumeGrantId };
