import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const TIMESTAMP_HEADER = "X-TraceRoot-Timestamp";
export const SIGNATURE_HEADER = "X-TraceRoot-Signature";
/** How far a request's timestamp may be from the receiver's clock. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** A new signing secret: a prefix and 256 random bits. Shown to the admin once. */
export function generateWebhookSecret(): string {
  return `trwhsec_${randomBytes(32).toString("hex")}`;
}

/** The only part of the secret shown after it was created. */
export function secretLast4(secret: string): string {
  return secret.slice(-4);
}

function mac(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
}

/**
 * The headers that sign a request: the hex HMAC-SHA256, under the secret, of
 * the timestamp (Unix seconds), a period and the exact body that is sent.
 */
export function signWebhookBody(
  secret: string,
  body: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const timestamp = String(nowSeconds);
  return { [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: mac(secret, timestamp, body) };
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: "bad-signature" | "stale-timestamp" };

/**
 * What a receiver does, written out as the reference for the docs and the
 * tests: reject a timestamp outside the tolerance, then compare the signature
 * in constant time.
 */
export function verifyWebhookSignature(input: {
  secret: string;
  body: string;
  signature: string;
  timestamp: string;
  now?: number;
}): VerifyResult {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const ts = /^\d{1,12}$/.test(input.timestamp) ? Number(input.timestamp) : NaN;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > SIGNATURE_TOLERANCE_SECONDS) {
    return { ok: false, reason: "stale-timestamp" };
  }
  const expected = Buffer.from(mac(input.secret, input.timestamp, input.body), "hex");
  const given = /^[0-9a-f]{64}$/.test(input.signature) ? Buffer.from(input.signature, "hex") : null;
  if (!given || !timingSafeEqual(expected, given)) return { ok: false, reason: "bad-signature" };
  return { ok: true };
}
