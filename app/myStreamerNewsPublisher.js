"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { ChannelType, PermissionFlagsBits, escapeMarkdown } = require("discord.js");

const COLLECTION = "mystreamer_releases";
const SITE = "https://erwayr.online";
const LEASE_MS = 5 * 60_000;
const HISTORY_MARGIN_MS = 30_000;
const HISTORY_PAGE_SIZE = 100;
const MAX_HISTORY_PAGES = 10;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const VERSION = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const SNOWFLAKE = /^\d{17,20}$/;

function releaseUrl(version) {
  return `${SITE}/extension-config.html?section=news&version=${version}`;
}

async function releaseAttachment(image, version, fetchImpl) {
  const url = new URL(image.url, SITE);
  const path = `/images/mystreamer-news/${version}/`;
  const filename = url.pathname.slice(path.length);
  const alt = image.alt?.fr?.trim();
  if (
    url.origin !== SITE || url.username || url.password || url.search || url.hash ||
    !url.pathname.startsWith(path) || !/^[a-z0-9][a-z0-9-]*\.webp$/.test(filename) ||
    !alt || alt.length > 1024
  ) {
    throw new Error("invalid_release_image");
  }

  const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (
    !response.ok || response.headers.get("content-type")?.split(";")[0].trim() !== "image/webp" ||
    Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES || !response.body
  ) {
    await response.body?.cancel();
    throw new Error("unavailable_release_image");
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > MAX_IMAGE_BYTES) throw new Error("release_image_too_large");
    chunks.push(chunk);
  }
  const attachment = Buffer.concat(chunks, length);
  if (
    length < 20 || attachment.toString("ascii", 0, 4) !== "RIFF" ||
    attachment.readUInt32LE(4) + 8 !== length || attachment.toString("ascii", 8, 12) !== "WEBP" ||
    !["VP8 ", "VP8L", "VP8X"].includes(attachment.toString("ascii", 12, 16))
  ) {
    throw new Error("invalid_release_image_data");
  }
  return { attachment, name: `mystreamer-${version}.webp`, description: alt };
}

async function buildAnnouncement(release, channelId, fetchImpl) {
  const { version, features } = release;
  const description = features.slice(0, 6).map((feature) => {
    const { title, summary } = feature.translations.fr;
    const text = summary.trim();
    const excerpt = text.length <= 220 ? text : text.slice(0, 217).replace(/\s+\S*$/, "") + "…";
    return `**${escapeMarkdown(title.trim().slice(0, 80))}**\n${escapeMarkdown(excerpt)}`;
  }).join("\n\n");
  const embed = { title: `MyStreamer · Version ${version}`, description, color: 0x9146FF };
  const payload = {
    content: `Voir les nouveautés dans MyStreamer <${releaseUrl(version)}>`,
    embeds: [embed],
    allowedMentions: { parse: [] },
    nonce: createHash("sha256").update(`mystreamer:${channelId}:${version}`).digest("hex").slice(0, 24),
    enforceNonce: true,
  };
  const image = features.find((feature) => feature.image)?.image;
  if (image) {
    const attachment = await releaseAttachment(image, version, fetchImpl);
    embed.image = { url: `attachment://${attachment.name}` };
    payload.files = [attachment];
  }
  return payload;
}

async function findExistingMessage(channel, botId, version, firstAttemptAtMs) {
  const earliest = firstAttemptAtMs - HISTORY_MARGIN_MS;
  const marker = `<${releaseUrl(version)}>`;
  let before;
  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const messages = await channel.messages.fetch({ limit: HISTORY_PAGE_SIZE, before, cache: false });
    const delivered = messages.find((message) => message.author.id === botId && message.content.includes(marker));
    if (delivered) return delivered;

    // Discord returns channel history from newest to oldest.
    const oldest = messages.last();
    if (messages.size < HISTORY_PAGE_SIZE || oldest.createdTimestamp <= earliest) return null;
    before = oldest.id;
  }
  throw new Error("incomplete_announcement_history");
}

function createMyStreamerNewsPublisher({ db, client, channelId, guildId, fetchImpl = fetch, now = Date.now, logger = console }) {
  let currentDrain;

  async function getChannel() {
    if (!SNOWFLAKE.test(channelId) || !SNOWFLAKE.test(guildId)) throw new Error("invalid_announcement_destination");
    const channel = await client.channels.fetch(channelId, { force: true });
    if (
      channel?.id !== channelId || channel.guildId !== guildId ||
      ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)
    ) {
      throw new Error("invalid_announcement_destination");
    }
    const member = await channel.guild.members.fetchMe();
    if (!channel.permissionsFor(member)?.has([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.EmbedLinks,
    ])) {
      throw new Error("missing_announcement_permissions");
    }
    return { channel, member };
  }

  async function claim(ref, leaseId) {
    return db.runTransaction(async (transaction) => {
      const release = (await transaction.get(ref)).data();
      const delivery = release?.discord;
      const currentTime = now();
      if (
        release?.state !== "published" || delivery?.status !== "pending" || delivery.leaseUntilMs > currentTime ||
        release.version !== ref.id || !VERSION.test(release.version) ||
        !Number.isFinite(Date.parse(release.confirmedAt)) || !Number.isFinite(Date.parse(release.readyAt)) ||
        !Array.isArray(release.features) || !release.features.length
      ) return null;
      if (delivery.channelId && delivery.channelId !== channelId) throw new Error("announcement_channel_changed");
      transaction.update(ref, { discord: { ...delivery, leaseId, leaseUntilMs: currentTime + LEASE_MS } });
      return release;
    });
  }

  async function updateDelivery(ref, leaseId, change) {
    return db.runTransaction(async (transaction) => {
      const delivery = (await transaction.get(ref)).data()?.discord;
      if (delivery?.status !== "pending" || delivery.leaseId !== leaseId || delivery.leaseUntilMs <= now()) return false;
      transaction.update(ref, { discord: change(delivery) });
      return true;
    });
  }

  async function publish(ref) {
    const leaseId = randomUUID();
    const release = await claim(ref, leaseId);
    if (!release) return;

    const { channel, member } = await getChannel();
    const firstAttemptAtMs = release.discord.firstAttemptAtMs;
    let message = firstAttemptAtMs ? await findExistingMessage(channel, client.user.id, release.version, firstAttemptAtMs) : null;
    if (!message) {
      const payload = await buildAnnouncement(release, channelId, fetchImpl);
      if (payload.files && !channel.permissionsFor(member)?.has(PermissionFlagsBits.AttachFiles)) {
        throw new Error("missing_announcement_image_permissions");
      }
      const attemptAt = now();
      const marked = await updateDelivery(ref, leaseId, (delivery) => ({
        ...delivery,
        channelId,
        firstAttemptAtMs: delivery.firstAttemptAtMs || attemptAt,
        leaseUntilMs: attemptAt + LEASE_MS,
      }));
      if (!marked) return;
      message = await channel.send(payload);
    }

    if (!SNOWFLAKE.test(message?.id)) throw new Error("announcement_receipt_missing");
    await updateDelivery(ref, leaseId, () => ({
      status: "sent", channelId, messageId: message.id, sentAt: new Date(message.createdTimestamp).toISOString(),
    }));
  }

  function drain() {
    if (!client.isReady()) return Promise.resolve();
    if (currentDrain) return currentDrain;
    currentDrain = (async () => {
      const { docs } = await db.collection(COLLECTION).where("discord.status", "==", "pending").get();
      for (const { ref } of docs) {
        try {
          await publish(ref);
        } catch (error) {
          logger.warn("[mystreamer-news] announcement pending", { version: ref.id, error: error?.code || error?.message });
        }
      }
    })().finally(() => { currentDrain = null; });
    return currentDrain;
  }

  return { drain };
}

module.exports = { createMyStreamerNewsPublisher };
