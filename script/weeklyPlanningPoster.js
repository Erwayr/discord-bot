"use strict";

const path = require("node:path");

const ASSETS = path.join(__dirname, "..", "assets", "weekly-planning");
const WIDTH = 1080;
const HEADER = 360;
const REST = 96;
const SLOT = 152;
const DRAW = 118;
const FOOTER = 88;
const GOLD = "#ffda89";
const WHITE = "#fff8ec";
const MUTED = "#a9badc";
const NIGHT = "#08132b";

let artwork;
async function loadArtwork({ loadImage, GlobalFonts }) {
  for (const font of ["Outfit", "Cinzel"]) {
    if (!GlobalFonts.registerFromPath(path.join(ASSETS, `${font}.ttf`), font)) {
      throw new Error(`Police introuvable : ${font}`);
    }
  }
  const [banner, crest] = await Promise.all(
    ["banner.png", "guardian.webp"].map((file) => loadImage(path.join(ASSETS, file))),
  );
  return { banner, crest };
}

function gradient(ctx, x1, y1, x2, y2, colors) {
  const fill = ctx.createLinearGradient(x1, y1, x2, y2);
  colors.forEach((color, i) => fill.addColorStop(i / (colors.length - 1), color));
  return fill;
}

function diamond(ctx, x, y, radius, color) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = color;
  ctx.fillRect(-radius, -radius, radius * 2, radius * 2);
  ctx.restore();
}

function label(ctx, value, x, y, width, size, weight, color, align = "left", font = "Outfit") {
  let text = value.slice(0, 256).replace(/\s+/g, " ").trim();
  const minimum = Math.ceil(size * 0.8);
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.font = `${weight} ${size}px ${font}`;
  while (ctx.measureText(text).width > width && size > minimum) {
    ctx.font = `${weight} ${--size}px ${font}`;
  }
  if (ctx.measureText(text).width > width) {
    const chars = Array.from(text);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (ctx.measureText(chars.slice(0, mid).join("") + "…").width <= width) lo = mid;
      else hi = mid - 1;
    }
    text = chars.slice(0, lo).join("").trimEnd() + "…";
  }
  ctx.fillText(text, x, y);
}

function drawHeader(ctx, banner, title) {
  ctx.drawImage(banner, 0, 0, WIDTH, HEADER);
  ctx.fillStyle = gradient(ctx, 0, 264, 0, HEADER, ["#08132b00", NIGHT]);
  ctx.fillRect(0, 264, WIDTH, HEADER - 264);
  const gold = gradient(ctx, 0, 95, 0, 168, ["#fff7cd", "#ffdf8d", "#efa953"]);
  ctx.letterSpacing = "7px";
  label(ctx, "ERWAYR", 277, 59, 265, 33, 700, GOLD, "center");
  for (const x of [65, 412]) {
    ctx.fillStyle = "#dba858";
    ctx.fillRect(x, 58, 76, 2);
    diamond(ctx, x === 65 ? 141 : 412, 59, 4, GOLD);
  }
  ctx.letterSpacing = "0px";
  label(ctx, "PLANNING", 275, 136, 480, 84, 800, gold, "center", "Cinzel");
  ctx.letterSpacing = "5px";
  label(ctx, "DE LA SEMAINE", 277, 207, 473, 44, 700, WHITE, "center", "Cinzel");
  ctx.letterSpacing = "0px";
  if (title.length > 29) {
    const [start, end] = title.split(" au ");
    label(ctx, start, 275, 267, 495, 35, 550, WHITE, "center");
    label(ctx, `au ${end}`, 275, 309, 495, 35, 550, WHITE, "center");
  } else {
    label(ctx, title, 275, 284, 495, 39, 550, WHITE, "center");
  }
}

function moon(ctx, x, y) {
  ctx.beginPath();
  ctx.moveTo(x + 2, y - 19);
  ctx.bezierCurveTo(x - 26, y - 16, x - 19, y + 23, x + 5, y + 18);
  ctx.quadraticCurveTo(x + 17, y + 16, x + 20, y + 4);
  ctx.bezierCurveTo(x + 4, y + 12, x - 7, y - 8, x + 2, y - 19);
  ctx.fillStyle = MUTED;
  ctx.fill();
  diamond(ctx, x + 12, y - 10, 3.2, MUTED);
}

function titleLines(ctx, title) {
  const text = title.slice(0, 256).replace(/\s+/g, " ").trim();
  ctx.font = "700 37px Outfit";
  if (ctx.measureText(text).width <= 383) return [text];
  const words = text.split(" ");
  let first = words.shift();
  while (words.length && ctx.measureText(first + " " + words[0]).width <= 383) {
    first += " " + words.shift();
  }
  return words.length ? [first, words.join(" ")] : [first];
}

function drawSlot(ctx, slot, y, cover, crest) {
  const image = cover || crest;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(335, y - 60, 90, 120, 9);
  ctx.clip();
  ctx.fillStyle = NIGHT;
  ctx.fillRect(335, y - 60, 90, 120);
  if (cover) ctx.drawImage(image, 335, y - 60, 90, 120);
  else ctx.drawImage(image, 337, y - 49, 86, 98);
  ctx.restore();
  ctx.strokeStyle = "#f2cb798c";
  ctx.lineWidth = 2;
  ctx.stroke();

  const lines = titleLines(ctx, slot.title);
  const center = slot.note ? y - 18 : y;
  if (lines.length === 2) {
    label(ctx, lines[0], 450, center - 21, 383, 37, 700, WHITE);
    label(ctx, lines[1], 450, center + 21, 383, 37, 700, WHITE);
  } else {
    label(ctx, lines[0], 450, center, 383, 46, 700, WHITE);
  }
  if (slot.note) label(ctx, slot.note, 450, y + (lines.length === 2 ? 45 : 28), 383, 31, 450, MUTED);
  label(ctx, slot.startTime.replace(":", "h"), 1030, slot.endTime ? y - 16 : y, 175, 51, 700, GOLD, "right");
  if (slot.endTime) {
    label(ctx, `à ${slot.endTime.replace(":", "h")}`, 1030, y + 31, 175, 32, 500, WHITE, "right");
  }
}

function drawDay(ctx, day, top, height, images, crest) {
  const live = day.slots.length > 0;
  const mid = top + height / 2;
  if (live) {
    ctx.fillStyle = gradient(ctx, 0, 0, WIDTH, 0, ["#162f58", "#102446", "#19305a"]);
    ctx.fillRect(0, top, WIDTH, height);
    ctx.fillStyle = GOLD;
    ctx.fillRect(0, top, 6, height);
  }
  const ink = live ? GOLD : MUTED;
  label(ctx, day.date, 42, mid, 68, 46, 700, ink);
  label(ctx, day.name, 121, mid, 192, 40, live ? 650 : 450, live ? WHITE : MUTED);
  if (!live) {
    moon(ctx, 380, mid);
    label(ctx, "Repos", 450, mid, 360, 38, 450, MUTED);
  }
  day.slots.forEach((slot, i) => {
    const y = top + i * SLOT;
    if (i) {
      ctx.fillStyle = "#90ade03d";
      ctx.fillRect(335, y, WIDTH - 385, 1);
    }
    drawSlot(ctx, slot, y + SLOT / 2, images.get(slot.title), crest);
  });
  ctx.fillStyle = "#c3975059";
  ctx.fillRect(31, top, WIDTH - 62, 1);
}

function drawRaffle(ctx, date, top) {
  const mid = top + DRAW / 2;
  ctx.fillStyle = gradient(ctx, 0, 0, WIDTH, 0, ["#372f2b", "#59422d", "#30282c"]);
  ctx.fillRect(0, top, WIDTH, DRAW);
  ctx.fillStyle = GOLD;
  ctx.fillRect(0, top, WIDTH, 2);
  diamond(ctx, 65, mid, 14, GOLD);
  diamond(ctx, 65, mid, 7, "#654b2c");
  label(ctx, "Tirage mensuel", 110, mid, 335, 43, 700, GOLD);
  label(ctx, date, 462, mid, 370, 37, 550, WHITE);
  label(ctx, "19h00", 1030, mid, 175, 51, 700, GOLD, "right");
}

function drawFooter(ctx, top, timezone) {
  ctx.fillStyle = gradient(ctx, 0, 0, WIDTH, 0, ["#8b622d", GOLD, "#8b622d"]);
  ctx.fillRect(0, top, WIDTH, 2);
  diamond(ctx, WIDTH / 2, top + 1, 7, GOLD);
  const zone = timezone === "Europe/Brussels" ? "Heure de Bruxelles" : timezone;
  label(ctx, "twitch.tv/erwayr", 42, top + FOOTER / 2, 470, 34, 650, GOLD);
  label(ctx, zone, 1030, top + FOOTER / 2, 500, 33, 450, MUTED, "right");
}

async function renderPlanningPoster(draft, covers = new Map()) {
  // A missing native binding must not prevent the bot from starting or sending text.
  const canvas = require("@napi-rs/canvas");
  if (!artwork) artwork = loadArtwork(canvas);
  const { banner, crest } = await artwork;
  const images = new Map();
  await Promise.all(Array.from(covers, async ([title, buffer]) => {
    try {
      images.set(title, await canvas.loadImage(buffer));
    } catch {
      // A damaged cover only affects its own slot.
    }
  }));

  const heights = draft.days.map((day) => day.slots.length * SLOT || REST);
  const height = HEADER + heights.reduce((sum, h) => sum + h, 0) +
    (draft.drawLabel ? DRAW : 0) + FOOTER;
  const poster = canvas.createCanvas(WIDTH, height);
  const ctx = poster.getContext("2d");
  ctx.fillStyle = NIGHT;
  ctx.fillRect(0, 0, WIDTH, height);
  drawHeader(ctx, banner, draft.title);
  let y = HEADER;
  draft.days.forEach((day, i) => {
    drawDay(ctx, day, y, heights[i], images, crest);
    y += heights[i];
  });
  if (draft.drawLabel) {
    drawRaffle(ctx, draft.drawLabel, y);
    y += DRAW;
  }
  drawFooter(ctx, y, draft.planning.timezone);
  return poster.encode("png");
}

module.exports = { renderPlanningPoster };
