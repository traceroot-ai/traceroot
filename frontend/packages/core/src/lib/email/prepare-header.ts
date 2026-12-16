import { createHash, randomUUID } from "node:crypto";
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

// Preserve the exact PNG or the fallback decision on an in-process Resend retry.
// Never cache recipients, HTML, signed links, or raw idempotency keys. A new
// process has no retry state and still uses the original provider key.
const retryHeaders = new Map<string, { expires: number; image: Promise<Buffer | null> }>();
function imageForSend(header: EmailHeader, timeoutMs: number, key?: string) {
  if (!key) return renderOrFallback(header, timeoutMs);
  const hash = createHash("sha256")
    .update(JSON.stringify([key, header]))
    .digest("hex");
  const now = Date.now();
  const existing = retryHeaders.get(hash);
  if (existing && existing.expires > now) return existing.image;
  retryHeaders.delete(hash);
  // A small bounded window covers immediate retries without retaining mail history.
  if (retryHeaders.size >= 128) retryHeaders.delete(retryHeaders.keys().next().value!);
  const image = renderOrFallback(header, timeoutMs);
  retryHeaders.set(hash, { image, expires: now + 24 * 60 * 60_000 });
  return image;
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
  const content = await imageForSend(header, timeoutMs, idempotencyKey);
  if (!content) {
    return { html: before + html.slice(start + STOCK_HEADER_START.length, end) + after };
  }
  const id = idempotencyKey
    ? createHash("sha256").update(idempotencyKey).digest("hex")
    : randomUUID();
  const cid = `${id}@mail.traceroot.ai`;
  const alt = escapeHtml(`traceroot · ${header.line1} · ${header.line2}`);
  const row = `<tr><td style="padding:0"><img src="cid:${cid}" width="560" alt="${alt}" style="display:block;border:0;width:100%;max-width:560px;height:auto"></td></tr>`;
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
