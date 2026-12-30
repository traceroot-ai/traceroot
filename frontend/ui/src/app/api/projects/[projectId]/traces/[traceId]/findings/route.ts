import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import {
  requireAuth,
  requireProjectAccess,
  successResponse,
  errorResponse,
} from "@/lib/auth-helpers";
import { env } from "@/env";

const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
const INTERNAL_API_SECRET = env.INTERNAL_API_SECRET || "";
const BACKEND_TIMEOUT_MS = 30_000;

type RouteParams = { params: Promise<{ projectId: string; traceId: string }> };

async function handleGET(_req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { projectId, traceId } = await params;
  const accessResult = await requireProjectAccess(authResult.user.id, projectId);
  if (accessResult.error) return accessResult.error;

  // URL parsers normalize standalone dot segments even after percent-encoding.
  if (traceId === "." || traceId === "..") {
    return errorResponse("Invalid trace ID", 400);
  }

  let res: Response;
  try {
    const qs = new URLSearchParams({ project_id: projectId });
    const timeoutSignal = AbortSignal.timeout(BACKEND_TIMEOUT_MS);
    res = await fetch(
      `${BACKEND_URL}/api/v1/internal/traces/${encodeURIComponent(traceId)}/findings?${qs}`,
      {
        headers: { "X-Internal-Secret": INTERNAL_API_SECRET },
        signal: _req?.signal ? AbortSignal.any([_req.signal, timeoutSignal]) : timeoutSignal,
      },
    );
  } catch (err) {
    console.error("[trace-findings proxy] fetch error:", err);
    return errorResponse("Failed to reach backend", 502);
  }
  if (!res.ok) return errorResponse("Backend error", res.status);

  let data: unknown;
  try {
    data = await res.json();
  } catch (err) {
    console.error("[trace-findings proxy] invalid JSON from backend:", err);
    return errorResponse("Invalid backend response", 502);
  }
  return successResponse(data);
}
export const GET = withImpersonationPolicy(handleGET);
