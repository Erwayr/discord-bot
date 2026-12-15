"use strict";

const axios = require("axios");

const MAX_COVER_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 64;
const PARALLEL_LOOKUPS = 4;

function categoryKey(title) {
  return String(title || "")
    .normalize("NFD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function coverUrl(categories, key) {
  // Helix search also returns related games and approximate matches.
  const matches = categories.filter((game) => categoryKey(game?.name) === key);
  if (matches.length !== 1 || !matches[0].box_art_url) return null;

  // Keep the entire game identifier, including Twitch's optional _IGDB suffix.
  const url = new URL(matches[0].box_art_url.replace("{width}x{height}", "285x380"));
  if (
    url.origin !== "https://static-cdn.jtvnw.net" ||
    url.username ||
    url.password ||
    !url.pathname.startsWith("/ttv-boxart/")
  ) return null;

  // Search can return a fixed thumbnail instead of the usual size template.
  url.pathname = url.pathname.replace(/-52x72(?=\.[a-z]+$)/i, "-285x380");
  return url.href;
}

async function downloadCover(url, signal) {
  const { data, headers, status } = await axios.get(url, {
    responseType: "arraybuffer",
    maxRedirects: 0,
    maxContentLength: MAX_COVER_BYTES,
    signal,
  });
  return status === 200 && /^image\/(?:jpeg|png|webp)\b/i.test(headers["content-type"])
    ? data
    : null;
}

function createPlanningCoverResolver({ helix, download = downloadCover, timeoutMs = 3500 } = {}) {
  const cache = new Map();

  return async function resolveCovers(titles) {
    const covers = new Map();
    if (typeof helix !== "function") return covers;
    const jobs = new Map();
    for (const title of titles) {
      const key = categoryKey(title);
      if (!key) continue;
      const hit = cache.get(key);
      if (hit && hit.expires > Date.now()) {
        if (hit.data) covers.set(title, hit.data);
        continue;
      }
      if (!jobs.has(key)) jobs.set(key, new Set());
      jobs.get(key).add(title);
    }
    if (!jobs.size) return covers;

    const controller = new AbortController();
    const { signal } = controller;
    const queue = jobs.entries();
    async function worker() {
      for (const [key, variants] of queue) {
        if (signal.aborted) return;
        try {
          const query = variants.values().next().value.trim();
          const response = await helix({
            url: "https://api.twitch.tv/helix/search/categories",
            params: { query, first: 20 },
          });
          if (signal.aborted) return;
          const url = coverUrl(response.data.data, key);
          const data = url ? await download(url, signal) : null;
          if (signal.aborted) return;
          if (url) {
            if (!Buffer.isBuffer(data) || !data.length || data.length > MAX_COVER_BYTES) continue;
            for (const title of variants) covers.set(title, data);
          }
          cache.delete(key);
          if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
          const ttl = data ? 24 * 60 * 60 * 1000 : 10 * 60 * 1000;
          cache.set(key, { data, expires: Date.now() + ttl });
        } catch {
          // A failed request leaves the Guardian crest in place and can be retried.
        }
      }
    }

    // The shared Helix helper has its own longer timeout. Keep completed covers
    // and ignore late responses after the deadline for the entire poster.
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve();
      }, timeoutMs);
    });
    const workers = Array.from({ length: Math.min(PARALLEL_LOOKUPS, jobs.size) }, worker);
    await Promise.race([Promise.all(workers), deadline]);
    clearTimeout(timer);
    return covers;
  };
}

module.exports = { createPlanningCoverResolver };
