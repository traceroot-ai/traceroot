/**
 * The trace counts a project's First look gate reads, from the backend's
 * internal route (customer traffic only, no evaluation traces). Server only.
 */
import { FIRST_LOOK, type FirstLookStats } from "./first-look.ts";

const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
const STATS_TIMEOUT_MS = 15_000;

/** Customer traces started after `startAfter` (counted up to FIRST_LOOK.spreadTraces), and whether any span is a model or tool call. */
export async function fetchFirstLookStats(
  projectId: string,
  startAfter: Date,
  signal?: AbortSignal,
): Promise<FirstLookStats> {
  const url = new URL(
    `/api/v1/internal/projects/${encodeURIComponent(projectId)}/first-look-stats`,
    BACKEND_URL,
  );
  url.searchParams.set("start_after", startAfter.toISOString());
  url.searchParams.set("trace_cap", String(FIRST_LOOK.spreadTraces));
  const res = await fetch(url.toString(), {
    headers: { "X-Internal-Secret": process.env.INTERNAL_API_SECRET || "" },
    signal: signal
      ? AbortSignal.any([AbortSignal.timeout(STATS_TIMEOUT_MS), signal])
      : AbortSignal.timeout(STATS_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`The first-look stats answered HTTP ${res.status}`);
  const body = (await res.json()) as { traces: number; has_llm_or_tool_spans: boolean };
  return { traces: body.traces, hasLlmOrToolSpans: body.has_llm_or_tool_spans };
}
