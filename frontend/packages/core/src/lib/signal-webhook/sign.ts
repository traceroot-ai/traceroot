import { createHmac, randomBytes } from "node:crypto";

export const TIMESTAMP_HEADER = "X-TraceRoot-Timestamp";
export const SIGNATURE_HEADER = "X-TraceRoot-Signature";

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
