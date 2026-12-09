import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { emailHeaderLines as lines, type EmailHeader } from "../lib/email-header.ts";
import { renderHeaderPng } from "../lib/email/header-png.ts";

const ink = 0x0b1015;
const teal = 0x14b8b0;
const red = 0xe5484d;
const subtitle = 0xaebbc1;

async function render(header: EmailHeader) {
  const image = await loadImage(await renderHeaderPng(header));
  expect([image.width, image.height]).toEqual([1120, 336]);
  const ctx = createCanvas(image.width, image.height).getContext("2d");
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  expect(data.every((value, index) => index % 4 !== 3 || value === 255)).toBe(true);

  // Inspect the decoded pixels rather than comparing compressed file hashes,
  // since antialiasing can vary across architectures.
  return (x: number, y: number, width: number, height: number) => {
    const colors = new Set<number>();
    for (let row = y; row < y + height; row++) {
      for (let col = x; col < x + width; col++) {
        const i = (row * image.width + col) * 4;
        colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
      }
    }
    return colors;
  };
}

describe("stock email PNG", () => {
  it("keeps the Signals wordmark, both lines, prompt, cursor and full mark on one opaque surface", async () => {
    const colors = await render(lines.signals(3, 2));
    expect(colors(56, 48, 288, 44)).toContain(0xffffff);
    expect(colors(56, 155, 34, 44)).toContain(teal);
    expect(colors(104, 155, 470, 44)).toContain(0xffffff);
    expect(colors(590, 160, 10, 30)).toEqual(new Set([teal]));
    expect(colors(104, 230, 430, 45)).toContain(subtitle);
    expect(colors(800, 0, 320, 20)).toEqual(new Set([ink]));
    expect(colors(800, 316, 320, 20)).toEqual(new Set([ink]));
    expect(colors(1100, 0, 20, 336)).toEqual(new Set([ink]));
    expect(colors(800, 20, 300, 296)).toContain(teal);
  });

  it("reserves space for the final MIN in the detector window before drawing the art", async () => {
    const colors = await render(lines.detector(5, 2, 30 * 60_000));
    expect(colors(682, 230, 22, 45)).toContain(subtitle);
    expect(colors(710, 230, 36, 45)).toEqual(new Set([ink]));
    expect(colors(765, 230, 355, 45)).toContain(teal);
  });

  it("moves the mark above the longest metric label, preserving the full time window", async () => {
    const colors = await render({
      line1: "ALERT TRIGGERED",
      line2: "uniq total_tokens_per_second · last 30m",
    });
    expect(colors(900, 0, 220, 210)).toContain(teal);
    expect(colors(1016, 230, 26, 45)).toContain(subtitle);
    expect(colors(0, 220, 1120, 116)).not.toContain(teal);
  });

  it("uses red on a blocked meter and keeps even the longest usage label", async () => {
    const colors = await render(lines.usage("blocked", "rca", "100%"));
    expect(colors(56, 155, 34, 44)).toContain(red);
    expect(colors(778, 230, 24, 45)).toContain(subtitle);
    expect(colors(851, 0, 269, 336)).toContain(red);
    expect(colors(0, 0, 1120, 336)).not.toContain(teal);
  });

  it("renders distinct Chinese names and preserves the role after the name", async () => {
    const header = lines.invite("数据平台团队", "MEMBER");
    const colors = await render(header);
    expect(colors(726, 230, 26, 45)).toContain(subtitle);
    const [a, b, c] = await Promise.all(
      [header, lines.invite("数据平台小组", "MEMBER"), header].map(renderHeaderPng),
    );
    expect(a.equals(b)).toBe(false);
    expect(a.equals(c)).toBe(true);
  });

  it("normalizes combining accents and yields to live text for unsupported or unfit labels", async () => {
    const café = await renderHeaderPng(lines.invite("Café", "OWNER"));
    expect(café.equals(await renderHeaderPng(lines.invite("Cafe\u0301", "OWNER")))).toBe(true);
    await expect(renderHeaderPng(lines.invite("🚀", "ADMIN"))).rejects.toThrow(/glyph/);
    await expect(renderHeaderPng({ line1: "LIMIT", line2: "X".repeat(41) })).rejects.toThrow(
      /space/,
    );
  });
});
