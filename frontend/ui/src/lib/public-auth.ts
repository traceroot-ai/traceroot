import { NextResponse } from "next/server";
import { prisma } from "@traceroot/core";
import { hashApiKey } from "@/lib/api-keys";
import { verifyInternalSecret } from "@/lib/internal-secret";
import { isCloud } from "@/lib/server/cloud";
import { parseScope, scopeCovers, type ApiKeyScope } from "@/lib/api-key-scope";

export { parseScope, type ApiKeyScope };

export const LAST_USE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** Shared verbatim across public surfaces and the Python backend. */
export const READ_ONLY_KEY_MESSAGE =
  "This API key is read-only: it can read project data but cannot send telemetry, make changes, or manage project settings.";

/** Default scope floor from HTTP method (`read` for GET/HEAD, `ingest` otherwise). */
function methodFloor(request: Request): ApiKeyScope {
  const method = request.method?.toUpperCase();
  return method === "GET" || method === "HEAD" ? "read" : "ingest";
}

export interface PublicApiKeyAuth {
  projectId: string;
  projectName: string;
  workspaceId: string;
  keyId: string;
  scope: ApiKeyScope;
}

export type PublicAuthResult =
  | { ok: true; auth: PublicApiKeyAuth }
  | { ok: false; response: NextResponse };

export type ApiKeyRejection =
  | "missing_token"
  | "gateway_required"
  | "not_found"
  | "project_deleted"
  | "expired"
  | "insufficient_scope"
  | "read_only";

export type ApiKeyResolution =
  | { ok: true; auth: PublicApiKeyAuth }
  | { ok: false; reason: ApiKeyRejection };

export function publicError(detail: string, status: number): NextResponse {
  return NextResponse.json({ detail }, { status });
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) {
    return null;
  }
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token === undefined || token === "" ? null : token;
}

/** Validate a public API key and enforce its method floor + optional `require` scope. */
export async function resolveApiKeyProject(
  request: Request,
  options: { require?: ApiKeyScope } = {},
): Promise<ApiKeyResolution> {
  const token = bearerToken(request);
  if (token === null) {
    return { ok: false, reason: "missing_token" };
  }

  if (isCloud() && !verifyInternalSecret(request)) {
    return { ok: false, reason: "gateway_required" };
  }

  const accessKey = await prisma.accessKey.findUnique({
    where: { secretHash: hashApiKey(token) },
    include: {
      project: {
        select: {
          id: true,
          name: true,
          deleteTime: true,
          workspace: { select: { id: true } },
        },
      },
    },
  });

  if (!accessKey) {
    return { ok: false, reason: "not_found" };
  }
  if (accessKey.project.deleteTime) {
    return { ok: false, reason: "project_deleted" };
  }
  if (accessKey.expireTime && accessKey.expireTime < new Date()) {
    return { ok: false, reason: "expired" };
  }

  // Advisory bookkeeping; fire-and-forget so it never adds latency or fails a request.
  // A busy key must not write its row each time.
  const now = new Date();
  if (
    !accessKey.lastUseTime ||
    now.getTime() - accessKey.lastUseTime.getTime() >= LAST_USE_REFRESH_INTERVAL_MS
  ) {
    try {
      void Promise.resolve(
        prisma.accessKey.update({
          where: { id: accessKey.id },
          data: { lastUseTime: now },
        }),
      ).catch(() => {});
    } catch {
      // Ignore synchronous mock/client failures.
    }
  }

  const scope = parseScope(accessKey.scope);

  const allowed =
    scopeCovers(scope, methodFloor(request)) &&
    (!options.require || scopeCovers(scope, options.require));
  if (!allowed) {
    return { ok: false, reason: scope === "read" ? "read_only" : "insufficient_scope" };
  }

  return {
    ok: true,
    auth: {
      projectId: accessKey.project.id,
      projectName: accessKey.project.name,
      workspaceId: accessKey.project.workspace.id,
      keyId: accessKey.id,
      scope,
    },
  };
}

/** Authenticate a Bearer public API request and return `{detail}` error responses. */
export async function requireApiKeyProject(
  request: Request,
  options: { require?: ApiKeyScope } = {},
): Promise<PublicAuthResult> {
  const result = await resolveApiKeyProject(request, options);
  if (result.ok) {
    return { ok: true, auth: result.auth };
  }

  switch (result.reason) {
    case "gateway_required":
      return {
        ok: false,
        response: publicError("Use the public API gateway at /api/v1/public.", 403),
      };
    case "missing_token":
      return {
        ok: false,
        response: publicError("Missing or malformed Authorization header", 401),
      };
    case "insufficient_scope":
      return {
        ok: false,
        response: publicError(
          "This API key is scoped to telemetry ingestion and cannot manage project settings.",
          403,
        ),
      };
    case "read_only":
      return { ok: false, response: publicError(READ_ONLY_KEY_MESSAGE, 403) };
    default:
      return { ok: false, response: publicError("Invalid API key", 401) };
  }
}
