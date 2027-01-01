import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fixedHeaderPath } from "./fixed-headers.ts";
import { escapeHtml } from "../email-card.ts";
import { HEADER_END, STOCK_HEADER_START, type EmailHeader } from "../email-header.ts";

const MAX_BYTES = 512 * 1024;
const PREPARE_MS = 1_500;

type HeaderAttachment = {
  filename: string;
  content: Buffer;
  cid: string;
  contentType: "image/png";
  contentDisposition: "inline";
};

async function paint(header: EmailHeader): Promise<Buffer> {
  // Load the native library only when a configured sender needs a stock header.
  const { renderHeaderPng } = await import("./header-png.ts");
  const png = await renderHeaderPng(header);
  if (
    png.length < 45 ||
    png.readUInt32BE(16) !== 1120 ||
    png.readUInt32BE(20) !== 336 ||
    png.length > MAX_BYTES ||
    png.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
    png.toString("hex", png.length - 12) !== "0000000049454e44ae426082"
  ) {
    throw new Error("Invalid email header PNG");
  }
  // A signature and IEND alone do not detect a corrupted image payload.
  const { loadImage } = await import("@napi-rs/canvas");
  const decoded = await loadImage(png);
  if (decoded.width !== 1120 || decoded.height !== 336)
    throw new Error("Unexpected email header dimensions");
  return png;
}

async function renderOrFallback(header: EmailHeader, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Header preparation timed out")),
        Math.min(PREPARE_MS, timeoutMs),
      );
    });
    return await Promise.race([paint(header), deadline]);
  } catch (error) {
    console.warn("[email] Using text header", error instanceof Error ? error.name : "unknown");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// A timeout or a cold worker must never change the body under a Resend key.
// Unregistered keyed templates consistently use their text row. Missing bundled
// files fail before dispatch so a retry cannot switch between PNG and text.
async function fixedImage(header: EmailHeader) {
  const file = fixedHeaderPath(header);
  return file ? readFile(file) : null;
}

/** Only presentation is allowed to fail over. Dispatch always happens outside this function. */
export async function prepareEmailHeader(
  { html, header }: { html: string; header?: EmailHeader },
  idempotencyKey?: string,
  timeoutMs = PREPARE_MS,
): Promise<{ html: string; attachments?: HeaderAttachment[] }> {
  const start = html.indexOf(STOCK_HEADER_START);
  if (!header || start === -1) return { html };
  const end = html.indexOf(HEADER_END, start);
  if (end < 0) return { html };
  const before = html.slice(0, start);
  const after = html.slice(end + HEADER_END.length);
  const content = idempotencyKey
    ? await fixedImage(header)
    : await renderOrFallback(header, timeoutMs);
  if (!content) {
    return { html: before + html.slice(start + STOCK_HEADER_START.length, end) + after };
  }
  const id = idempotencyKey
    ? createHash("sha256").update(idempotencyKey).digest("hex")
    : randomUUID();
  const cid = `${id}@mail.traceroot.ai`;
  const alt = escapeHtml(`traceroot · ${header.line1} · ${header.line2}`);
  const row = `<tr><td style="padding:0"><img src="cid:${cid}" width="560" alt="${alt}" style="display:block;border:0;width:100%;max-width:560px;height:auto;max-height:168px"></td></tr>`;
  return {
    html: before + row + after,
    attachments: [
      {
        filename: "header.png",
        content,
        cid,
        contentType: "image/png",
        contentDisposition: "inline",
      },
    ],
  };
}
