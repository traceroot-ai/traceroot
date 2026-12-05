import { agentInternalSecret } from "./internal-secret.js";
import { internalUiUrl } from "./tools/origins.js";

const WRITE_ROLES = new Set(["MEMBER", "ADMIN", "OWNER"]);

export interface CallerAccess {
  /** True when the caller is restricted to read-only GitHub/sandbox access. */
  readOnly: boolean;
  role: string | null;
  isDemoViewer: boolean;
  /** True when access was definitively resolved; false on transient check failures. */
  confirmed: boolean;
}

/**
 * Resolve whether an attended caller is restricted to read-only GitHub access.
 *
 * System/RCA calls (`userId === ""`) keep current behavior (`readOnly: false`, `confirmed: true`).
 * Any attended caller whose role is VIEWER, demo viewer, unknown, or whose
 * access check fails/rejects fails closed to `readOnly: true`.
 * `confirmed` distinguishes a definitive UI response (`hasAccess: false`, or
 * `hasAccess: true` with a role string) from transient/unparseable check failures.
 */
export async function resolveCallerAccess(params: {
  userId: string;
  projectId: string;
  uiBaseUrl?: string;
}): Promise<CallerAccess> {
  if (!params.userId) {
    return { readOnly: false, role: null, isDemoViewer: false, confirmed: true };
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
      return { readOnly: true, role: null, isDemoViewer: false, confirmed: false };
    }
    const raw = (await res.json()) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      console.warn(
        `[caller-access] Failing closed to read-only: malformed validate-project-access body (userId=${params.userId}, projectId=${params.projectId})`,
      );
      return { readOnly: true, role: null, isDemoViewer: false, confirmed: false };
    }
    const data = raw as {
      hasAccess?: unknown;
      role?: unknown;
      isDemoViewer?: unknown;
    };
    if (typeof data.hasAccess !== "boolean") {
      console.warn(
        `[caller-access] Failing closed to read-only: invalid hasAccess=${String(data.hasAccess)} (userId=${params.userId}, projectId=${params.projectId})`,
      );
      return { readOnly: true, role: null, isDemoViewer: false, confirmed: false };
    }
    if (data.hasAccess === false) {
      console.warn(
        `[caller-access] Failing closed to read-only: hasAccess=false (userId=${params.userId}, projectId=${params.projectId})`,
      );
      return { readOnly: true, role: null, isDemoViewer: false, confirmed: true };
    }
    if (typeof data.role !== "string" || data.role.trim() === "") {
      console.warn(
        `[caller-access] Failing closed to read-only: missing or invalid role (userId=${params.userId}, projectId=${params.projectId})`,
      );
      return { readOnly: true, role: null, isDemoViewer: false, confirmed: false };
    }
    if (typeof data.isDemoViewer !== "boolean") {
      console.warn(
        `[caller-access] Failing closed to read-only: missing or invalid isDemoViewer (userId=${params.userId}, projectId=${params.projectId})`,
      );
      return { readOnly: true, role: null, isDemoViewer: false, confirmed: false };
    }
    const role = data.role;
    const isDemoViewer = data.isDemoViewer;
    const canWrite = !isDemoViewer && WRITE_ROLES.has(role.toUpperCase());
    return { readOnly: !canWrite, role, isDemoViewer, confirmed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[caller-access] Failing closed to read-only: validate-project-access error: ${message} (userId=${params.userId}, projectId=${params.projectId})`,
    );
    return { readOnly: true, role: null, isDemoViewer: false, confirmed: false };
  }
}
