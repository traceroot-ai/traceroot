/**
 * The parity mapping: for each of the 28 exposed reads, the MCP arguments, and
 * the baseline it is compared with. 24 tools are compared with a `traceroot-cli`
 * command (`traceroot ... --json`); 4 have no CLI command and are compared with
 * a plain HTTP request to the public API, written here without `dispatch()` so
 * the registry engine is never compared with itself. The 3 writes, in
 * WRITE_CASES, are compared with plain HTTP too.
 *
 * Only the normalisations in NORMALISE may differ between the two sides; any
 * other difference is a FAIL.
 */

/** The fixed window shared by every windowed call, so no response echoes a moving "now". */
export interface Window {
  start: string;
  end: string;
}

/** The ids a run found to call with, each absent when the stack has none. */
export interface Seeds extends Window {
  traceId?: string;
  sessionId?: string;
  findingId?: string;
  findingTraceId?: string;
  signalId?: string;
  detectorId?: string;
  alertId?: string;
  dashboardId?: string;
  widgetId?: string;
  datasetId?: string;
  versionId?: string;
  runId?: string;
  /** The credential's project, from the credential check; seeded only for a run with writes. */
  projectId?: string;
}

export type SeedId = Exclude<keyof Seeds, keyof Window>;

export interface HttpBaseline {
  method: "GET" | "POST" | "PATCH";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

/** Built from the case's seed value (`""` for a case with no seed) and the run's seeds, the window among them. */
type Build<T> = (id: string, seeds: Seeds) => T;

export interface ParityCase {
  /** Row label; `get_trace` appears twice (default and fields=full). */
  label: string;
  tool: string;
  /** The id this call needs; when the run found none, the case is SKIPPED, never passed. */
  seed?: SeedId;
  args: Build<Record<string, unknown>>;
  /** CLI argv after `traceroot`, or the HTTP request when the tool has no CLI command. */
  baseline: { cli: Build<string[]> } | { http: Build<HttpBaseline> };
  /** Names of NORMALISE entries applied to the baseline (CLI or HTTP) side. */
  normaliseBaseline?: (keyof typeof NORMALISE)[];
  /** Names of NORMALISE entries applied to both sides. */
  normaliseBoth?: (keyof typeof NORMALISE)[];
}

/**
 * The fixed allow-list: the paths each entry removes, where the two sides
 * legitimately disagree; there is no other tolerance. `data[].input` removes
 * `input` from each row of `data`.
 */
export const NORMALISE = {
  // The CLI's list output adds the page size it printed and the window it
  // described (alerts list adds only the count).
  "cli-list-envelope": ["count", "range"],
  // `traces get` also looks the trace's finding up, best effort, and adds it.
  "cli-finding": ["finding"],
  // MCP withholds trace-level content by default (the content-withholding
  // decision); fields=full returns it.
  "mcp-withheld": ["input", "output", "metadata"],
  // A query reports how long it took.
  "elapsed-ms": ["elapsed_ms"],
  // MCP lists traces as summaries; get_trace returns one trace's content.
  "mcp-compact-list": ["data[].input", "data[].output", "data[].metadata_map"],
  // Likewise for the traces of one session.
  "mcp-compact-session": ["traces[].input", "traces[].output", "traces[].metadata"],
} as const;

const window = (w: Window) => ({ start_time: w.start, end_time: w.end });
const cliWindow = (w: Window) => ["--start-time", w.start, "--end-time", w.end];

export const CASES: ParityCase[] = [
  {
    label: "list_traces",
    tool: "list_traces",
    args: () => ({ limit: 5 }),
    baseline: { cli: () => ["traces", "list", "--limit", "5"] },
    normaliseBaseline: ["cli-list-envelope", "mcp-compact-list"],
  },
  {
    label: "get_trace",
    tool: "get_trace",
    seed: "traceId",
    args: (id) => ({ trace_id: id }),
    baseline: { cli: (id) => ["traces", "get", id] },
    normaliseBaseline: ["cli-finding", "mcp-withheld"],
  },
  {
    label: "get_trace (fields=full)",
    tool: "get_trace",
    seed: "traceId",
    args: (id) => ({ trace_id: id, fields: "full" }),
    baseline: { cli: (id) => ["traces", "get", id, "--fields", "full"] },
    normaliseBaseline: ["cli-finding"],
  },
  {
    label: "list_sessions",
    tool: "list_sessions",
    args: () => ({ limit: 5 }),
    baseline: { http: () => ({ method: "GET", path: "/sessions", query: { limit: "5" } }) },
  },
  {
    label: "get_session",
    tool: "get_session",
    seed: "sessionId",
    args: (id) => ({ session_id: id }),
    baseline: { http: (id) => ({ method: "GET", path: `/sessions/${id}` }) },
    normaliseBaseline: ["mcp-compact-session"],
  },
  {
    label: "list_findings",
    tool: "list_findings",
    args: () => ({ limit: 5 }),
    baseline: { cli: () => ["findings", "list", "--limit", "5"] },
    normaliseBaseline: ["cli-list-envelope"],
  },
  {
    label: "get_finding",
    tool: "get_finding",
    seed: "findingId",
    args: (id) => ({ finding_id: id }),
    baseline: { cli: (id) => ["findings", "get", id] },
  },
  {
    label: "get_finding_by_trace",
    tool: "get_finding_by_trace",
    seed: "findingTraceId",
    args: (id) => ({ trace_id: id }),
    baseline: { cli: (id) => ["findings", "get", "--trace", id] },
  },
  {
    label: "list_signals",
    tool: "list_signals",
    args: () => ({ limit: 5 }),
    baseline: { cli: () => ["signals", "list", "--limit", "5"] },
    normaliseBaseline: ["cli-list-envelope"],
  },
  {
    label: "get_signal",
    tool: "get_signal",
    seed: "signalId",
    args: (id) => ({ signal_id: id }),
    baseline: { cli: (id) => ["signals", "get", id] },
  },
  {
    label: "list_detectors",
    tool: "list_detectors",
    args: () => ({ limit: 5 }),
    baseline: { cli: () => ["detectors", "list", "--limit", "5"] },
    normaliseBaseline: ["cli-list-envelope"],
  },
  {
    label: "get_detector",
    tool: "get_detector",
    seed: "detectorId",
    args: (id) => ({ detector_id: id }),
    baseline: { cli: (id) => ["detectors", "get", id] },
  },
  {
    label: "list_alerts",
    tool: "list_alerts",
    args: () => ({ limit: 5 }),
    baseline: { cli: () => ["alerts", "list", "--limit", "5"] },
    normaliseBaseline: ["cli-list-envelope"],
  },
  {
    label: "get_alert",
    tool: "get_alert",
    seed: "alertId",
    args: (id) => ({ alert_id: id }),
    baseline: { cli: (id) => ["alerts", "get", id] },
  },
  {
    label: "list_dashboards",
    tool: "list_dashboards",
    args: () => ({}),
    baseline: { cli: () => ["dashboards", "list"] },
  },
  {
    label: "get_dashboard",
    tool: "get_dashboard",
    seed: "dashboardId",
    args: (id) => ({ dashboard_id: id }),
    baseline: { cli: (id) => ["dashboards", "get", id] },
  },
  {
    label: "get_dashboard_data",
    tool: "get_dashboard_data",
    seed: "dashboardId",
    args: (id, w) => ({ dashboard_id: id, ...window(w) }),
    baseline: {
      http: (id, w) => ({ method: "GET", path: `/dashboards/${id}/data`, query: window(w) }),
    },
  },
  {
    label: "run_widget_query",
    tool: "run_widget_query",
    args: (_, w) => ({ spec: WIDGET_SPEC, ...window(w) }),
    baseline: {
      http: (_, w) => ({
        method: "POST",
        path: "/widgets/query",
        body: { spec: WIDGET_SPEC, ...window(w) },
      }),
    },
  },
  {
    label: "get_widget",
    tool: "get_widget",
    seed: "widgetId",
    args: (id) => ({ widget_id: id }),
    baseline: { cli: (id) => ["widgets", "get", id] },
  },
  {
    label: "get_widget_data",
    tool: "get_widget_data",
    seed: "widgetId",
    args: (id, w) => ({ widget_id: id, ...window(w) }),
    baseline: { cli: (id, w) => ["widgets", "data", id, ...cliWindow(w)] },
  },
  {
    label: "list_evaluations",
    tool: "list_evaluations",
    args: () => ({ limit: 5 }),
    baseline: { cli: () => ["evals", "list", "--limit", "5"] },
  },
  {
    label: "list_evaluation_runs",
    tool: "list_evaluation_runs",
    args: () => ({ limit: 5 }),
    baseline: { cli: () => ["evals", "runs", "list", "--limit", "5"] },
  },
  {
    label: "get_evaluation_run",
    tool: "get_evaluation_run",
    seed: "runId",
    args: (id) => ({ run_id: id }),
    baseline: { cli: (id) => ["evals", "runs", "get", id] },
  },
  {
    label: "list_datasets",
    tool: "list_datasets",
    args: () => ({ limit: 5 }),
    baseline: { cli: () => ["datasets", "list", "--limit", "5"] },
  },
  {
    label: "get_dataset",
    tool: "get_dataset",
    seed: "datasetId",
    args: (id) => ({ dataset_id: id }),
    baseline: { cli: (id) => ["datasets", "get", id] },
  },
  {
    label: "list_dataset_versions",
    tool: "list_dataset_versions",
    seed: "datasetId",
    args: (id) => ({ dataset_id: id, limit: 5 }),
    baseline: { cli: (id) => ["datasets", "versions", "list", id, "--limit", "5"] },
  },
  {
    label: "get_dataset_version",
    tool: "get_dataset_version",
    seed: "versionId",
    args: (id) => ({ version_id: id, limit: 5 }),
    baseline: { cli: (id) => ["datasets", "versions", "get", id, "--limit", "5"] },
  },
  {
    label: "run_sql",
    tool: "run_sql",
    args: () => ({ query: SQL }),
    baseline: { cli: () => ["sql", SQL] },
    normaliseBoth: ["elapsed-ms"],
  },
  {
    label: "get_sql_schema",
    tool: "get_sql_schema",
    args: () => ({}),
    baseline: { cli: () => ["sql", "schema"] },
  },
];

const SQL = "SELECT count() AS n FROM traces";

const WIDGET_SPEC = {
  view: "spans",
  filters: [],
  metric: { measure: "cost", agg: "sum" },
  breakdown: "model_name",
  display: { type: "bar" },
};

const RESOLVE = { status: "resolved", reason: "fixed_elsewhere" };
const DETECTOR = { name: "Parity check", template: "failure" };
const WIDGET = { title: "Cost by model", type: "query", spec: WIDGET_SPEC };

/**
 * The writes, each compared with a plain HTTP request that names the project
 * itself while the MCP call names none, so a pass means the server sent the
 * credential's project. The pinned CLI has no write commands. They change
 * data, so a run makes them only when asked to (`writes`), on a connection that
 * can write: the mock, or a throwaway project.
 */
export const WRITE_CASES: ParityCase[] = [
  {
    label: "set_signal_status",
    tool: "set_signal_status",
    seed: "signalId",
    args: (id) => ({ signal_id: id, ...RESOLVE }),
    baseline: {
      http: (id, s) => ({
        method: "PATCH",
        path: `/signals/${id}/status`,
        body: { project_id: s.projectId, ...RESOLVE },
      }),
    },
  },
  {
    label: "create_detector",
    tool: "create_detector",
    seed: "projectId",
    args: () => DETECTOR,
    baseline: {
      http: (projectId) => ({
        method: "POST",
        path: "/detectors",
        body: { project_id: projectId, ...DETECTOR },
      }),
    },
  },
  {
    label: "create_widget",
    tool: "create_widget",
    seed: "dashboardId",
    args: (id) => ({ dashboard_id: id, ...WIDGET }),
    baseline: {
      http: (id, s) => ({
        method: "POST",
        path: "/widgets",
        body: { project_id: s.projectId, dashboard_id: id, ...WIDGET },
      }),
    },
  },
];

/**
 * What a full run leaves uncovered: an exposed tool no case judged, and a case
 * for a tool that is not exposed. Either fails the run, so dropping a case or
 * exposing a tool without one cannot pass quietly.
 */
export function coverageGaps(exposed: readonly string[], judged: Iterable<string>): string[] {
  const seen = new Set(judged);
  return [
    ...exposed
      .filter((tool) => !seen.has(tool))
      .map((tool) => `${tool}: exposed but has no parity verdict; add a case`),
    ...[...seen]
      .filter((tool) => !exposed.includes(tool))
      .map((tool) => `${tool}: has a parity case but is not exposed`),
  ];
}
