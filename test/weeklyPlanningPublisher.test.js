"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Client, MessagePayload } = require("discord.js");
const { renderPlanningPoster } = require("../script/weeklyPlanningPoster");

const {
  buildPlanningDraft,
  buildPlanningMessagePayload,
  createWeeklyPlanningPublisher,
  getPlanningWeekRange,
  normalizeWeeklyPlanning,
} = require("../script/weeklyPlanningPublisher");

const DELETE_SENTINEL = { __delete: true };

function clone(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}

function applyPayload(current, payload, options = {}) {
  const next = options.merge ? { ...(current || {}) } : {};
  for (const [key, value] of Object.entries(payload || {})) {
    if (value && value.__delete) {
      delete next[key];
    } else {
      next[key] = clone(value);
    }
  }
  return next;
}

class FakeSnapshot {
  constructor(ref, data) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = !!data;
    this._data = data ? clone(data) : null;
  }

  data() {
    return this._data ? clone(this._data) : undefined;
  }
}

class FakeDocRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.id = path.split("/").pop();
  }

  async get() {
    return new FakeSnapshot(this, this.db.store.get(this.path) || null);
  }

  async set(payload, options = {}) {
    this.db.store.set(
      this.path,
      applyPayload(this.db.store.get(this.path), payload, options),
    );
  }

  async update(payload) {
    const current = this.db.store.get(this.path);
    assert.ok(current, `missing fake doc ${this.path}`);
    this.db.store.set(this.path, applyPayload(current, payload, { merge: true }));
  }
}

class FakeCollectionRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
  }

  doc(id) {
    return new FakeDocRef(this.db, `${this.path}/${id}`);
  }
}

class FakeTransaction {
  constructor(db) {
    this.db = db;
  }

  async get(ref) {
    return ref.get();
  }

  update(ref, payload) {
    const current = this.db.store.get(ref.path);
    assert.ok(current, `missing fake doc ${ref.path}`);
    this.db.store.set(ref.path, applyPayload(current, payload, { merge: true }));
  }
}

class FakeDb {
  constructor(initialDocs = {}) {
    this.store = new Map(Object.entries(clone(initialDocs)));
  }

  collection(name) {
    return new FakeCollectionRef(this, name);
  }

  async runTransaction(callback) {
    return callback(new FakeTransaction(this));
  }
}

class FakeChannel {
  constructor(id) {
    this.id = id;
    this.sent = [];
  }

  isTextBased() {
    return true;
  }

  async send(payload) {
    this.sent.push(payload);
    const id = `${this.id}-${this.sent.length}`;
    return {
      id,
      url: `https://discord.test/channels/${this.id}/${id}`,
      async edit() {},
    };
  }
}

function createFakeClient(channels) {
  return {
    channels: {
      fetch: async (id) => channels[id] || null,
    },
  };
}

function createPublisher({ planning, renderPoster }) {
  const review = new FakeChannel("log");
  const publicChannel = new FakeChannel("announcements");
  const db = new FakeDb({
    "weekly_planning/current": planning,
  });
  const client = createFakeClient({
    log: review,
    announcements: publicChannel,
  });
  const admin = {
    firestore: {
      FieldValue: {
        delete: () => DELETE_SENTINEL,
        serverTimestamp: () => "SERVER_TIMESTAMP",
      },
    },
  };
  const publisher = createWeeklyPlanningPublisher({
    db,
    admin,
    client,
    renderPoster,
    config: {
      timezone: "UTC",
      discord: {
        logChannelId: "log",
        announcementChannelId: "announcements",
      },
      planning: {
        reviewChannelId: "log",
        publicChannelId: "announcements",
        approverUserIds: "",
      },
    },
  });
  return { db, review, publicChannel, publisher };
}

test("normalizes planning slots and removes invalid entries", () => {
  const planning = normalizeWeeklyPlanning({
    timezone: "UTC",
    days: {
      monday: [
        { startTime: "20:00", endTime: "22:00", title: "Live @everyone" },
        { startTime: "12:00", endTime: "11:00", title: "Invalid" },
        { startTime: "xx", title: "Invalid" },
      ],
    },
    monthlyDrawDate: "2026-05-31",
  });

  assert.equal(planning.days.monday.length, 1);
  assert.equal(planning.days.monday[0].title, "Live @\u200beveryone");
  assert.equal(planning.monthlyDrawDate, "2026-05-31");
});

test("builds current week key and formatted content", () => {
  const range = getPlanningWeekRange(
    "UTC",
    new Date("2026-05-27T10:00:00.000Z"),
  );
  assert.equal(range.weekKey, "2026-05-25_2026-05-31");

  const draft = buildPlanningDraft(
    {
      timezone: "UTC",
      days: {
        wednesday: [{ startTime: "20:00", title: "Jeu commu" }],
      },
      monthlyDrawDate: "2026-05-31",
    },
    { now: new Date("2026-05-27T10:00:00.000Z"), timeZone: "UTC" },
  );

  assert.equal(draft.weekKey, "2026-05-25_2026-05-31");
  assert.match(draft.content, /Mercredi/);
  assert.match(draft.content, /Jeu commu/);
  assert.match(draft.content, /Tirage mensuel/);
  assert.equal(draft.title, "Du 25 au 31 mai 2026");
  assert.equal(draft.days.length, 7);
  assert.equal(draft.days[2].name, "Mercredi");
  assert.equal(draft.days[2].date, "27");
  assert.match(draft.description, /🎮 \*\*Mercredi 27\*\* · Jeu commu\s+`20h00`/);
  assert.equal(draft.description.match(/Repos/g).length, 6);
  assert.match(draft.description, /dimanche 31 mai à 19h00/);
  assert.match(draft.description, /www\.twitch\.tv\/erwayr/);
  assert.match(draft.description, /erwayr\.online\/#planning-mobile/);
});

test("hides the draw date outside the published week", () => {
  const draft = buildPlanningDraft(
    {
      timezone: "UTC",
      days: {
        wednesday: [{ startTime: "20:00", title: "Jeu commu" }],
      },
      monthlyDrawDate: "2026-06-30",
    },
    { now: new Date("2026-05-27T10:00:00.000Z"), timeZone: "UTC" },
  );

  assert.equal(draft.weekKey, "2026-05-25_2026-05-31");
  assert.doesNotMatch(draft.content, /Tirage mensuel/);
});

test("test payload is marked non published and has no buttons", () => {
  const draft = buildPlanningDraft(
    { timezone: "UTC", days: {} },
    { now: new Date("2026-05-27T10:00:00.000Z"), timeZone: "UTC" },
  );
  const payload = buildPlanningMessagePayload(draft, { test: true });

  assert.match(payload.content, /TEST - non publié/);
  assert.equal(payload.components.length, 0);
  assert.match(payload.embeds[0].data.description, /Aucun stream/);
  assert.equal(payload.embeds[0].data.description.match(/Repos/g).length, 7);
  assert.doesNotMatch(payload.content, /nouvelles aventures/);
});

test("preview creation is idempotent for the same week and planning hash", async () => {
  const { db, review, publisher } = createPublisher({
    planning: {
      timezone: "UTC",
      days: {
        monday: [{ startTime: "20:00", title: "Live" }],
      },
    },
  });
  const now = new Date("2026-05-25T10:00:00.000Z");

  const first = await publisher.createPlanningPreview({ now });
  const second = await publisher.createPlanningPreview({ now });

  assert.equal(first.skipped, false);
  assert.equal(second.skipped, true);
  assert.equal(review.sent.length, 1);
  const [preview] = review.sent;
  assert.match(preview.content, /Brouillon/);
  assert.equal(preview.embeds.length, 1);
  assert.equal(preview.embeds[0].data.description, undefined);
  assert.equal(preview.components.length, 1);
  assert.deepEqual(preview.components[0].toJSON().components.map((b) => b.label), ["Valider", "Refuser"]);
  assert.match(preview.embeds[0].data.image.url, /^attachment:\/\/planning-2026-05-25\.png$/);
  assert.equal(
    db.store.get("weekly_planning_announcements/2026-05-25_2026-05-31")
      .status,
    "pending",
  );
});

test("approval publishes the preview and marks the week as sent", async () => {
  const { db, review, publicChannel, publisher } = createPublisher({
    planning: {
      timezone: "UTC",
      days: {
        monday: [{ startTime: "20:00", title: "Live" }],
      },
    },
  });
  const now = new Date("2026-05-25T10:00:00.000Z");
  const preview = await publisher.createPlanningPreview({ now });

  await publisher.approvePlanning({
    weekKey: preview.draft.weekKey,
    planningHash: preview.draft.planningHash,
    approvedBy: "42",
    now,
  });

  assert.equal(publicChannel.sent.length, 1);
  const [published] = publicChannel.sent;
  assert.deepEqual(published.components, []);
  assert.deepEqual(published.allowedMentions, { parse: [] });
  assert.doesNotMatch(published.content, /Brouillon|TEST/);
  assert.match(published.content, /Salut les Loulous/);
  assert.equal(published.embeds.length, 1);
  assert.equal(published.embeds[0].data.image.url, `attachment://${published.files[0].name}`);
  assert.equal(published.embeds[0].data.description, undefined);
  assert.equal(published.embeds[0].data.title, undefined);
  assert.doesNotMatch(published.content, /20h00|Repos|Consulter le planning/);
  assert.ok(published.files[0].attachment.equals(review.sent[0].files[0].attachment));
  await assert.rejects(() => publisher.approvePlanning({
    weekKey: preview.draft.weekKey,
    planningHash: preview.draft.planningHash,
    approvedBy: "42",
    now,
  }), /déjà traité/);
  assert.equal(publicChannel.sent.length, 1);
  assert.equal(
    db.store.get("weekly_planning_announcements/2026-05-25_2026-05-31")
      .status,
    "sent",
  );
});

test("stale approval is refused when the site planning changed", async () => {
  const { db, publisher } = createPublisher({
    planning: {
      timezone: "UTC",
      days: {
        monday: [{ startTime: "20:00", title: "Live" }],
      },
    },
  });
  const now = new Date("2026-05-25T10:00:00.000Z");
  const preview = await publisher.createPlanningPreview({ now });

  db.store.set("weekly_planning/current", {
    timezone: "UTC",
    days: {
      monday: [{ startTime: "20:00", title: "Live modifié" }],
    },
  });

  await assert.rejects(
    () =>
      publisher.approvePlanning({
        weekKey: preview.draft.weekKey,
        planningHash: preview.draft.planningHash,
        approvedBy: "42",
        now,
      }),
    /plus à jour/,
  );
});

test("keeps all seven local dates at DST and year boundaries", () => {
  for (const [iso, start, end] of [
    ["2026-03-23T22:30:00Z", "2026-03-23", "2026-03-29"],
    ["2026-10-25T22:30:00Z", "2026-10-19", "2026-10-25"],
    ["2026-12-27T23:30:00Z", "2026-12-28", "2027-01-03"],
  ]) {
    const draft = buildPlanningDraft({}, { now: new Date(iso) });
    assert.equal(draft.weekKey, `${start}_${end}`);
    assert.equal(draft.days[0].date, start.slice(8));
    assert.equal(draft.days[6].date, end.slice(8));
    if (end.startsWith("2027")) assert.equal(draft.title, "Du 28 décembre 2026 au 3 janvier 2027");
  }
});

test("keeps every time in a full week with long titles and notes", () => {
  const days = normalizeWeeklyPlanning({}).days;
  for (const day in days) {
    days[day] = Array.from({ length: 8 }, (_, i) => ({
      startTime: `0${i}:00`, endTime: `0${i}:30`, title: "*".repeat(900), note: "🏆".repeat(900),
    }));
  }
  const draft = buildPlanningDraft(
    { days, monthlyDrawDate: "2026-12-20" },
    { now: new Date("2026-12-14T08:00:00Z") },
  );
  assert.ok(draft.description.length <= 4096);
  const illustrated = buildPlanningMessagePayload(draft, { poster: Buffer.from("poster") });
  assert.ok(illustrated.files[0].description.length <= 1024);
  assert.equal(draft.description.match(/0\dh00–0\dh30/g).length, 56);
  assert.match(draft.description, /Tirage mensuel/);
  assert.doesNotThrow(() => buildPlanningMessagePayload(draft).embeds[0].toJSON());
});

test("renders the PNG and serializes the test message offline without a preview write", async (t) => {
  const planning = {
    days: { monday: [
      { startTime: "19:00", title: "Loulous", note: "@everyone" },
      { startTime: "08:30", endTime: "11:30", title: "Rocket league", note: "Petite équipe" },
    ] },
    monthlyDrawDate: "2026-12-20",
  };
  const { db, review, publicChannel, publisher } = createPublisher({ planning });
  const { draft } = await publisher.sendPlanningTest({ now: new Date("2026-12-14T08:00:00Z") });
  assert.equal(publicChannel.sent.length, 0);
  assert.equal(db.store.size, 1);
  assert.match(draft.description, /08h30–11h30.*\n-# Petite équipe\n.*19h00/);
  assert.doesNotMatch(draft.description, /@everyone/);
  const client = new Client({ intents: [] });
  t.after(() => client.destroy());
  const payload = MessagePayload.create({ client }, review.sent[0]).resolveBody();
  await payload.resolveFiles();
  const { body, files } = payload;
  assert.match(body.content, /TEST - non publié/);
  assert.deepEqual(body.components, []);
  assert.equal(body.embeds.length, 1);
  assert.equal(body.embeds[0].image.url, `attachment://${files[0].name}`);
  assert.equal(body.embeds[0].description, undefined);
  assert.match(body.attachments[0].description, /Du 14 au 20 décembre/);
  assert.match(body.attachments[0].description, /08h30–11h30 Rocket league/);
  assert.match(body.attachments[0].description, /Tirage mensuel/);
  const png = files[0].data;
  assert.equal(png.toString("ascii", 1, 4), "PNG");
  assert.equal(png.readUInt32BE(16), 1080);
  const empty = await renderPlanningPoster(buildPlanningDraft({}));
  assert.ok(png.readUInt32BE(20) > empty.readUInt32BE(20));
  const damaged = await renderPlanningPoster(draft, new Map([["Rocket league", Buffer.from("invalid")]]));
  assert.ok(damaged.equals(png));
  const { createCanvas } = require("@napi-rs/canvas");
  const cover = createCanvas(48, 64);
  const ctx = cover.getContext("2d");
  ctx.fillStyle = "#00ff00";
  ctx.fillRect(0, 0, 48, 64);
  const illustrated = await renderPlanningPoster(draft, new Map([["Rocket league", await cover.encode("png")]]));
  assert.ok(!illustrated.equals(png));
});

test("serializes concurrent Monday and manual preview requests, and permits rejection", async () => {
  const { publisher, review, publicChannel } = createPublisher({ planning: {} });
  const [first, second] = await Promise.all([
    publisher.schedulePlanningPreview(),
    publisher.createPlanningPreview(),
  ]);
  assert.equal(review.sent.length, 1);
  assert.equal(second.skipped, true);
  const { weekKey, planningHash } = first.draft;
  await publisher.rejectPlanning({ weekKey, planningHash, rejectedBy: "42" });
  await assert.rejects(() => publisher.approvePlanning({ weekKey, planningHash }), /déjà traité/);
  assert.equal(publicChannel.sent.length, 0);
});

test("keeps the text and approval workflow if the poster cannot be rendered", async () => {
  const { publisher, review } = createPublisher({
    planning: { days: { sunday: [{ startTime: "10:00", title: "Communauté" }] } },
    renderPoster: async () => { throw new Error("canvas unavailable"); },
  });
  await publisher.createPlanningPreview();
  const [message] = review.sent;
  assert.equal(message.files, undefined);
  assert.equal(message.embeds.length, 1);
  assert.match(message.embeds[0].data.description, /Communauté.*10h00/);
  assert.equal(message.components.length, 1);
});

test("retries a rejected attachment as text, never retries an uncertain send", async () => {
  const { publisher, review } = createPublisher({
    planning: {},
    renderPoster: async () => Buffer.from("poster"),
  });
  const sent = review.send.bind(review);
  let attempts = 0;
  review.send = async (payload) => {
    attempts++;
    if (payload.files) throw Object.assign(new Error("too large"), { status: 413 });
    return sent(payload);
  };
  await publisher.sendPlanningTest();
  assert.equal(attempts, 2);
  assert.equal(review.sent[0].files, undefined);
  assert.equal(review.sent[0].embeds.length, 1);
  assert.match(review.sent[0].embeds[0].data.description, /Repos/);
  review.send = async () => {
    attempts++;
    throw new Error("timeout");
  };
  await assert.rejects(() => publisher.sendPlanningTest(), /timeout/);
  assert.equal(attempts, 3);
});
