"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setImmediate } = require("node:timers/promises");
const axios = require("axios");
const { createPlanningCoverResolver } = require("../script/weeklyPlanningCovers");

const cdn = "https://static-cdn.jtvnw.net/ttv-boxart/";
const image = Buffer.from("test image");
const category = (name, url = cdn + "123-52x72.jpg") => ({ name, box_art_url: url });
const response = (...items) => ({ data: { data: items } });

test("resolves exact Twitch categories, retains all title variants and caches covers", async () => {
  const queries = [];
  const downloads = [];
  const resolve = createPlanningCoverResolver({
    helix: async ({ url, params }) => {
      assert.equal(url, "https://api.twitch.tv/helix/search/categories");
      queries.push(params.query);
      return params.query === "Moon sweepers"
        ? response(category("MoonSweepers", cdn + "195574289_IGDB-{width}x{height}.jpg"))
        : response(category("Rocket League Sideswipe"), category("Rocket League"));
    },
    download: async (url) => {
      downloads.push(url);
      return image;
    },
  });
  const titles = ["Rocket league", "Moon sweepers", "Rocket league", "RÓCKET-LEAGUE"];
  const covers = await resolve(titles);
  assert.equal(covers.size, 3);
  for (const title of titles) assert.equal(covers.get(title), image);
  assert.equal((await resolve(["rocket league"])).get("rocket league"), image);
  assert.deepEqual(queries.sort(), ["Moon sweepers", "Rocket league"]);
  assert.deepEqual(downloads.sort(), [cdn + "123-285x380.jpg", cdn + "195574289_IGDB-285x380.jpg"]);
});

test("keeps the IGDB suffix, refuses redirects and verifies CDN response types", async (t) => {
  const requests = [];
  t.mock.method(axios, "get", async (url, options) => {
    requests.push({ url, options });
    const status = url.includes("redirect") ? 302 : 200;
    const type = url.includes("html") ? "text/html" : "image/jpeg";
    return { status, headers: { "content-type": type }, data: image };
  });
  const resolve = createPlanningCoverResolver({
    helix: async ({ params: { query } }) => {
      const id = query === "Moon sweepers" ? "195574289_IGDB" : query;
      return response(category(query, cdn + id + "-52x72.jpg"));
    },
  });
  const result = await resolve(["Moon sweepers", "redirect", "html"]);
  assert.deepEqual([...result.keys()], ["Moon sweepers"]);
  assert.equal(requests.length, 3);
  assert.ok(requests.some(({ url }) => url === cdn + "195574289_IGDB-285x380.jpg"));
  for (const { options } of requests) {
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.maxContentLength, 256 * 1024);
  }
});

test("does not download ambiguous, approximate, off-CDN or insecure matches", async () => {
  const matches = {
    Chat: [category("Chat Quest")],
    Alpha: [category("Alpha"), category("AL-PHA")],
    Bad: [category("Bad", "https://static-cdn.jtvnw.net.example.org/ttv-boxart/a.jpg")],
    Wrong: [category("Wrong", "https://static-cdn.jtvnw.net/other/a.jpg")],
    Insecure: [category("Insecure", "http://static-cdn.jtvnw.net/ttv-boxart/a.jpg")],
    Empty: [],
  };
  let downloads = 0;
  const resolve = createPlanningCoverResolver({
    helix: async ({ params }) => response(...matches[params.query]),
    download: async () => { downloads += 1; return image; },
  });
  assert.equal((await resolve(Object.keys(matches))).size, 0);
  assert.equal(downloads, 0);
  assert.equal((await createPlanningCoverResolver()(["Game"])).size, 0);
});

test("isolates network failures, empty and oversized files without caching errors", async () => {
  let fail = true;
  const resolve = createPlanningCoverResolver({
    helix: async ({ params: { query } }) => {
      if (query === "Failed" && fail) throw new Error("unavailable");
      return response(category(query, cdn + query + ".jpg"));
    },
    download: async (url) => {
      if (url.endsWith("Bad.jpg")) throw new Error("offline");
      if (url.endsWith("Empty.jpg")) return Buffer.alloc(0);
      if (url.endsWith("Large.jpg")) return Buffer.alloc(256 * 1024 + 1);
      return image;
    },
  });
  const result = await resolve(["Good", "Failed", "Bad", "Empty", "Large"]);
  assert.deepEqual([...result.keys()], ["Good"]);
  fail = false;
  assert.equal((await resolve(["Failed"])).get("Failed"), image);
});

test("limits concurrent work and returns completed covers without waiting for stuck requests", async () => {
  let release;
  const stalled = new Promise((resolve) => { release = resolve; });
  let requests = 0;
  let signal;
  const resolve = createPlanningCoverResolver({
    timeoutMs: 30,
    helix: async ({ params: { query } }) => {
      requests += 1;
      if (query !== "Good" && query !== "Slow") await stalled;
      return response(category(query, cdn + query + ".jpg"));
    },
    download: async (url, abort) => {
      if (url.endsWith("Slow.jpg")) {
        signal = abort;
        await stalled;
      }
      return image;
    },
  });
  const result = await resolve(["Good", "Slow", "A", "B", "C", "D", "E"]);
  assert.equal(signal.aborted, true);
  assert.equal(requests, 5);
  assert.deepEqual([...result.keys()], ["Good"]);
  release();
  await setImmediate();
  assert.equal(requests, 5);
  assert.deepEqual([...result.keys()], ["Good"]);
});
