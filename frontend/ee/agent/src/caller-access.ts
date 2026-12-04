import { agentInternalSecret } from "./internal-secret.js";
import { internalUiUrl } from "./tools/origins.js";

const WRITE_ROLES = new Set(["MEMBER", "ADMIN", "OWNER"]);

export interface CallerAccess {
  /** True when the caller is restricted to read-only GitHub/sandbox access. */
  readOnly: boolean;
  role: string | null;
  isDemoViewer: boolean;
}

/**
 * Resolve whether an attended caller is restricted to read-only GitHub access.
 *
 * System/RCA calls (`userId === ""`) keep current behavior (`readOnly: false`).
 * Any attended caller whose role is VIEWER, demo viewer, unknown, or whose
 * access check fails/rejects fails closed to `readOnly: true`.
 */
export async function resolveCallerAccess(params: {
  userId: string;
  projectId: string;
  uiBaseUrl?: string;
}): Promise<CallerAccess> {
  if (!params.userId) {
    return { readOnly: false, role: null, isDemoViewer: false };
  }

  const baseUrl = (params.uiBaseUrl ?? internalUiUrl()).replace(/\/+$/, "");
  try {
    const res = await fetch(`${baseUrl}/api/internal/validate-project-access`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": agentInternalSecret(),
      },
      body: JSON.stringify({
        userId: params.userId,
        projectId: params.projectId,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(
        `[caller-access] Failing closed to read-only: validate-project-access returned HTTP ${res.status} (userId=${params.userId}, projectId=${params.projectId})`,
      );
      return { readOnly: true, role: null, isDemoViewer: false };
    }
    const data = (await res.json()) as {
      hasAccess?: unknown;
      role?: unknown;
      isDemoViewer?: unknown;
    };
    if (data.hasAccess !== true) {
      console.warn(
        `[caller-access] Failing closed to read-only: hasAccess=${String(data.hasAccess)} (userId=${params.userId}, projectId=${params.projectId})`,
      );
      return { readOnly: true, role: null, isDemoViewer: false };
    }
    const role = typeof data.role === "string" ? data.role : null;
    const isDemoViewer = data.isDemoViewer === true;
    const canWrite = !isDemoViewer && role !== null && WRITE_ROLES.has(role.toUpperCase());
    return { readOnly: !canWrite, role, isDemoViewer };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[caller-access] Failing closed to read-only: validate-project-access error: ${message} (userId=${params.userId}, projectId=${params.projectId})`,
    );
    return { readOnly: true, role: null, isDemoViewer: false };
  }
}
