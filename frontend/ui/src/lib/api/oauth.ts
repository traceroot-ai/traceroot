/**
 * Connected assistants (MCP over OAuth) API functions
 */
import type { Role } from "@traceroot/core";
import { fetchNextApi } from "./client";

/** One assistant the user connected, as GET /api/oauth/connections lists it. */
export interface OAuthConnection {
  id: string;
  clientName: string;
  // The host that vouches for the assistant; null when it registered itself.
  verifiedHost: string | null;
  projectId: string | null;
  projectName: string | null;
  scopes: string[];
  // Whether it can make changes in the project: its consent includes mcp:write
  // and the user's role there is MEMBER or higher.
  canWrite: boolean;
  createdAt: string;
}

/** The project chosen for the authorization in progress in this browser session. */
export interface ProjectSelection {
  projectId: string;
  projectName: string;
  workspaceName: string | null;
  // The user's role in the project's workspace, which decides whether they can
  // let the assistant make changes.
  role: Role;
}

export async function listOAuthConnections(): Promise<OAuthConnection[]> {
  const { connections } = await fetchNextApi<{ connections: OAuthConnection[] }>(
    "/oauth/connections",
  );
  return connections;
}

export function disconnectOAuthConnection(consentId: string): Promise<void> {
  return fetchNextApi<void>(`/oauth/connections/${encodeURIComponent(consentId)}`, {
    method: "DELETE",
  });
}

export async function getProjectSelection(): Promise<ProjectSelection | null> {
  const { selection } = await fetchNextApi<{ selection: ProjectSelection | null }>(
    "/oauth/select-project",
  );
  return selection;
}

export function setProjectSelection(
  projectId: string,
): Promise<Pick<ProjectSelection, "projectId" | "projectName">> {
  return fetchNextApi("/oauth/select-project", {
    method: "POST",
    body: JSON.stringify({ projectId }),
  });
}
