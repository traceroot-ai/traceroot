/** Server-side contracts for replaying existing detector judgments, never uploaded code. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { DETECTOR_SYSTEM_DEFAULT_MODEL_ID } from "./llm-providers.ts";
import {
  buildDetectorJudgmentRequest,
  DETECTOR_CONTEXT_MAX,
  DETECTOR_JUDGMENT_MAX_ATTEMPTS,
  DETECTOR_TOOL_CHOICE,
  DETECTOR_EXECUTOR_VERSION,
  DETECTOR_FENCING_VERSION,
  DETECTOR_PARSER_VERSION,
  DETECTOR_RENDERER_VERSION,
} from "./detector-judgment.ts";

export const DETECTOR_REPLAY_VERSION = "detector-replay/v1";
export const DETECTOR_REPLAY_MAX_CASES = 100;
export const DETECTOR_REPLAY_MAX_INPUT_CHARS = 1_000_000;
export const DETECTOR_REPLAY_MAX_CONCURRENCY = 2;
export const DETECTOR_REPLAY_DEFAULT_TIMEOUT_MS = 60_000;
export const DETECTOR_REPLAY_NATIVE_ENDPOINT = "https://api.openai.com/v1";

/** Only plain JSON participates in a persisted identity; never stringify functions/NaN away. */
function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value && Object.getPrototypeOf(value) === Object.prototype) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  throw new Error("Replay identities require finite plain JSON values");
}

export function hashReplayValue(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

const DetectorSnapshotSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(200),
    prompt: z.string().min(1).max(100_000),
    outputSchema: z.array(z.json()).max(100),
    template: z.string().max(200).nullable(),
    detectionModel: z.literal(DETECTOR_SYSTEM_DEFAULT_MODEL_ID),
    detectionProvider: z.literal("openai"),
    detectionSource: z.literal("system"),
  })
  .strict();

export const DetectorReplayConfigurationSchema = z
  .object({
    version: z.literal(DETECTOR_REPLAY_VERSION),
    detector: DetectorSnapshotSchema,
    execution: z
      .object({
        source: z.literal("system"),
        adapter: z.literal("openai"),
        model: z.literal(DETECTOR_SYSTEM_DEFAULT_MODEL_ID),
        protocol: z.literal("openai-responses"),
        endpoint: z.literal(DETECTOR_REPLAY_NATIVE_ENDPOINT),
        options: z
          .object({
            toolChoice: z.literal(DETECTOR_TOOL_CHOICE),
            maxAttempts: z.literal(DETECTOR_JUDGMENT_MAX_ATTEMPTS),
            timeoutMs: z.number().int().positive().max(2_147_483_647),
            contextMaxChars: z.literal(DETECTOR_CONTEXT_MAX),
          })
          .strict(),
        rendererVersion: z.literal(DETECTOR_RENDERER_VERSION),
        executorVersion: z.literal(DETECTOR_EXECUTOR_VERSION),
        parserVersion: z.literal(DETECTOR_PARSER_VERSION),
        fencingVersion: z.literal(DETECTOR_FENCING_VERSION),
        requestRecipeHash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
  })
  .strict();
export type DetectorReplayConfiguration = z.infer<typeof DetectorReplayConfigurationSchema>;

export interface ReplayDetectorInput {
  id: string;
  name: string;
  prompt: string;
  outputSchema: ReadonlyArray<unknown>;
  template?: string | null;
  detectionSource?: string | null;
  detectionProvider?: string | null;
  detectionModel?: string | null;
}

/** Capture only the initial native system path. No provider secrets or mutable BYOK row is copied. */
export function captureDetectorReplayConfiguration(
  detector: ReplayDetectorInput,
  options: { timeoutMs?: number } = {},
): DetectorReplayConfiguration {
  if (
    (detector.detectionSource != null && detector.detectionSource !== "system") ||
    (detector.detectionProvider != null && detector.detectionProvider.toLowerCase() !== "openai") ||
    (detector.detectionModel != null &&
      detector.detectionModel !== DETECTOR_SYSTEM_DEFAULT_MODEL_ID)
  ) {
    throw new Error("Detector replay V1 supports only the native system OpenAI detector model");
  }
  const snapshot = DetectorSnapshotSchema.parse(
    JSON.parse(
      canonical({
        id: detector.id,
        name: detector.name,
        prompt: detector.prompt,
        outputSchema: detector.outputSchema,
        template: detector.template ?? null,
        detectionModel: DETECTOR_SYSTEM_DEFAULT_MODEL_ID,
        detectionProvider: "openai",
        detectionSource: "system",
      }),
    ),
  );
  // Use fixed placeholders for per-call random fencing and case text. Actual evidence gets its own hash.
  const recipe = buildDetectorJudgmentRequest({
    detector: snapshot,
    traceId: "<trace-id>",
    fencedTrace: { marker: "<random-marker>", block: "<fenced-judge-input>" },
  });
  return DetectorReplayConfigurationSchema.parse({
    version: DETECTOR_REPLAY_VERSION,
    detector: snapshot,
    execution: {
      source: "system",
      adapter: "openai",
      model: DETECTOR_SYSTEM_DEFAULT_MODEL_ID,
      protocol: "openai-responses",
      endpoint: DETECTOR_REPLAY_NATIVE_ENDPOINT,
      options: {
        toolChoice: DETECTOR_TOOL_CHOICE,
        maxAttempts: DETECTOR_JUDGMENT_MAX_ATTEMPTS,
        timeoutMs: options.timeoutMs ?? DETECTOR_REPLAY_DEFAULT_TIMEOUT_MS,
        contextMaxChars: DETECTOR_CONTEXT_MAX,
      },
      rendererVersion: DETECTOR_RENDERER_VERSION,
      executorVersion: DETECTOR_EXECUTOR_VERSION,
      parserVersion: DETECTOR_PARSER_VERSION,
      fencingVersion: DETECTOR_FENCING_VERSION,
      requestRecipeHash: hashReplayValue(recipe),
    },
  });
}

export function hashReplayConfiguration(value: unknown): string {
  return hashReplayValue(DetectorReplayConfigurationSchema.parse(value));
}

/** Rebuild the local recipe before inference, so changed builds cannot honor a stale hash accidentally. */
export function assertReplayConfigurationSupported(value: unknown): DetectorReplayConfiguration {
  const config = DetectorReplayConfigurationSchema.parse(value);
  const current = captureDetectorReplayConfiguration(config.detector, {
    timeoutMs: config.execution.options.timeoutMs,
  });
  if (hashReplayConfiguration(config) !== hashReplayConfiguration(current)) {
    throw new Error("Captured detector execution configuration is unsupported by this consumer");
  }
  return config;
}

export const ReplayEvidenceSchema = z
  .object({
    trace_id: z.string().min(1).max(64),
    spans_jsonl: z.string().min(1).max(DETECTOR_REPLAY_MAX_INPUT_CHARS),
    completeness: z.enum(["complete", "partial", "unknown"]),
    redacted: z.boolean().default(false),
  })
  .strict();
export type ReplayEvidence = z.infer<typeof ReplayEvidenceSchema>;
export type ReplayEvidenceResult =
  | { ok: true; evidence: ReplayEvidence; inputHash: string; spanCount: number }
  | { ok: false; error: string };

/** A trace ID is provenance, not permission to fetch live data. Never read expected/metadata labels. */
export function parseReplayEvidence(value: unknown): ReplayEvidenceResult {
  let decoded = value;
  try {
    if (typeof decoded === "string") decoded = JSON.parse(decoded);
  } catch {
    return { ok: false, error: "Frozen trace input is not valid JSON" };
  }
  const parsed = ReplayEvidenceSchema.safeParse(decoded);
  if (!parsed.success)
    return { ok: false, error: "Frozen trace input does not match the replay evidence envelope" };
  const evidence = parsed.data;
  if (evidence.completeness !== "complete" || evidence.redacted) {
    return {
      ok: false,
      error: "This detector replay requires a complete, non-redacted recorded trace",
    };
  }
  const spans: Array<Record<string, unknown>> = [];
  try {
    for (const line of evidence.spans_jsonl.split("\n")) {
      if (!line.trim()) continue;
      const row: unknown = JSON.parse(line);
      if (row === null || typeof row !== "object" || Array.isArray(row)) throw new Error();
      const span = row as Record<string, unknown>;
      if (typeof span.span_id !== "string" || !span.span_id) throw new Error();
      if (span.trace_id != null && span.trace_id !== evidence.trace_id) throw new Error();
      spans.push(span);
    }
  } catch {
    return { ok: false, error: "Recorded spans are malformed or belong to a different trace" };
  }
  if (spans.length === 0) return { ok: false, error: "Recorded trace contains no spans" };
  const ids = new Set(spans.map((span) => span.span_id));
  if (ids.size !== spans.length)
    return { ok: false, error: "Recorded trace contains duplicate span identities" };
  if (
    spans.some(
      (span) =>
        span.parent_span_id != null && span.parent_span_id !== "" && !ids.has(span.parent_span_id),
    )
  ) {
    return { ok: false, error: "Recorded trace is missing a referenced parent span" };
  }
  const parents = new Map(spans.map((span) => [span.span_id, span.parent_span_id]));
  for (const span of spans) {
    const seen = new Set<unknown>();
    let current: unknown = span.span_id;
    while (current != null && current !== "") {
      if (seen.has(current))
        return { ok: false, error: "Recorded trace contains cyclic span ancestry" };
      seen.add(current);
      current = parents.get(current);
    }
  }
  return { ok: true, evidence, inputHash: hashReplayValue(evidence), spanCount: spans.length };
}

/** Stable across enqueue retries, distinct across projects/runs/cases. No evidence is embedded. */
export function replayAttemptId(projectId: string, runId: string, caseId: string): string {
  return `replay_${hashReplayValue([projectId, runId, caseId])}`;
}
