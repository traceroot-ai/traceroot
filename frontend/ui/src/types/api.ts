/**
 * Shared API types for traceroot UI
 */

import type { Role, SpanKind, SpanStatus } from "@traceroot/core";
import type { FilterValue } from "@/features/filters/registry";
import type { ApiKeyScope, MINTABLE_API_KEY_SCOPES } from "@/lib/api-key-scope";

export type { Role };

// Usage stats (cached, updated hourly by billing worker)
export interface UsageStats {
  traces: number;
  spans: number;
  tokens: number;
  updatedAt: string;
  /** Same rows as traces/spans, split by writer. Absent on workspaces not yet re-metered. */
  bySource?: Record<"user" | "detector" | "agent", { traces: number; spans: number }>;
  ai?: AIUsageData;
  rca?: RcaUsageData;
  detector?: DetectorUsageData;
  loop?: LoopUsageData;
}

// Workspace types
export interface Workspace {
  id: string;
  name: string;
  role: Role;
  // Public demo: new memberships are VIEWER; existing members retain their roles.
  // It is not one of the user's own workspaces.
  is_demo?: boolean;
  member_count?: number;
  project_count?: number;
  create_time: string;
  update_time?: string;
  last_ingested_at?: string | null;
  // Effective read window, including when billing details are hidden. Null means unlimited.
  retention_days?: number | null;
  // Billing fields
  billingPlan?: string;
  billingCustomerId?: string | null;
  billingSubscriptionId?: string | null;
  billingStatus?: string | null;
  currentUsage?: UsageStats | null;
  /** True when the Free plan has used up its Loop runs. */
  loopBlocked?: boolean;
}

export interface WorkspaceWithProjects extends Workspace {
  projects: Project[];
}

// Project types
export interface Project {
  id: string;
  workspace_id?: string;
  name: string;
  trace_ttl_days: number | null;
  rca_model?: string | null;
  rca_provider?: string | null;
  rca_source?: string | null;
  alert_emails?: string[];
  alert_window?: string;
  access_key_count?: number;
  delete_time?: string | null;
  create_time: string;
  update_time?: string;
  last_ingested_at?: string | null;
}

// Member types
export interface Member {
  id: string;
  user_id: string;
  email: string | null;
  name: string | null;
  role: Role;
  create_time: string;
}

// Invite types
export interface Invite {
  id: string;
  email: string;
  role: Role;
  invited_by: {
    id: string;
    email: string | null;
    name: string | null;
  } | null;
  create_time: string;
}

// Access key types
export type MintableAccessKeyScope = (typeof MINTABLE_API_KEY_SCOPES)[number];

export interface AccessKey {
  id: string;
  project_id?: string;
  key_hint: string;
  name: string | null;
  scope: ApiKeyScope;
  expire_time: string | null;
  last_use_time: string | null;
  create_time: string;
}

export interface AccessKeyCreatedResponse extends AccessKey {
  key: string; // Full key, only returned once at creation
}

// Trace types
export interface TraceListItem {
  trace_id: string;
  project_id: string;
  name: string;
  trace_start_time: string;
  user_id: string | null;
  session_id: string | null;
  span_count: number;
  duration_ms: number | null;
  error_count: number;
  input: string | null;
  output: string | null;
  total_input_tokens?: number;
  total_output_tokens?: number;
  total_cost?: number;
  /**
   * Trace-level metadata as an already-parsed map, the source for the list's single
   * Metadata cell.
   * Named for the ClickHouse column the backend selects (`metadata_map`), not the legacy
   * JSON blob (`metadata`) it is derived from. Optional so a payload from an older server
   * reads as "no metadata to show" rather than breaking the row.
   */
  metadata_map?: Record<string, string>;
}

export interface Span {
  span_id: string;
  trace_id: string;
  parent_span_id: string | null;
  name: string;
  span_kind: SpanKind;
  span_start_time: string;
  span_end_time: string | null;
  status: SpanStatus;
  status_message: string | null;
  // Exception class name stamped at ingest; "unknown" on ERROR spans without one.
  // "" when nothing was stamped: OK spans, and spans ingested before this column.
  error_type: string;
  model_name: string | null;
  cost: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  // Generic token breakdown map (cache_read_tokens, cache_write_tokens,
  // reasoning_tokens, …) — new provider dimensions appear here with no type change.
  usage_details?: Record<string, number>;
  // Per-category dollar breakdown: input_uncached_cost,
  // cache_read_cost, cache_write_cost, output_cost. Empty when no known prices.
  cost_details?: Record<string, number>;
  // I/O blobs are OPTIONAL on the cache span type: the trace-detail skeleton
  // omits them entirely (fetched per-span on demand via getSpanIO), while live
  // SSE spans still carry them. Both shapes flow through mergeSpans /
  // enrichSpansWithPending without a type error.
  input?: string | null;
  output?: string | null;
  metadata?: string | null;
  git_source_file: string | null;
  git_source_line: number | null;
  git_source_function: string | null;
  pending?: boolean;
}

/**
 * Full I/O payload for a single span, fetched on demand from
 * GET /projects/{projectId}/traces/{traceId}/spans/{spanId}/io.
 */
export interface SpanIO {
  span_id: string;
  trace_id: string;
  input: string | null;
  output: string | null;
  metadata: string | null;
}

export interface TraceDetail {
  trace_id: string;
  project_id: string;
  name: string;
  trace_start_time: string;
  user_id: string | null;
  session_id: string | null;
  git_ref: string | null;
  git_repo: string | null;
  environment: string;
  release: string | null;
  input: string | null;
  output: string | null;
  metadata: string | null;
  spans: Span[];
}

export interface TraceListResponse {
  data: TraceListItem[];
  meta: {
    page: number;
    limit: number;
    total: number;
  };
}

/**
 * A single trace-list filter predicate `{field, key?, op, value}` — the frontend mirror of
 * the backend predicate IR, serialized into the `?filters=` JSON array. Explicit scalar
 * operators: categorical `in` (a list of strings; the UI selects one),
 * numeric `eq`/`gt`/`gte`/`lt`/`lte` (a single number), and text `eq`/`contains` (a string).
 * A numeric range is two one-sided predicates the backend AND-combines.
 *
 * `key` is the metadata key slot: required on a field the registry marks `requires_key`
 * (`metadata` is the only one), absent on every other field. It reaches ClickHouse as a
 * bound parameter rather than an identifier, which is why any key the user types is safe
 * to query and an unrecognized one simply matches nothing.
 */
export type Predicate =
  | { field: string; key?: string; op: "in"; value: string[] }
  | { field: string; key?: string; op: "gt" | "gte" | "lt" | "lte"; value: number }
  | { field: string; key?: string; op: "eq"; value: number | string }
  | { field: string; key?: string; op: "contains"; value: string };

export type SortOrder = "asc" | "desc";

/** A list's column sort. The keys are the ones the list route accepts. */
export interface ListSort<K extends string = string> {
  key: K;
  order: SortOrder;
}

export type TraceSortKey = "timestamp" | "latency" | "spans" | "errors";
export type SessionSortKey = "timestamp" | "traces";
export type UserSortKey = "traces" | "last_activity";

export interface TraceQueryOptions {
  page?: number;
  limit?: number;
  name?: string;
  user_id?: string;
  session_id?: string;
  // Date range filtering
  start_after?: string; // ISO timestamp - filter traces after this time
  end_before?: string; // ISO timestamp - filter traces before this time
  // Multi-field keyword search (searches trace_id, name, session_id, user_id)
  search_query?: string;
  // Structured attribute filters, serialized as one URL-encoded JSON array.
  filters?: Predicate[];
  // Include offline-evaluation traces, which the backend excludes from the default
  // list. Keyed off the dedicated `is_evaluation` flag, not `environment`.
  include_evaluations?: boolean;
  // Server-side sort of the whole result; newest first when omitted.
  sort?: TraceSortKey;
  order?: SortOrder;
}

/**
 * One discovered metadata key with how many spans carried it inside the window.
 *
 * It IS the categorical distinct-value row — the backend serves both from one model, so
 * this is an alias rather than a copy that could silently drift out of step with it.
 */
export type MetadataKey = FilterValue;

/**
 * GET /traces/metadata-keys response — the discovery answer behind the metadata filter's
 * key combobox, its one consumer, frequency-ordered and capped.
 */
export interface MetadataKeysResponse {
  keys: MetadataKey[];
}

// Session types
export interface SessionListItem {
  session_id: string;
  trace_count: number;
  user_ids: string[];
  first_trace_time: string | null;
  last_trace_time: string | null;
  duration_ms: number | null;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  total_cost?: number | null;
  input: string | null;
  output: string | null;
}

export interface SessionListResponse {
  data: SessionListItem[];
  meta: { page: number; limit: number; total: number };
}

export interface SessionTraceItem {
  trace_id: string;
  name: string;
  trace_start_time: string;
  user_id: string | null;
  input: string | null;
  output: string | null;
  duration_ms: number | null;
  status: string;
}

export interface SessionDetailResponse {
  session_id: string;
  traces: SessionTraceItem[];
  user_ids: string[];
  trace_count: number;
  first_trace_time: string | null;
  last_trace_time: string | null;
  duration_ms: number | null;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  total_cost?: number | null;
}

export interface SessionQueryOptions {
  page?: number;
  limit?: number;
  search_query?: string;
  start_after?: string;
  end_before?: string;
  sort?: SessionSortKey;
  order?: SortOrder;
}

// AI token usage stats (nested in UsageStats.ai)
export interface AIUsageCategory {
  messages: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface AIUsageByModel extends AIUsageCategory {
  model: string;
  provider: string;
  isByok: boolean;
}

export interface AIUsageData {
  runsUsed: number;
  systemUsage: AIUsageCategory;
  byokUsage: AIUsageCategory;
  byModel: AIUsageByModel[];
}

// RCA run usage stats (nested in UsageStats.rca). Separate meter from AI runs.
// Mirrors the worker shape exactly. Optional on UsageStats — workspaces in
// transition may not have the field populated yet.
export interface RcaUsageData {
  runsUsed: number;
  systemTokenCost: number;
  systemInputTokens: number;
  systemOutputTokens: number;
  byModel: AIUsageByModel[];
  lastReportedUnits: number;
  lastReportedPeriodStart: string | null;
}

// Detector scan usage (nested in UsageStats.detector). Informational + 1.05× pass-through
// on system-source inference. scansRun counts BYOK + system; systemTokenCost / system*Tokens
// track only system-source. Detector scans have no quota — this is just a counter.
export interface DetectorUsageData {
  scansRun: number;
  systemTokenCost: number;
  systemInputTokens: number;
  systemOutputTokens: number;
  byModel: AIUsageByModel[];
  lastReportedUnits?: number;
  lastReportedPeriodStart?: string | null;
}

// Loop run usage (nested in UsageStats.loop). Same shape and rules as detector scans:
// runsUsed counts runs in which the agent replied (BYOK + system); the Free plan caps it.
export interface LoopUsageData {
  runsUsed: number;
  systemTokenCost: number;
  systemInputTokens: number;
  systemOutputTokens: number;
  byModel?: AIUsageByModel[];
  lastReportedUnits?: number;
  lastReportedPeriodStart?: string | null;
}

// Legacy aliases for backward compatibility
export type Organization = Workspace;
export type OrganizationWithProjects = WorkspaceWithProjects;
export type ApiKey = AccessKey;
export type ApiKeyCreatedResponse = AccessKeyCreatedResponse;
