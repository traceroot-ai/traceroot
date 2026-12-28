import { createHash, randomBytes } from "node:crypto";

export const snapshotToken = () => randomBytes(32).toString("base64url");
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export const validToken = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token);

const kinds = new Set(["LLM", "TOOL", "CHAIN", "AGENT", "RETRIEVER", "EMBEDDING", "OTHER"]);
function time(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Copy only structural fields. Free text, I/O, metadata and identifiers stay private. */
export function sanitizeSnapshot(trace: { trace_start_time?: unknown; spans?: unknown }) {
  if (!Array.isArray(trace.spans) || trace.spans.length > 10000) {
    throw new Error("Invalid or oversized trace");
  }
  const spans = trace.spans as Record<string, unknown>[];
  const ids = new Map(spans.map((s, i) => [s.span_id, i + 1]));
  return {
    start: time(trace.trace_start_time),
    spans: spans.map((s, i) => ({
      id: i + 1,
      parent: s.parent_span_id ? (ids.get(s.parent_span_id) ?? null) : null,
      kind:
        typeof s.span_kind === "string" && kinds.has(s.span_kind.toUpperCase())
          ? s.span_kind.toUpperCase()
          : "OTHER",
      start: time(s.span_start_time),
      end: time(s.span_end_time),
      error:
        typeof s.status === "string" &&
        ["ERROR", "STATUS_CODE_ERROR"].includes(s.status.toUpperCase()),
    })),
  };
}
export type TraceSnapshot = ReturnType<typeof sanitizeSnapshot>;
