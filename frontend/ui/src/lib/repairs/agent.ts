/**
 * What the agent service can do for repairs, as the web app asks it.
 *
 * A start is worth taking only when the agent can carry the attempt through every
 * stage a member then waits on: the start check, reproduction, verification,
 * publication and the CI status read. An approval needs publication. An agent built
 * before repairs (no capability route), one at another protocol, or one missing an
 * operation makes the action unavailable, and the route refuses it as well as the
 * page hiding it.
 */
import { agentRequestHeaders } from "@traceroot/core/agent-service";
import {
  REPAIR_AGENT_PROTOCOL,
  REPAIR_CAPABILITIES_PATH,
  REPAIR_CHECK_OPERATION,
  REPAIR_CI_STATUS_OPERATION,
  REPAIR_PUBLISH_OPERATION,
  REPAIR_REPRODUCE_OPERATION,
  REPAIR_VERIFY_OPERATION,
  RepairAgentCapabilitiesSchema,
} from "@traceroot/core/repair-attempts";

const AGENT_SERVICE_URL = () => process.env.AGENT_SERVICE_URL || "http://localhost:8100";
const CAPABILITIES_TIMEOUT_MS = 15_000;

/** Every operation a started attempt needs before it can reach a pull request and its check. */
export const REPAIR_START_OPERATIONS = [
  REPAIR_CHECK_OPERATION,
  REPAIR_REPRODUCE_OPERATION,
  REPAIR_VERIFY_OPERATION,
  REPAIR_PUBLISH_OPERATION,
  REPAIR_CI_STATUS_OPERATION,
] as const;

/** What an approval needs: the agent publishes it. */
export const REPAIR_APPROVE_OPERATIONS = [REPAIR_PUBLISH_OPERATION] as const;

export type AgentUnavailableReason = "agent_unsupported" | "agent_unavailable";

export type AgentOperationsCheck =
  | { ok: true }
  /** `agent_unsupported` is an agent without these operations; `agent_unavailable` may pass on a retry. */
  | { ok: false; reason: AgentUnavailableReason; detail: string };

/** Whether the agent service, asked as this member, supports every one of `operations`. */
export async function checkAgentOperations(
  identity: { userId: string; workspaceId: string },
  operations: readonly string[],
): Promise<AgentOperationsCheck> {
  const unavailable = (detail: string): AgentOperationsCheck => ({
    ok: false,
    reason: "agent_unavailable",
    detail,
  });
  const headers = agentRequestHeaders(identity);
  let res: Response;
  try {
    res = await fetch(`${AGENT_SERVICE_URL()}${REPAIR_CAPABILITIES_PATH}`, {
      headers,
      signal: AbortSignal.timeout(CAPABILITIES_TIMEOUT_MS),
    });
  } catch {
    return unavailable("The agent service is unreachable");
  }
  // An agent built before repairs has no such route; any other failure is an outage.
  if (res.status === 404) {
    return {
      ok: false,
      reason: "agent_unsupported",
      detail: "The agent service does not support repairs",
    };
  }
  if (!res.ok) {
    return unavailable(`The agent service answered HTTP ${res.status} for its capabilities`);
  }
  let answer: unknown;
  try {
    answer = await res.json();
  } catch {
    return unavailable("The agent service's capabilities are unreadable");
  }
  const parsed = RepairAgentCapabilitiesSchema.safeParse(answer);
  const offered = parsed.success && parsed.data.repair.protocol === REPAIR_AGENT_PROTOCOL;
  const missing = offered
    ? operations.filter((op) => !parsed.data.repair.operations.includes(op))
    : [...operations];
  if (missing.length > 0) {
    return {
      ok: false,
      reason: "agent_unsupported",
      detail: `The agent service does not support repair ${missing.join(", ")}`,
    };
  }
  return { ok: true };
}

/** The answer a route gives when the agent cannot take the action. */
export function agentUnavailableResponse(check: Extract<AgentOperationsCheck, { ok: false }>) {
  return Response.json(
    { status: "unavailable", reason: check.reason, detail: check.detail },
    { status: 503 },
  );
}
