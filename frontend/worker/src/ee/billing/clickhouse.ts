/**
 * Usage API client - calls Python backend for ClickHouse queries.
 */

// Backend internal API base URL
const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";

/**
 * Make an authenticated request to the internal backend API. With `timeoutMs`
 * the request is aborted after that long; billing's own reads pass none.
 */
async function internalApiRequest<T>(
  path: string,
  params?: Record<string, string>,
  timeoutMs?: number,
): Promise<T> {
  const url = new URL(path, BACKEND_URL);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
  }

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "X-Internal-Secret": INTERNAL_API_SECRET,
    },
    signal: timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Backend API error: ${response.status} - ${errorText}`);
  }

  return response.json() as Promise<T>;
}

/** The writers a span or trace is billed under, in the order usage is shown. */
export const USAGE_SOURCES = ["user", "detector", "agent"] as const;

export type SourceBreakdown = Record<
  (typeof USAGE_SOURCES)[number],
  { traces: number; spans: number }
>;

function emptyBreakdown(): SourceBreakdown {
  return {
    user: { traces: 0, spans: 0 },
    detector: { traces: 0, spans: 0 },
    agent: { traces: 0, spans: 0 },
  };
}

/**
 * Get detailed usage (traces, spans, detector runs) for a workspace.
 * Detector runs are counted from ClickHouse `detector_runs` so the billing
 * cron is the single source of truth — matching how spans/AI runs work.
 * The backend always seeds all three `by_source` buckets, so the breakdown
 * is returned as-is. It leaves out the runs of Loop detectors (a Loop's
 * findings), which are metered as loop runs.
 */
export async function getWorkspaceUsageDetails(params: {
  projectIds: string[];
  start: Date;
  end: Date;
  timeoutMs?: number;
}): Promise<{ traces: number; spans: number; detectorRuns: number; bySource: SourceBreakdown }> {
  if (params.projectIds.length === 0) {
    return { traces: 0, spans: 0, detectorRuns: 0, bySource: emptyBreakdown() };
  }

  const result = await internalApiRequest<{
    traces: number;
    spans: number;
    detector_runs: number;
    by_source: SourceBreakdown;
  }>(
    "/api/v1/internal/usage/details",
    {
      project_ids: params.projectIds.join(","),
      start: params.start.toISOString(),
      end: params.end.toISOString(),
    },
    params.timeoutMs,
  );

  return {
    traces: result.traces,
    spans: result.spans,
    detectorRuns: result.detector_runs ?? 0,
    bySource: result.by_source,
  };
}

export type UsageLogCount = {
  projectId: string;
  source: string;
  traces: number;
  spans: number;
};

/** Of the ids counted for a project, those the log also holds from before the lookback. */
export type UsageLogRepeat = Omit<UsageLogCount, "source">;

/**
 * New traces and spans per project and source in [start, end), read from the
 * append-only usage log. An id counts unless the log already holds it from the
 * 24 hours before `start`. With `repeats`, it also returns how many of those ids
 * the log holds from before the lookback (a heavier read); otherwise `repeats`
 * is null.
 */
export async function getUsageLogCounts(params: {
  start: Date;
  end: Date;
  repeats?: boolean;
  timeoutMs?: number;
}): Promise<{ counts: UsageLogCount[]; repeats: UsageLogRepeat[] | null }> {
  const query: Record<string, string> = {
    start: params.start.toISOString(),
    end: params.end.toISOString(),
  };
  if (params.repeats) query.repeats = "true";
  const result = await internalApiRequest<{
    counts: { project_id: string; source: string; traces: number; spans: number }[];
    repeats: { project_id: string; traces: number; spans: number }[] | null;
  }>("/api/v1/internal/usage/log", query, params.timeoutMs);

  return {
    counts: result.counts.map((c) => ({
      projectId: c.project_id,
      source: c.source,
      traces: c.traces,
      spans: c.spans,
    })),
    repeats:
      result.repeats?.map((r) => ({ projectId: r.project_id, traces: r.traces, spans: r.spans })) ??
      null,
  };
}

/**
 * No-op for API client (no connection to close).
 */
export async function closeClickHouseClient(): Promise<void> {
  // No-op - using HTTP API, no persistent connection
}
