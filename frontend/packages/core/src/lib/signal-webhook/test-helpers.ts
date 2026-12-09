/**
 * Test-only: what a receiver does with a signed request, written out
 * separately from the signer (it does its own HMAC) so a test cannot pass by
 * sharing a mistake with it. Not exported from the package and not used by any
 * production code; the docs carry the same steps for receivers.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** How far a request's timestamp may be from the receiver's clock. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: "bad-signature" | "stale-timestamp" };

/** Reject a timestamp outside the tolerance, then compare the signature in constant time. */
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
  const expected = createHmac("sha256", input.secret)
    .update(`${input.timestamp}.${input.body}`, "utf8")
    .digest();
  const given = /^[0-9a-f]{64}$/.test(input.signature) ? Buffer.from(input.signature, "hex") : null;
  if (!given || !timingSafeEqual(expected, given)) return { ok: false, reason: "bad-signature" };
  return { ok: true };
}
