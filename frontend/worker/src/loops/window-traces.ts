/** Counts customer traces from the trace list the Loop agent reads: a run's window check and the First look gate. */
import { MODEL_SPAN_KINDS, SpanKind } from "@traceroot/core";
import type { FirstLookStats } from "@traceroot/core/loops/pure";

const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
const CHECK_TIMEOUT_MS = 15_000;

/**
 * The start of a run's window: `lookbackHours` before `now`. A Loop's hours are
 * checked against LOOP_LIMITS.maxLookbackHours when it is saved, so they are used as stored.
 */
export function loopWindowStart(lookbackHours: number, now: Date): Date {
  return new Date(now.getTime() - lookbackHours * 3_600_000);
}

/**
 * GET the project's trace list with `params`, under the agent's own filters
 * (customer traffic only, offline evaluations left out).
 */
export async function fetchTraceList(
  projectId: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ data?: unknown; meta?: { total?: unknown } }> {
  const url = new URL(`/api/v1/projects/${encodeURIComponent(projectId)}/traces`, BACKEND_URL);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const res = await fetch(url.toString(), {
    headers: { "X-Internal-Secret": process.env.INTERNAL_API_SECRET || "" },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!res.ok) throw new Error(`The trace list answered HTTP ${res.status}`);
  return (await res.json()) as { data?: unknown; meta?: { total?: unknown } };
}

/**
 * True when the project has a customer trace that started in the window, false
 * when it has none. The window is left open at its end, so a trace that lands
 * between this check and the agent's start still counts.
 */
export async function windowHasTraces(
  projectId: string,
  lookbackHours: number,
  now: Date = new Date(),
): Promise<boolean> {
  const body = await fetchTraceList(projectId, {
    limit: "1",
    start_after: loopWindowStart(lookbackHours, now).toISOString(),
  });
  if (!Array.isArray(body.data)) throw new Error("The trace list answered without data");
  return body.data.length > 0;
}

/** What the First look gate reads: customer traces since `startAfter`, and those with a model or tool span. */
export async function firstLookStats(
  projectId: string,
  startAfter: Date,
  signal?: AbortSignal,
): Promise<FirstLookStats> {
  const total = async (filters?: object[]) => {
    const params: Record<string, string> = { limit: "1", start_after: startAfter.toISOString() };
    if (filters) params.filters = JSON.stringify(filters);
    const { meta } = await fetchTraceList(projectId, params, signal);
    if (typeof meta?.total !== "number") throw new Error("The trace list answered without a total");
    return meta.total;
  };
  const [traces, modelOrToolTraces] = await Promise.all([
    total(),
    total([{ field: "span_kind", op: "in", value: [...MODEL_SPAN_KINDS, SpanKind.TOOL] }]),
  ]);
  return { traces, modelOrToolTraces };
}
