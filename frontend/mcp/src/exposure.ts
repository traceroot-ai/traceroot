import { REGISTRY, toolAnnotations, type RegistryEntry } from "@traceroot-ai/tools";
import { FEEDBACK_TOOL_NAME } from "./feedback.js";

/**
 * The tools this surface exposes. The registry decides what a tool is; these
 * lists decide which of them an MCP client sees, as the CLI's placement map
 * does for commands. Every connection sees these reads: `exposedEntries`
 * admits only tools whose registry annotations say they read. A connection the
 * user let make changes also sees EXPOSED_WRITE_TOOLS.
 */
export const EXPOSED_TOOLS = [
  "get_dashboard",
  "get_dashboard_data",
  "get_dataset",
  "get_dataset_version",
  "get_detector",
  "get_evaluation_run",
  "get_finding",
  "get_finding_by_trace",
  "get_session",
  "get_signal",
  "get_sql_schema",
  "get_trace",
  "get_widget",
  "get_widget_data",
  "get_alert",
  "list_alerts",
  "list_dashboards",
  "list_dataset_versions",
  "list_datasets",
  "list_detectors",
  "list_evaluation_runs",
  "list_evaluations",
  "list_findings",
  "list_sessions",
  "list_signals",
  "list_traces",
  "run_sql",
  "run_widget_query",
] as const;

export type ExposedTool = (typeof EXPOSED_TOOLS)[number];

/**
 * The writes, listed only to a connection whose credential check answers
 * `can_write: true` (the user turned on "Allow changes" for it): the same three
 * the backend accepts a write-scoped OAuth token on. `exposedWriteEntries`
 * admits only project writes that ask for the user's confirmation and need the
 * MEMBER role, and the server fills each one's project from the credential.
 */
export const EXPOSED_WRITE_TOOLS = [
  "set_signal_status",
  "create_detector",
  "create_widget",
] as const;

export type ExposedWriteTool = (typeof EXPOSED_WRITE_TOOLS)[number];

const NOT_IN_FIRST_SET = "A project write outside the three offered over MCP so far";
const DELETE =
  'A delete: approvalClass "approval" needs a confirmation step this server does not have, so it fails closed';
const NOT_PROJECT = "Workspace or account scope, and a connection is granted one project";

/**
 * Every other registry write, with the reason this server does not offer it.
 * A registry write must be in this map or in EXPOSED_WRITE_TOOLS, never both
 * (`writeCoverageGaps`), so a new write is a decision rather than a default.
 */
export const NOT_ON_MCP: Readonly<Record<string, string>> = {
  create_alert: NOT_IN_FIRST_SET,
  create_dashboard: NOT_IN_FIRST_SET,
  create_loop: NOT_IN_FIRST_SET,
  set_alert_status: NOT_IN_FIRST_SET,
  set_loop_status: NOT_IN_FIRST_SET,
  update_alert: NOT_IN_FIRST_SET,
  update_dashboard: NOT_IN_FIRST_SET,
  update_detector: NOT_IN_FIRST_SET,
  update_loop: NOT_IN_FIRST_SET,
  update_widget: NOT_IN_FIRST_SET,
  run_loop: "Starts a Loop's agent run at once; not offered over MCP",
  delete_alert: DELETE,
  delete_dashboard: DELETE,
  delete_detector: DELETE,
  delete_loop: DELETE,
  delete_widget: DELETE,
  delete_project: DELETE,
  delete_workspace: DELETE,
  create_project: NOT_PROJECT,
  create_workspace: NOT_PROJECT,
  update_project: NOT_PROJECT,
  update_workspace: NOT_PROJECT,
};

/**
 * Tools this server implements itself, outside the registry. submit_feedback
 * writes nothing in TraceRoot; it posts the feedback to the team
 * (feedback.ts), so every connection has it. The registry may not define one
 * of these names, so the exception can never admit a registry tool.
 */
export const SERVER_LOCAL_TOOLS = [FEEDBACK_TOOL_NAME] as const;

/**
 * Params hidden on every exposed tool. The credential already fixes the
 * project: a read takes it from there and the backend rejects a project_id
 * that disagrees, and the server fills a write's from the verified credential.
 */
export const SURFACE_HIDDEN_PARAMS: readonly string[] = ["project_id"];

/**
 * Resolve the exposed names to registry entries, failing on any that is
 * unknown or not a read. "A read" is the entry's own annotation (a GET, or a
 * POST its curation marks readOnly), never a list kept here.
 */
export function exposedEntries(
  registry: readonly RegistryEntry[] = REGISTRY,
  names: readonly string[] = EXPOSED_TOOLS,
): RegistryEntry[] {
  const byName = new Map(registry.map((entry) => [entry.name, entry]));
  for (const name of SERVER_LOCAL_TOOLS) {
    if (byName.has(name)) {
      throw new Error(`Registry tool "${name}" has the name of a server-local tool`);
    }
  }
  return names.map((name) => {
    const entry = byName.get(name);
    if (entry === undefined) {
      throw new Error(`Exposed tool "${name}" is not in the registry`);
    }
    const { readOnlyHint, destructiveHint } = toolAnnotations(entry);
    if (!readOnlyHint || destructiveHint) {
      throw new Error(
        `Exposed tool "${name}" is not annotated read-only; a write belongs in EXPOSED_WRITE_TOOLS`,
      );
    }
    return entry;
  });
}

/**
 * Resolve the exposed writes to registry entries, failing on any that is
 * unknown, or is not a project write that asks for confirmation and needs the
 * MEMBER role: the only kind the backend lets a write-scoped connection make.
 * As with the reads, the judgment is the entry's own policy and annotations.
 */
export function exposedWriteEntries(
  registry: readonly RegistryEntry[] = REGISTRY,
  names: readonly string[] = EXPOSED_WRITE_TOOLS,
): RegistryEntry[] {
  const byName = new Map(registry.map((entry) => [entry.name, entry]));
  return names.map((name) => {
    const entry = byName.get(name);
    if (entry === undefined) {
      throw new Error(`Exposed write "${name}" is not in the registry`);
    }
    const { readOnlyHint, destructiveHint } = toolAnnotations(entry);
    const { tenancy, approvalClass, minRole } = entry.policy ?? {};
    if (
      readOnlyHint ||
      destructiveHint ||
      tenancy !== "project" ||
      approvalClass !== "confirm" ||
      minRole !== "MEMBER"
    ) {
      throw new Error(
        `Exposed write "${name}" is not a project write that asks first and needs MEMBER ` +
          `(policy ${JSON.stringify(entry.policy ?? null)}, method ${entry.method})`,
      );
    }
    return entry;
  });
}

/**
 * What the two write lists leave unaccounted for: a registry write in neither
 * or in both, a NOT_ON_MCP name that is no registry write, and a refusal with
 * no reason. Empty when every write is placed exactly once.
 */
export function writeCoverageGaps(
  registry: readonly RegistryEntry[] = REGISTRY,
  exposed: readonly string[] = EXPOSED_WRITE_TOOLS,
  notOnMcp: Readonly<Record<string, string>> = NOT_ON_MCP,
): string[] {
  const writes = new Set(
    registry.filter((entry) => !toolAnnotations(entry).readOnlyHint).map((entry) => entry.name),
  );
  const offered = new Set(exposed);
  const gaps: string[] = [];
  for (const name of writes) {
    const refused = Object.hasOwn(notOnMcp, name);
    if (offered.has(name) && refused) {
      gaps.push(`${name}: both exposed and in NOT_ON_MCP; keep it in one`);
    } else if (!offered.has(name) && !refused) {
      gaps.push(
        `${name}: a registry write in neither EXPOSED_WRITE_TOOLS nor NOT_ON_MCP; place it`,
      );
    } else if (refused && notOnMcp[name].trim() === "") {
      gaps.push(`${name}: in NOT_ON_MCP without a reason`);
    }
  }
  for (const name of Object.keys(notOnMcp)) {
    if (!writes.has(name)) gaps.push(`${name}: in NOT_ON_MCP but not a registry write`);
  }
  return gaps;
}
