/**
 * Reading a published repair's CI status through the agent service, which holds
 * the GitHub App's token. Whatever goes wrong (an agent without the read, an
 * outage, an answer that is not for this attempt) the member sees "CI status
 * unavailable" with the pull request's link, never a green check.
 */
import { agentRequestHeaders } from "@traceroot/core/agent-service";
import {
  agentSupportsRepair,
  REPAIR_CAPABILITIES_PATH,
  REPAIR_CI_STATUS_OPERATION,
  RepairCiStatusSchema,
  unavailableRepairCiStatus,
  type RepairAttemptInputV1,
  type RepairCiStatus,
} from "@traceroot/core/repair-attempts";

const AGENT_SERVICE_URL = () => process.env.AGENT_SERVICE_URL || "http://localhost:8100";
/** The agent re-runs the start check when the base moved; it answers within 90 s. */
const CI_STATUS_TIMEOUT_MS = 100_000;

export async function readCiStatusFromAgent(params: {
  projectId: string;
  attemptId: string;
  userId: string;
  workspaceId: string;
  input: RepairAttemptInputV1;
  commitSha: string;
  pullRequest: { number: number; url: string };
}): Promise<RepairCiStatus> {
  const { workflow } = params.input.recipe;
  const unavailable = (reason: string, detail: string) =>
    unavailableRepairCiStatus({
      attemptId: params.attemptId,
      projectId: params.projectId,
      commitSha: params.commitSha,
      pullRequest: params.pullRequest,
      check: {
        workflowPath: workflow.path,
        workflowId: workflow.workflowId,
        jobName: workflow.jobName,
      },
      pinnedBase: params.input.repository.baseSha,
      reason,
      detail,
      now: new Date(),
    });
  const headers = agentRequestHeaders({ userId: params.userId, workspaceId: params.workspaceId });

  try {
    const caps = await fetch(`${AGENT_SERVICE_URL()}${REPAIR_CAPABILITIES_PATH}`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (caps.status === 404) {
      return unavailable("agent_unsupported", "The agent service does not support repairs");
    }
    if (!caps.ok) {
      return unavailable(
        "agent_unavailable",
        `The agent service answered HTTP ${caps.status} for its capabilities`,
      );
    }
    if (!agentSupportsRepair(await caps.json(), REPAIR_CI_STATUS_OPERATION)) {
      return unavailable("agent_unsupported", "The agent service cannot read CI status");
    }
    const res = await fetch(
      `${AGENT_SERVICE_URL()}/api/v1/projects/${encodeURIComponent(params.projectId)}/repair-attempts/${encodeURIComponent(params.attemptId)}/ci`,
      { headers, signal: AbortSignal.timeout(CI_STATUS_TIMEOUT_MS) },
    );
    if (!res.ok) {
      return unavailable(
        "agent_unavailable",
        `The agent service refused the CI status read (HTTP ${res.status})`,
      );
    }
    const parsed = RepairCiStatusSchema.safeParse(await res.json().catch(() => null));
    if (
      !parsed.success ||
      parsed.data.attemptId !== params.attemptId ||
      parsed.data.projectId !== params.projectId ||
      parsed.data.commitSha !== params.commitSha ||
      parsed.data.pullRequest.number !== params.pullRequest.number
    ) {
      return unavailable(
        "agent_answer_invalid",
        "The agent service's CI status is not for this attempt",
      );
    }
    return parsed.data;
  } catch {
    return unavailable("agent_unavailable", "The agent service did not answer the CI status read");
  }
}
