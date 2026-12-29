"use strict";

const crypto = require("node:crypto");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} = require("discord.js");
const { createPlanningCoverResolver } = require("./weeklyPlanningCovers");
const { renderPlanningPoster } = require("./weeklyPlanningPoster");

const WEEKLY_PLANNING_DOC_PATH = Object.freeze({
  collection: "weekly_planning",
  id: "current",
});
const WEEKLY_PLANNING_ANNOUNCEMENTS_COLLECTION =
  "weekly_planning_announcements";
const WEEKLY_PLANNING_DEFAULT_TIMEZONE = "Europe/Brussels";
const WEEKLY_PLANNING_MAX_SLOTS_PER_DAY = 8;
const WEEKLY_PLANNING_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const WEEKLY_PLANNING_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PLANNING_BUTTON_PREFIX = "weekly_planning";

const WEEKLY_PLANNING_DAY_ORDER = Object.freeze([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);

const WEEKLY_PLANNING_DAY_LABELS_FR = Object.freeze({
  monday: "Lundi",
  tuesday: "Mardi",
  wednesday: "Mercredi",
  thursday: "Jeudi",
  friday: "Vendredi",
  saturday: "Samedi",
  sunday: "Dimanche",
});

function trimText(value) {
  return String(value ?? "").trim();
}

function sanitizeDiscordText(value, fallback = "") {
  return trimText(value || fallback).replace(/@/g, "@\u200b");
}

function truncateText(value, maxLength) {
  const text = String(value || "");
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

function addUtcDays(date, days) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

function dayKeyInTimezone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  let year = "0000";
  let month = "00";
  let day = "00";

  for (const part of parts) {
    if (part.type === "year") year = part.value;
    if (part.type === "month") month = part.value;
    if (part.type === "day") day = part.value;
  }

  return `${year}-${month}-${day}`;
}

function formatDateLabel(date, timeZone) {
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

function formatWeekTitle(startKey, endKey) {
  const format = (key, options) => new Date(key).toLocaleDateString("fr-FR", {
    timeZone: "UTC", day: "numeric", ...options,
  });
  const sameYear = startKey.slice(0, 4) === endKey.slice(0, 4);
  const sameMonth = startKey.slice(0, 7) === endKey.slice(0, 7);
  const start = format(startKey, {
    month: sameMonth ? undefined : "long",
    year: sameYear ? undefined : "numeric",
  });
  return `Du ${start} au ${format(endKey, { month: "long", year: "numeric" })}`;
}

function getPlanningWeekRange(timeZone, now = new Date()) {
  const safeTimeZone = trimText(timeZone) || WEEKLY_PLANNING_DEFAULT_TIMEZONE;
  // Shift civil dates, not instants, so a change of UTC offset never moves a day.
  const today = new Date(dayKeyInTimezone(now, safeTimeZone));
  const startDate = addUtcDays(today, -((today.getUTCDay() + 6) % 7));
  const endDate = addUtcDays(startDate, 6);
  const startKey = startDate.toISOString().slice(0, 10);
  const endKey = endDate.toISOString().slice(0, 10);

  return {
    startDate,
    endDate,
    startKey,
    endKey,
    weekKey: `${startKey}_${endKey}`,
    startLabel: formatDateLabel(startDate, "UTC"),
    endLabel: formatDateLabel(endDate, "UTC"),
  };
}

function createWeeklyPlanningDaysTemplate() {
  return WEEKLY_PLANNING_DAY_ORDER.reduce((acc, dayKey) => {
    acc[dayKey] = [];
    return acc;
  }, {});
}

function isValidPlanningTime(value) {
  return WEEKLY_PLANNING_TIME_RE.test(trimText(value));
}

function normalizePlanningDate(value) {
  const raw = trimText(value);
  if (!raw || !WEEKLY_PLANNING_DATE_RE.test(raw)) return null;
  const [year, month, day] = raw.split("-").map((part) => Number(part));
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return raw;
}

function isPlanningDateInRange(value, range) {
  const dateKey = normalizePlanningDate(value);
  return Boolean(
    dateKey &&
      range?.startKey &&
      range?.endKey &&
      dateKey >= range.startKey &&
      dateKey <= range.endKey,
  );
}

function planningTimeToMinutes(value) {
  const raw = trimText(value);
  if (!isValidPlanningTime(raw)) return Number.POSITIVE_INFINITY;
  const [hours, minutes] = raw.split(":").map((part) => Number(part));
  return hours * 60 + minutes;
}

function formatPlanningSlotTime({ startTime, endTime }) {
  return [startTime, endTime].filter(Boolean).join("–").replaceAll(":", "h");
}

function normalizePlanningSlot(slot = {}) {
  if (!slot || typeof slot !== "object") return null;

  const startTime = trimText(slot.startTime || slot.time);
  const endTime = trimText(slot.endTime);
  const title = sanitizeDiscordText(slot.title);
  const note = sanitizeDiscordText(slot.note);

  if (!isValidPlanningTime(startTime)) return null;
  if (endTime && !isValidPlanningTime(endTime)) return null;
  if (
    endTime &&
    planningTimeToMinutes(endTime) <= planningTimeToMinutes(startTime)
  ) {
    return null;
  }
  if (!title) return null;

  const payload = { startTime, title };
  if (endTime) payload.endTime = endTime;
  if (note) payload.note = note;
  return payload;
}

function sortPlanningSlotsByTime(a, b) {
  return planningTimeToMinutes(a?.startTime || a?.time) -
    planningTimeToMinutes(b?.startTime || b?.time);
}

function normalizeWeeklyPlanning(raw = {}) {
  const timezone =
    trimText(raw?.timezone) || WEEKLY_PLANNING_DEFAULT_TIMEZONE;
  const inputDays = raw?.days && typeof raw.days === "object" ? raw.days : {};
  const days = createWeeklyPlanningDaysTemplate();

  WEEKLY_PLANNING_DAY_ORDER.forEach((dayKey) => {
    const slots = Array.isArray(inputDays?.[dayKey]) ? inputDays[dayKey] : [];
    days[dayKey] = slots
      .map((slot) => normalizePlanningSlot(slot))
      .filter(Boolean)
      .sort(sortPlanningSlotsByTime)
      .slice(0, WEEKLY_PLANNING_MAX_SLOTS_PER_DAY);
  });

  return {
    timezone,
    days,
    monthlyDrawDate: normalizePlanningDate(raw?.monthlyDrawDate),
    updatedAt: raw?.updatedAt ?? null,
  };
}

function hashWeeklyPlanning(planning) {
  const stable = {
    timezone: planning?.timezone || WEEKLY_PLANNING_DEFAULT_TIMEZONE,
    days: planning?.days || createWeeklyPlanningDaysTemplate(),
    monthlyDrawDate: planning?.monthlyDrawDate || null,
  };
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(stable))
    .digest("hex")
    .slice(0, 16);
}

function scheduleText(days, drawLabel, hasLive) {
  // Keep the entire week, including every time, within one Discord description.
  // Limit notes first, then titles, only when the full text doesn't fit.
  const text = (value, limit) => truncateText(value.replace(/\s+/g, " "), limit)
    .replace(/[\\*_`~|<>[\]]/g, "\\$&");
  for (const [titleLimit, noteLimit] of [[512, 512], [160, 80], [64, 0], [16, 0]]) {
    const lines = hasLive ? [] : ["Aucun stream prévu cette semaine.", ""];
    for (const { name, date, slots } of days) {
      const day = `**${name} ${date}**`;
      if (!slots.length) lines.push(`🌙 ${day} · Repos`);
      slots.forEach((slot, index) => {
        const prefix = index ? "\u3000↳" : `🎮 ${day} ·`;
        lines.push(`${prefix} ${text(slot.title, titleLimit)}  \`${slot.time}\``);
        if (noteLimit && slot.note) lines.push(`-# ${text(slot.note, noteLimit)}`);
      });
    }
    if (drawLabel) lines.push("", "🎁 **Tirage mensuel**", `${drawLabel} à 19h00`);
    lines.push("", "[Rejoindre le live Twitch](https://www.twitch.tv/erwayr)  ·  " +
      "[Consulter le planning](https://erwayr.online/#planning-mobile)");
    const description = lines.join("\n");
    if (description.length <= 4096) return description;
  }
}

function buildPlanningDraft(rawPlanning, { now = new Date(), timeZone } = {}) {
  const planning = normalizeWeeklyPlanning(rawPlanning || {});
  const range = getPlanningWeekRange(trimText(timeZone) || planning.timezone, now);
  const title = formatWeekTitle(range.startKey, range.endKey);
  const days = WEEKLY_PLANNING_DAY_ORDER.map((key, index) => ({
    name: WEEKLY_PLANNING_DAY_LABELS_FR[key],
    date: addUtcDays(range.startDate, index).toISOString().slice(8, 10),
    slots: planning.days[key].map((slot) => ({ ...slot, time: formatPlanningSlotTime(slot) })),
  }));
  const hasLive = days.some((day) => day.slots.length);
  const drawLabel = isPlanningDateInRange(planning.monthlyDrawDate, range)
    ? new Date(planning.monthlyDrawDate).toLocaleDateString("fr-FR", {
        timeZone: "UTC", weekday: "long", day: "numeric", month: "long",
      })
    : "";
  const description = scheduleText(days, drawLabel, hasLive);
  return {
    planning,
    range,
    weekKey: range.weekKey,
    planningHash: hashWeeklyPlanning(planning),
    title,
    days,
    hasLive,
    drawLabel,
    description,
    content: `${title}\n\n${description}`,
  };
}

function buildPlanningButtonCustomId(action, weekKey, planningHash) {
  return [
    PLANNING_BUTTON_PREFIX,
    action,
    String(weekKey || ""),
    String(planningHash || ""),
  ].join(":");
}

function parsePlanningButtonCustomId(customId) {
  const parts = String(customId || "").split(":");
  if (parts.length !== 4 || parts[0] !== PLANNING_BUTTON_PREFIX) return null;
  const action = parts[1];
  if (action !== "approve" && action !== "reject") return null;
  return {
    action,
    weekKey: parts[2],
    planningHash: parts[3],
  };
}

function buildPlanningActionRow(draft, { disabled = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(
        buildPlanningButtonCustomId(
          "approve",
          draft.weekKey,
          draft.planningHash,
        ),
      )
      .setLabel("Valider")
      .setStyle(ButtonStyle.Success)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(
        buildPlanningButtonCustomId(
          "reject",
          draft.weekKey,
          draft.planningHash,
        ),
      )
      .setLabel("Refuser")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
  );
}

function planningAltText(draft) {
  const lines = [`Planning Erwayr · ${draft.title}`];
  if (draft.drawLabel) lines.push(`Tirage mensuel le ${draft.drawLabel} à 19h00`);
  for (const { name, date, slots } of draft.days) {
    const times = slots.map((slot) => `${slot.time} ${slot.title}`);
    lines.push(`${name} ${date} · ${times.join(", ") || "Repos"}`);
  }
  return truncateText(lines.join("\n"), 1024);
}

function buildPlanningMessagePayload(
  draft,
  { test = false, review = false, disabled = false, poster } = {},
) {
  const greeting = draft.hasLive
    ? "⚔️ **Salut les Loulous !**\nRetrouvez-moi cette semaine pour de nouvelles aventures !"
    : "🌙 **Salut les Loulous !**\nCette semaine , Votre streamer fait une pause";
  const notice = test
    ? "**TEST - non publié** 🧪\n\n"
    : review
      ? "**Brouillon du planning** · Valide pour publier ou refuse pour le modifier sur le site.\n\n"
      : "";
  const embed = new EmbedBuilder().setColor(0xe4b765);
  const payload = {
    content: notice + greeting,
    embeds: [embed],
    components: review ? [buildPlanningActionRow(draft, { disabled })] : [],
    allowedMentions: { parse: [] },
  };
  if (poster) {
    const name = `planning-${draft.range.startKey}.png`;
    payload.files = [{
      attachment: poster,
      name,
      description: planningAltText(draft),
    }];
    embed.setImage(`attachment://${name}`);
  } else {
    embed.setTitle(draft.title).setDescription(draft.description);
  }
  return payload;
}

function normalizeApproverIds(value) {
  const source = Array.isArray(value) ? value.join(",") : String(value || "");
  return new Set(
    source
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

function isPlanningApprover(member, userId, config = {}) {
  const approverIds = normalizeApproverIds(
    config?.planning?.approverUserIds || process.env.PLANNING_APPROVER_USER_IDS,
  );
  if (userId && approverIds.has(String(userId))) return true;
  return Boolean(member?.permissions?.has?.("ManageGuild"));
}

function fieldDelete(admin) {
  return admin?.firestore?.FieldValue?.delete
    ? admin.firestore.FieldValue.delete()
    : undefined;
}

function serverTimestamp(admin) {
  return admin?.firestore?.FieldValue?.serverTimestamp
    ? admin.firestore.FieldValue.serverTimestamp()
    : new Date();
}

function createError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function createWeeklyPlanningPublisher({
  db,
  admin,
  client,
  config,
  helix,
  renderPoster = renderPlanningPoster,
  defaultReviewChannelId,
  defaultPublicChannelId,
  timeZone,
}) {
  if (!db || !client) {
    throw new Error("createWeeklyPlanningPublisher: missing db/client");
  }

  const reviewChannelId =
    defaultReviewChannelId ||
    config?.planning?.reviewChannelId ||
    config?.discord?.logChannelId;
  const publicChannelId =
    defaultPublicChannelId ||
    config?.planning?.publicChannelId ||
    config?.discord?.announcementChannelId;
  const safeTimeZone =
    trimText(timeZone) || trimText(config?.timezone) || WEEKLY_PLANNING_DEFAULT_TIMEZONE;

  const stateDoc = (weekKey) =>
    db.collection(WEEKLY_PLANNING_ANNOUNCEMENTS_COLLECTION).doc(weekKey);
  const resolveCovers = createPlanningCoverResolver({ helix });

  async function sendPlanning(channel, draft, options = {}) {
    let poster;
    try {
      const titles = draft.days.flatMap((day) => day.slots.map((slot) => slot.title));
      const covers = await resolveCovers(titles);
      poster = await renderPoster(draft, covers);
    } catch (error) {
      console.warn("[weekly-planning] affiche indisponible", error?.message);
    }

    try {
      return await channel.send(buildPlanningMessagePayload(draft, { ...options, poster }));
    } catch (error) {
      // Only retry a definitive size/permission rejection, never an uncertain send.
      const refused = [40005, 50013].includes(error?.code) || error?.status === 413;
      if (!poster || !refused) throw error;
      console.warn("[weekly-planning] pièce jointe refusée, envoi du texte seul");
      return channel.send(buildPlanningMessagePayload(draft, options));
    }
  }

  async function loadCurrentDraft({ now = new Date() } = {}) {
    const snap = await db
      .collection(WEEKLY_PLANNING_DOC_PATH.collection)
      .doc(WEEKLY_PLANNING_DOC_PATH.id)
      .get();
    const raw = snap.exists ? snap.data() : {};
    return buildPlanningDraft(raw || {}, {
      now,
      timeZone: safeTimeZone,
    });
  }

  async function fetchTextChannel(channelId) {
    if (!channelId) throw createError("Canal Discord manquant.", "MISSING_CHANNEL");
    const channel = await client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased?.()) {
      throw createError(`Canal Discord invalide: ${channelId}`, "INVALID_CHANNEL");
    }
    return channel;
  }

  async function sendPlanningTest({ channelId = reviewChannelId, now = new Date() } = {}) {
    const draft = await loadCurrentDraft({ now });
    const channel = await fetchTextChannel(channelId);
    const message = await sendPlanning(channel, draft, { test: true });
    return { draft, message };
  }

  // Rendering can overlap a second manual request or the Monday job.
  const activePreviews = new Set();
  async function createPlanningPreview({
    channelId = reviewChannelId,
    requestedBy = null,
    source = "manual",
    now = new Date(),
  } = {}) {
    const draft = await loadCurrentDraft({ now });
    if (activePreviews.has(draft.weekKey)) {
      return { draft, skipped: true, reason: "processing" };
    }
    activePreviews.add(draft.weekKey);
    try {
      return await sendPreview(draft, channelId, requestedBy, source);
    } finally {
      activePreviews.delete(draft.weekKey);
    }
  }

  async function sendPreview(draft, channelId, requestedBy, source) {
    const docRef = stateDoc(draft.weekKey);
    const existingSnap = await docRef.get();
    if (existingSnap.exists) {
      const existing = existingSnap.data() || {};
      const status = String(existing.status || "");
      if (
        existing.planningHash === draft.planningHash &&
        (status === "pending" || status === "processing" || status === "sent")
      ) {
        return { draft, skipped: true, reason: status };
      }
    }

    const channel = await fetchTextChannel(channelId);
    const message = await sendPlanning(channel, draft, { review: true });

    await docRef.set(
      {
        status: "pending",
        planningHash: draft.planningHash,
        content: draft.content,
        rangeStart: draft.range.startKey,
        rangeEnd: draft.range.endKey,
        previewChannelId: channelId,
        previewMessageId: message?.id || null,
        previewMessageUrl: message?.url || null,
        publicChannelId,
        requestedBy: requestedBy || null,
        source,
        error: fieldDelete(admin),
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      },
      { merge: true },
    );

    return { draft, message, skipped: false };
  }

  async function schedulePlanningPreview() {
    return createPlanningPreview({
      channelId: reviewChannelId,
      source: "cron",
    });
  }

  async function approvePlanning({
    weekKey,
    planningHash,
    approvedBy,
    now = new Date(),
  }) {
    const draft = await loadCurrentDraft({ now });
    if (draft.weekKey !== weekKey || draft.planningHash !== planningHash) {
      throw createError(
        "Ce brouillon n'est plus à jour. Regénère un preview du planning.",
        "STALE_PLANNING",
      );
    }

    const docRef = stateDoc(weekKey);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        throw createError("Brouillon planning introuvable.", "MISSING_DRAFT");
      }
      const data = snap.data() || {};
      if (data.planningHash !== planningHash) {
        throw createError("Hash planning invalide.", "STALE_PLANNING");
      }
      if (String(data.status || "") !== "pending") {
        throw createError(
          `Brouillon déjà traité (${data.status || "unknown"}).`,
          "DRAFT_NOT_PENDING",
        );
      }
      tx.update(docRef, {
        status: "processing",
        approvedBy: approvedBy || null,
        approvedAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
        error: fieldDelete(admin),
      });
    });

    try {
      const channel = await fetchTextChannel(publicChannelId);
      const message = await sendPlanning(channel, draft);
      await docRef.update({
        status: "sent",
        publicChannelId,
        publicMessageId: message?.id || null,
        publicMessageUrl: message?.url || null,
        sentAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
        error: fieldDelete(admin),
      });
      return { draft, message };
    } catch (err) {
      await docRef.update({
        status: "error",
        error: truncateText(err?.stack || err?.message || err, 1500),
        updatedAt: serverTimestamp(admin),
      });
      throw err;
    }
  }

  async function rejectPlanning({ weekKey, planningHash, rejectedBy }) {
    const docRef = stateDoc(weekKey);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        throw createError("Brouillon planning introuvable.", "MISSING_DRAFT");
      }
      const data = snap.data() || {};
      if (data.planningHash !== planningHash) {
        throw createError("Hash planning invalide.", "STALE_PLANNING");
      }
      if (String(data.status || "") !== "pending") {
        throw createError(
          `Brouillon déjà traité (${data.status || "unknown"}).`,
          "DRAFT_NOT_PENDING",
        );
      }
      tx.update(docRef, {
        status: "rejected",
        rejectedBy: rejectedBy || null,
        rejectedAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      });
    });
    return { weekKey, planningHash };
  }

  return {
    loadCurrentDraft,
    sendPlanningTest,
    createPlanningPreview,
    schedulePlanningPreview,
    approvePlanning,
    rejectPlanning,
  };
}

module.exports = {
  WEEKLY_PLANNING_ANNOUNCEMENTS_COLLECTION,
  buildPlanningDraft,
  buildPlanningMessagePayload,
  createWeeklyPlanningPublisher,
  getPlanningWeekRange,
  hashWeeklyPlanning,
  isPlanningApprover,
  normalizeWeeklyPlanning,
  parsePlanningButtonCustomId,
};
