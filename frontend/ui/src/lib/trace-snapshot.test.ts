import { describe, expect, it } from "vitest";
import { sanitizeSnapshot, snapshotToken, tokenHash, validToken } from "./trace-snapshot";

describe("trace snapshots", () => {
  it("generates distinct opaque tokens and stores a digest", () => {
    const token = snapshotToken();
    expect(validToken(token)).toBe(true);
    expect(snapshotToken()).not.toBe(token);
    expect(tokenHash("a".repeat(43))).toBe(
      "66d34fba71f8f450f7e45598853e53bfc23bbd129027cbb131a2f4ffd7878cd0",
    );
    expect(tokenHash(token)).toHaveLength(64);
    expect(tokenHash(token)).not.toBe(token);
    expect(validToken("../bad")).toBe(false);
  });

  it("keeps only structural fields and remaps parent IDs", () => {
    const result = sanitizeSnapshot({
      trace_start_time: "2026-01-01T00:00:00Z",
      spans: [
        {
          span_id: "secret",
          name: "API key",
          span_kind: "LLM",
          input: "secret",
        },
        {
          span_id: "child",
          parent_span_id: "secret",
          span_kind: "TOOL",
          status: "ERROR",
          metadata: { key: "secret" },
          output: "secret",
        },
      ],
    });
    expect(result).toEqual({
      start: "2026-01-01T00:00:00.000Z",
      spans: [
        { id: 1, parent: null, kind: "LLM", start: null, end: null, error: false },
        { id: 2, parent: 1, kind: "TOOL", start: null, end: null, error: true },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("API key");
  });

  it("rejects oversized traces", () => {
    expect(() => sanitizeSnapshot({ spans: Array(10001).fill({}) })).toThrow();
  });
});

it("drops invalid timestamps and unknown kinds", () => {
  expect(
    sanitizeSnapshot({
      trace_start_time: "invalid",
      spans: [{ span_kind: "unknown", span_start_time: 123, span_end_time: "invalid" }],
    }),
  ).toEqual({
    start: null,
    spans: [{ id: 1, parent: null, kind: "OTHER", start: null, end: null, error: false }],
  });
});
