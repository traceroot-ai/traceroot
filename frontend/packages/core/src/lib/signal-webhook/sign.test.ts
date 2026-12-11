import { describe, expect, it } from "vitest";
import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  generateWebhookSecret,
  secretLast4,
  signWebhookBody,
} from "./sign.ts";
import { verifyWebhookSignature } from "./test-helpers.ts";

describe("generateWebhookSecret", () => {
  it("has a recognisable prefix and 256 bits of randomness", () => {
    const s = generateWebhookSecret();
    expect(s).toMatch(/^trwhsec_[0-9a-f]{64}$/);
    expect(generateWebhookSecret()).not.toBe(s);
  });
  it("shows only the last four characters", () => {
    expect(secretLast4("trwhsec_" + "a".repeat(60) + "beef")).toBe("beef");
  });
});

describe("signWebhookBody", () => {
  const secret = "trwhsec_" + "0".repeat(64);
  const body = JSON.stringify({ a: 1 });

  it("signs timestamp + '.' + body with HMAC-SHA256 (known vector)", () => {
    const h = signWebhookBody(secret, body, 1_700_000_000);
    expect(h[TIMESTAMP_HEADER]).toBe("1700000000");
    expect(h[SIGNATURE_HEADER]).toMatch(/^[0-9a-f]{64}$/);
    // Computed independently with `openssl dgst -sha256 -hmac` over: 1700000000.{"a":1}
    expect(h[SIGNATURE_HEADER]).toBe(
      "5e0e4a1c4083469c2bdf8a3e9fa433b0d7050b740c71c92c24bcd0c01c0c4496",
    );
  });
});

describe("verifyWebhookSignature (reference receiver)", () => {
  const secret = "trwhsec_" + "1".repeat(64);
  const body = JSON.stringify({ type: "signals.digest", signals: [] });
  const now = 1_700_000_000;
  const headers = signWebhookBody(secret, body, now);
  const verify = (over: {
    secret?: string;
    body?: string;
    sig?: string;
    ts?: string;
    now?: number;
  }) =>
    verifyWebhookSignature({
      secret: over.secret ?? secret,
      body: over.body ?? body,
      signature: over.sig ?? headers[SIGNATURE_HEADER],
      timestamp: over.ts ?? headers[TIMESTAMP_HEADER],
      now: over.now ?? now,
    });

  it("accepts the right secret", () => expect(verify({})).toEqual({ ok: true }));
  it("rejects a changed body", () =>
    expect(verify({ body: body + " " })).toEqual({ ok: false, reason: "bad-signature" }));
  it("rejects a changed signature", () =>
    expect(verify({ sig: "0".repeat(64) })).toEqual({ ok: false, reason: "bad-signature" }));
  it("rejects a different secret", () =>
    expect(verify({ secret: "trwhsec_" + "2".repeat(64) })).toEqual({
      ok: false,
      reason: "bad-signature",
    }));
  it("rejects a stale timestamp even when the signature matches it", () =>
    expect(verify({ now: now + 301 })).toEqual({ ok: false, reason: "stale-timestamp" }));
  it("accepts within the five minute window", () =>
    expect(verify({ now: now + 300 })).toEqual({ ok: true }));
  it("rejects a malformed timestamp or signature", () => {
    expect(verify({ ts: "abc" })).toEqual({ ok: false, reason: "stale-timestamp" });
    expect(verify({ sig: "zz" })).toEqual({ ok: false, reason: "bad-signature" });
  });
});
