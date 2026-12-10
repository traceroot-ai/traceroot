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
  | { kind: "unavailable"; detail: string };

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
    return { kind: "unavailable", detail: "The agent service is unreachable" };
  }
  if (
    !caps.ok ||
    !agentSupportsRepair(await caps.json().catch(() => null), REPAIR_CHECK_OPERATION)
  ) {
    return { kind: "unavailable", detail: "The agent service does not support repairs" };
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
    return { kind: "unavailable", detail: "The agent service did not answer the start check" };
  }
  if (!res.ok) {
    return {
      kind: "unavailable",
      detail: `The agent service refused the start check (HTTP ${res.status})`,
    };
  }
  const parsed = RepairStartCheckSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) {
    return { kind: "unavailable", detail: "The agent service's start check is unreadable" };
  }
  return { kind: "check", check: parsed.data };
}

export type SourceCheck = { ok: true } | { ok: false; status: 404 | 502; error: string };

/**
 * The failure an attempt names must exist in this project: its finding on its
 * trace when a finding is named, else the trace itself (spans in ClickHouse,
 * through the backend). A signal is checked by the attempt store.
 */
export async function checkRepairSource(
  projectId: string,
  source: RepairAttemptInputV1["source"],
): Promise<SourceCheck> {
  const qs = new URLSearchParams({ project_id: projectId });
  const trace = encodeURIComponent(source.traceId);
  const path = source.findingId
    ? `/api/v1/internal/traces/${trace}/findings?${qs}`
    : `/api/v1/internal/traces/${trace}/spans-jsonl?${qs}`;
  let res: Response;
  try {
    res = await fetch(`${BACKEND_URL()}${path}`, {
      headers: { "X-Internal-Secret": env.INTERNAL_API_SECRET || "" },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return { ok: false, status: 502, error: "Could not check the trace" };
  }
  if (!res.ok) return { ok: false, status: 502, error: "Could not check the trace" };
  if (source.findingId) {
    const body = (await res.json().catch(() => null)) as {
      findings?: Array<{ finding_id?: unknown }>;
    } | null;
    const found = body?.findings?.some((f) => f.finding_id === source.findingId) ?? false;
    return found
      ? { ok: true }
      : { ok: false, status: 404, error: "Finding not found on this trace" };
  }
  const text = await res.text().catch(() => "");
  return text.trim() ? { ok: true } : { ok: false, status: 404, error: "Trace not found" };
}
