import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ApiClient, internalAuth } from "@traceroot-ai/tools";
import type { Executor } from "../executors/interface.js";
import { createRegistryReadTools } from "./registry-tools.js";
import { createRegistryWriteTools } from "./registry-write-tools.js";
import { createDownloadTracesTool } from "./download-traces.js";
import { createDownloadSessionTool } from "./download-session.js";
import { createBashTool, createReadTool, createWriteTool } from "./sandbox.js";
import { createCheckGitHubAccessTool } from "./github-access.js";
import { createGitCloneTool } from "./git-clone.js";
import { createListDetectorModelsTool } from "./detector-models.js";
import type { QueryWindow } from "./query-window.js";
import { internalUiUrl } from "./origins.js";
import { agentInternalSecret } from "../internal-secret.js";

/** Wrap a tool so active write sessions verify permissions before each execution. */
function withWriteAccessCheck<T extends AgentTool<any>>(
  tool: T,
  ensureWriteAccess: (() => Promise<void>) | undefined,
): T {
  if (!ensureWriteAccess) return tool;
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      await ensureWriteAccess();
      return tool.execute(toolCallId, args, signal, onUpdate);
    },
  };
}

/**
 * Create all tools for the agent.
 *
 * Two types:
 * - Host-side tools: run on host, call FastAPI directly
 * - Sandbox-side tools: run inside Docker container via executor
 */
export function createTools(params: {
  projectId: string;
  userId: string;
  workspaceId: string;
  /** Conversation session recorded as provenance on writes. */
  agentSessionId: string;
  executor: Executor;
  /** The page's selected time range, the default window for dashboard reads. */
  window?: QueryWindow;
  /** Restrict GitHub access to read-only (VIEWER, demo viewer, or unknown role). */
  readOnly?: boolean;
  /** Re-validate write access before sandbox/GitHub tool execution on an active write turn. */
  ensureWriteAccess?: () => Promise<void>;
}): AgentTool<any>[] {
  const tools: AgentTool<any>[] = [];
  // Fail closed for attended sessions when readOnly is omitted; system/RCA sessions keep false.
  const readOnly = params.readOnly ?? Boolean(params.userId);
  const writeGuard = readOnly ? undefined : params.ensureWriteAccess;

  // Host-side tools (run on host, call FastAPI directly)
  tools.push(...createRegistryReadTools(params.projectId, params.userId, params.window));

  // Write tools (host-side, call the UI app's internal write routes). Only
  // offered when there is an acting user to attribute the write to and a
  // session to record as provenance — system/RCA sessions get no write tools.
  if (params.userId && params.agentSessionId) {
    const client = new ApiClient({
      baseUrl: internalUiUrl(),
      headers: internalAuth(agentInternalSecret(), params.userId),
    });
    tools.push(
      ...createRegistryWriteTools({
        client,
        actorUserId: params.userId,
        agentSessionId: params.agentSessionId,
        projectId: params.projectId,
      }),
    );
  }
  // The models a detector may name (host-side, workspace-scoped). Offered to
  // every session, write tools or not, so a proposal names a real id.
  tools.push(createListDetectorModelsTool(params.workspaceId));
  tools.push(
    withWriteAccessCheck(
      createDownloadTracesTool(params.projectId, params.userId, params.executor),
      writeGuard,
    ),
  );
  tools.push(
    withWriteAccessCheck(
      createDownloadSessionTool(params.projectId, params.userId, params.executor),
      writeGuard,
    ),
  );

  // GitHub tools (host-side, workspace-scoped — installation lives at workspace level)
  tools.push(
    withWriteAccessCheck(
      createCheckGitHubAccessTool(params.workspaceId, internalUiUrl(), { readOnly }),
      writeGuard,
    ),
  );
  tools.push(
    withWriteAccessCheck(
      createGitCloneTool(params.workspaceId, internalUiUrl(), params.executor, {
        readOnly,
        ensureWriteAccess: writeGuard,
      }),
      writeGuard,
    ),
  );

  // Sandbox-side tools (run inside Docker container via executor)
  tools.push(withWriteAccessCheck(createBashTool(params.executor), writeGuard));
  tools.push(withWriteAccessCheck(createReadTool(params.executor), writeGuard));
  tools.push(withWriteAccessCheck(createWriteTool(params.executor), writeGuard));

  return tools;
}
