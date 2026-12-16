import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, GlobalFonts, loadImage, type Image } from "@napi-rs/canvas";
import { EMAIL_COLORS } from "../email-card.ts";
import type { EmailHeader } from "../email-header.ts";

// Both src/lib/email and dist/lib/email resolve the same assets. The standalone
// web image sets an explicit directory because Next bundles the server code.
const assets =
  process.env.TRACEROOT_EMAIL_ASSETS ??
  join(dirname(fileURLToPath(import.meta.url)), "../../../email-assets");
const images = new Map<string, Promise<Image>>();

function image(name: string): Promise<Image> {
  const cached = images.get(name);
  if (cached) return cached;
  const pending = readFile(join(assets, name))
    .then((bytes) => loadImage(bytes))
    .catch((error) => {
      images.delete(name);
      throw error;
    });
  images.set(name, pending);
  return pending;
}

function requireFont(name: string, file: string) {
  if (!GlobalFonts.has(name) && !GlobalFonts.registerFromPath(join(assets, file), name)) {
    throw new Error("Missing email font");
  }
}

// Restrict input to the bundled fonts' character maps. Never let the host
// substitute a font (or a missing-glyph box) in a personalized header.
const LATIN = /^[ -~\u00a0-\u00ac\u00ae-\u00ff–—‘’“”•…€™↑↓−]$/u;
const CHINESE = /^[\u3000-\u303f\u4e00-\u9fef\uff01-\uff5e]$/u;
function fontStack(text: string): string {
  let chinese = false;
  for (const ch of text) {
    if (LATIN.test(ch)) continue;
    if (!CHINESE.test(ch)) throw new Error("Unsupported email glyph");
    chinese = true;
  }
  requireFont("EmailGeistMono", "GeistMono.woff2");
  if (!chinese) return '"EmailGeistMono"';
  requireFont("EmailNotoSC", "NotoSansSC-Medium.woff2");
  return '"EmailGeistMono", "EmailNotoSC"';
}

const WIDTH = 1120;
const HEIGHT = 336;
const TEXT_X = 104;
const normalize = (s: string) => s.trim().replace(/\s+/gu, " ").toUpperCase().normalize("NFC");

/** Draw at twice the 560px card width. 56/40 source pixels stay at least
 * 14/10px on a 280px card. On failure the caller uses the wrapping HTML header. */
export async function renderHeaderPng(header: EmailHeader): Promise<Buffer> {
  const title = normalize(header.line1);
  const subtitle = normalize(header.line2);
  if (!title || !subtitle || title.length > 48 || subtitle.length > 48) {
    throw new Error("Invalid email header length");
  }
  const fonts = fontStack(title + subtitle);
  const red = header.tone === "red";
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d", { alpha: false });
  ctx.lang = "en";
  ctx.fillStyle = EMAIL_COLORS.ink;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.drawImage(await image("email_header_wordmark_white.png"), 58, 48, 286, 44);

  function line(text: string, size: number, baseline: number, color: string) {
    ctx.font = `500 ${size}px ${fonts}`;
    const metrics = ctx.measureText(text);
    const right = TEXT_X + Math.max(metrics.width, metrics.actualBoundingBoxRight);
    if (
      !Number.isFinite(right) ||
      metrics.actualBoundingBoxLeft > 10 ||
      metrics.actualBoundingBoxAscent > size ||
      metrics.actualBoundingBoxDescent > 16
    ) {
      throw new Error("Email text outside line bounds");
    }
    ctx.fillStyle = color;
    ctx.fillText(text, TEXT_X, baseline);
    return Math.ceil(right);
  }

  const accent = red ? "#E5484D" : EMAIL_COLORS.accent;
  const cursor = line(title, 56, 198, "#FFFFFF") + 10;
  ctx.fillStyle = accent;
  ctx.fillText(">", 56, 198);
  ctx.fillRect(cursor, 155, 24, 43);
  const end = Math.max(cursor + 24, line(subtitle, 40, 268, "#AEBBC1"));
  const wide = end > WIDTH - 224;
  if (end > WIDTH - 56 || (wide && (red || cursor + 24 > WIDTH - 240))) {
    throw new Error("Insufficient space for email artwork");
  }

  if (header.kind === "signals" || wide) {
    // Keep the complete mark on Signals. For wide metric details such as
    // "UNIQ TOTAL_TOKENS_PER_SECOND · LAST 30M", move it above the subtitle.
    const art = await image("email_header_signal_mark.png");
    const side = wide ? 208 : Math.min(HEIGHT, WIDTH - end - 24);
    ctx.drawImage(art, WIDTH - side - 8, wide ? 0 : (HEIGHT - side) / 2, side, side);
  } else {
    // Move the existing edge crop right to give longer lines more room.
    const art = await image(red ? "email_header_art_red.png" : "email_header_art_teal.png");
    ctx.drawImage(art, Math.max(WIDTH - 520, end), 0, 520, HEIGHT);
  }
  return canvas.encode("png");
}
