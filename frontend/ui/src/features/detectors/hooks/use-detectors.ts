import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { broadcastQueryInvalidation } from "@/lib/cross-tab-sync";
import { ApiError } from "@/lib/api/client";
import type { DetectorType, RuleConfig } from "@traceroot/core/rule-detector";

export interface Detector {
  id: string;
  projectId: string;
  name: string;
  template: string;
  /** "llm": judged by the detection model with the prompt. "rule": spans checked against ruleConfig. */
  type: DetectorType;
  prompt: string;
  ruleConfig: RuleConfig | null;
  outputSchema: Array<{ name: string; type: string }>;
  sampleRate: number;
  enableRca: boolean;
  /** Group this detector's hits into signals. */
  enableSignals: boolean;
  detectionModel: string | null;
  detectionProvider: string | null;
  detectionSource: "system" | "byok" | null;
  createTime: string;
  updateTime: string;
  trigger?: {
    conditions: Array<{ field: string; op: string; value: unknown; key?: string }>;
  } | null;
}

interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
}

interface DetectorListQuery {
  page?: number;
  limit?: number;
  search_query?: string;
}

interface DetectorListResponse {
  data: Detector[];
  meta: PaginationMeta;
}

export interface CreateDetectorInput {
  name: string;
  template: string;
  /** Defaults to the template's type, else "llm". */
  type?: DetectorType;
  prompt: string;
  /** Required for a rule detector; refused for an LLM detector. */
  ruleConfig?: RuleConfig;
  outputSchema: Array<{ name: string; type: string }>;
  sampleRate?: number;
  enabled?: boolean;
  enableRca?: boolean;
  enableSignals?: boolean;
  triggerConditions?: Array<{ field: string; op: string; value: unknown; key?: string }>;
  detectionModel?: string;
  detectionProvider?: string;
  detectionSource?: "system" | "byok";
}

async function fetchDetectorList(
  projectId: string,
  query: DetectorListQuery = {},
): Promise<DetectorListResponse> {
  const params = new URLSearchParams();
  if (query.page !== undefined) params.set("page", String(query.page));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.search_query) params.set("search_query", query.search_query);

  const qs = params.toString();
  const url = `/api/projects/${projectId}/detectors${qs ? `?${qs}` : ""}`;
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res
      .json()
      .catch(() => ({ detail: `Failed to fetch detectors: ${res.status}` }));
    throw new ApiError(res.status, body.detail ?? `Failed to fetch detectors: ${res.status}`);
  }
  return res.json() as Promise<DetectorListResponse>;
}

async function fetchDetector(projectId: string, detectorId: string): Promise<Detector> {
  const res = await fetch(`/api/projects/${projectId}/detectors/${detectorId}`);
  if (!res.ok) throw new Error(`Failed to fetch detector: ${res.status}`);
  const data = (await res.json()) as { detector: Detector };
  return data.detector;
}

function extractErrorMessage(body: unknown, fallback: string): string {
  if (typeof body === "object" && body !== null) {
    const b = body as Record<string, unknown>;
    if (typeof b.error === "string") return b.error;
    if (typeof b.message === "string") return b.message;
    if (typeof b.detail === "string") return b.detail;
  }
  return fallback;
}

async function createDetector(projectId: string, input: CreateDetectorInput): Promise<Detector> {
  const res = await fetch(`/api/projects/${projectId}/detectors`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message = extractErrorMessage(body, `Failed to create detector: ${res.status}`);
    throw new ApiError(res.status, message);
  }
  const data = (await res.json()) as { detector: Detector };
  return data.detector;
}

export interface UpdateDetectorInput {
  name?: string;
  prompt?: string;
  sampleRate?: number;
  enabled?: boolean;
  enableRca?: boolean;
  enableSignals?: boolean;
  triggerConditions?: Array<{ field: string; op: string; value: unknown; key?: string }>;
  detectionModel?: string;
  detectionProvider?: string;
  detectionSource?: "system" | "byok";
  /** Rule detectors only. */
  ruleConfig?: RuleConfig;
}

async function updateDetector(
  projectId: string,
  detectorId: string,
  input: UpdateDetectorInput,
): Promise<Detector> {
  const res = await fetch(`/api/projects/${projectId}/detectors/${detectorId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message = extractErrorMessage(body, `Failed to update detector: ${res.status}`);
    throw new ApiError(res.status, message);
  }
  const data = (await res.json()) as { detector: Detector };
  return data.detector;
}

async function deleteDetector(projectId: string, detectorId: string): Promise<void> {
  const res = await fetch(`/api/projects/${projectId}/detectors/${detectorId}`, {
    method: "DELETE",
  });
  if (!res.ok) throw new Error(`Failed to delete detector: ${res.status}`);
}

/** List detectors for the list page (paginated, optional search). */
export function useDetectorList(projectId: string, query: DetectorListQuery = {}) {
  return useQuery({
    queryKey: [
      "detectors",
      "list",
      projectId,
      query.page ?? 0,
      query.limit ?? 50,
      query.search_query ?? null,
    ],
    queryFn: () => fetchDetectorList(projectId, query),
    enabled: !!projectId,
    placeholderData: (prev) => prev,
  });
}

/** Just the id and name the Signals page's Detector filter needs. */
export interface DetectorNameItem {
  id: string;
  name: string;
}

/**
 * Every detector's id and name, paging through the list endpoint (which caps
 * `limit` at 200) so a project with more detectors than that still gets a
 * complete filter. Reads page 0 first for `meta.total`, then the rest in
 * parallel; the endpoint's own page is unaffected.
 */
async function fetchAllDetectorNames(projectId: string): Promise<DetectorNameItem[]> {
  const limit = 200;
  const first = await fetchDetectorList(projectId, { page: 0, limit });
  const pageCount = Math.ceil(first.meta.total / limit);
  const rest = await Promise.all(
    Array.from({ length: Math.max(pageCount - 1, 0) }, (_, i) =>
      fetchDetectorList(projectId, { page: i + 1, limit }),
    ),
  );
  return [first, ...rest].flatMap((page) => page.data.map((d) => ({ id: d.id, name: d.name })));
}

/** Every detector's name in the project, for the Signals page's Detector filter options. */
export function useAllDetectorNames(projectId: string) {
  return useQuery({
    queryKey: ["detectors", "allNames", projectId],
    queryFn: () => fetchAllDetectorNames(projectId),
    enabled: !!projectId,
    staleTime: 60_000,
  });
}

/** Look up a single detector by ID (used by detail page + edit panel). */
export function useDetector(projectId: string, detectorId: string) {
  return useQuery({
    queryKey: ["detectors", "byId", projectId, detectorId],
    queryFn: () => fetchDetector(projectId, detectorId),
    enabled: !!projectId && !!detectorId,
  });
}

interface DetectorCountsItem {
  finding_count: number;
  run_count: number;
  agent_run_count: number;
}

async function fetchDetectorCounts(
  projectId: string,
  startAfter: string,
  endBefore?: string,
): Promise<Record<string, DetectorCountsItem>> {
  const params = new URLSearchParams({ start_after: startAfter });
  if (endBefore) params.set("end_before", endBefore);
  const res = await fetch(`/api/projects/${projectId}/detector-counts?${params.toString()}`);
  if (!res.ok) {
    const body = await res
      .json()
      .catch(() => ({ detail: `Failed to fetch detector counts: ${res.status}` }));
    throw new ApiError(res.status, body.detail ?? `Failed to fetch detector counts: ${res.status}`);
  }
  const body = (await res.json()) as { data: Record<string, DetectorCountsItem> };
  return body.data;
}

/** Aggregated finding, judge-run and agent-run counts for a project + window. */
export function useDetectorCounts(
  projectId: string,
  opts: { start_after?: string; end_before?: string },
) {
  return useQuery({
    queryKey: ["detectors", "counts", projectId, opts.start_after ?? null, opts.end_before ?? null],
    queryFn: () => fetchDetectorCounts(projectId, opts.start_after!, opts.end_before),
    enabled: !!projectId && !!opts.start_after,
    staleTime: 30_000,
  });
}

/**
 * After a detector changes: its lists, and the Signals page's setup check,
 * which reads how far the project's detectors are set up.
 */
function invalidateDetectorReads(queryClient: QueryClient, projectId: string) {
  for (const queryKey of [["detectors"], ["signals", "setup", projectId]]) {
    void queryClient.invalidateQueries({ queryKey });
    broadcastQueryInvalidation(queryKey);
  }
}

export function useCreateDetector(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateDetectorInput) => createDetector(projectId, input),
    onSuccess: () => invalidateDetectorReads(queryClient, projectId),
  });
}

export function useUpdateDetector(projectId: string, detectorId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateDetectorInput) => updateDetector(projectId, detectorId, input),
    onSuccess: () => invalidateDetectorReads(queryClient, projectId),
  });
}

export function useDeleteDetector(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (detectorId: string) => deleteDetector(projectId, detectorId),
    onSuccess: () => invalidateDetectorReads(queryClient, projectId),
  });
}
