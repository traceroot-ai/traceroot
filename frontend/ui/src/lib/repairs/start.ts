/**
 * Server-side helpers for starting a repair attempt: the agent service's start
 * check, and the check that the failure being repaired exists in this project.
 *
 * The agent service owns the repair recipe, the harness allowlist and the toolchain
 * pins, so it checks a start; this web app only forwards the member's request. An
 * agent built before repairs (no capability route, or another protocol) makes the
 * start unavailable: there is no fallback to a chat session.
 */
import { agentRequestHeaders } from "@traceroot/core/agent-service";
import {
  agentSupportsRepair,
  REPAIR_CAPABILITIES_PATH,
  REPAIR_CHECK_OPERATION,
  RepairStartCheckSchema,
  type RepairAttemptInputV1,
  type RepairStartCheck,
  type RepairStartCheckRequest,
} from "@traceroot/core/repair-attempts";
import { env } from "@/env";

const AGENT_SERVICE_URL = () => process.env.AGENT_SERVICE_URL || "http://localhost:8100";
const BACKEND_URL = () => process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
/** Reading a repository and its workflows can take a while; a hung agent must not hold the request. */
const CHECK_TIMEOUT_MS = 120_000;

export type AgentStartCheck =
  | { kind: "check"; check: RepairStartCheck }
  /** `agent_unsupported` is an agent without repairs; `agent_unavailable` may pass on a retry. */
  | { kind: "unavailable"; reason: "agent_unsupported" | "agent_unavailable"; detail: string };

const unavailable = (detail: string): AgentStartCheck => ({
  kind: "unavailable",
  reason: "agent_unavailable",
  detail,
});

/** Ask the agent service to check a start at a base commit, for this member. */
export async function checkStartWithAgent(params: {
  projectId: string;
  userId: string;
  workspaceId: string;
  request: RepairStartCheckRequest;
}): Promise<AgentStartCheck> {
  const headers = agentRequestHeaders({ userId: params.userId, workspaceId: params.workspaceId });
  let caps: Response;
  try {
    caps = await fetch(`${AGENT_SERVICE_URL()}${REPAIR_CAPABILITIES_PATH}`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return unavailable("The agent service is unreachable");
  }
  // An agent built before repairs has no such route; any other failure is an outage.
  if (!caps.ok && caps.status !== 404) {
    return unavailable(`The agent service answered HTTP ${caps.status} for its capabilities`);
  }
  let supported = false;
  if (caps.ok) {
    try {
      supported = agentSupportsRepair(await caps.json(), REPAIR_CHECK_OPERATION);
    } catch {
      return unavailable("The agent service's capabilities are unreadable");
    }
  }
  if (!supported) {
    return {
      kind: "unavailable",
      reason: "agent_unsupported",
      detail: "The agent service does not support repairs",
    };
  }
  let res: Response;
  try {
    res = await fetch(
      `${AGENT_SERVICE_URL()}/api/v1/projects/${encodeURIComponent(params.projectId)}/repair/check`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(params.request),
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      },
    );
  } catch {
    return unavailable("The agent service did not answer the start check");
  }
  if (!res.ok) {
    return unavailable(`The agent service refused the start check (HTTP ${res.status})`);
  }
  const parsed = RepairStartCheckSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) {
    return unavailable("The agent service's start check is unreadable");
  }
  return { kind: "check", check: parsed.data };
}

export type SourceCheck =
  | { ok: true; traceStartTime: Date }
  | { ok: false; status: 404 | 502; error: string };

const UNCHECKED: SourceCheck = { ok: false, status: 502, error: "Could not check the trace" };

/**
 * The failure an attempt names must exist in this project: the trace (one bounded
 * read, which also says when the trace started, so the attempt's copy of it ages from
 * there), and its finding on that trace when a finding is named. A signal is checked
 * by the attempt store.
 */
export async function checkRepairSource(
  projectId: string,
  source: RepairAttemptInputV1["source"],
): Promise<SourceCheck> {
  const qs = new URLSearchParams({ project_id: projectId });
  const trace = encodeURIComponent(source.traceId);
  const get = (path: string) =>
    fetch(`${BACKEND_URL()}/api/v1/internal/traces/${trace}/${path}?${qs}`, {
      headers: { "X-Internal-Secret": env.INTERNAL_API_SECRET || "" },
      signal: AbortSignal.timeout(30_000),
    });

  let res: Response;
  try {
    res = await get("start-time");
  } catch {
    return UNCHECKED;
  }
  if (res.status === 404) return { ok: false, status: 404, error: "Trace not found" };
  if (!res.ok) return UNCHECKED;
  const body = (await res.json().catch(() => null)) as { trace_start_time?: unknown } | null;
  const traceStartTime =
    typeof body?.trace_start_time === "string" ? new Date(body.trace_start_time) : null;
  if (!traceStartTime || Number.isNaN(traceStartTime.getTime())) return UNCHECKED;

  if (source.findingId) {
    try {
      res = await get("findings");
    } catch {
      return UNCHECKED;
    }
    if (!res.ok) return UNCHECKED;
    const found = (await res.json().catch(() => null)) as {
      findings?: Array<{ finding_id?: unknown }>;
    } | null;
    if (!found?.findings?.some((f) => f.finding_id === source.findingId)) {
      return { ok: false, status: 404, error: "Finding not found on this trace" };
    }
  }
  return { ok: true, traceStartTime };
}
