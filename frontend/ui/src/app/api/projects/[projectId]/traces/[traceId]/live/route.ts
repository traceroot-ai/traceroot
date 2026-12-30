import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { requireAuth, requireProjectAccess } from "@/lib/auth-helpers";

const BACKEND_INTERNAL_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";

type RouteParams = { params: Promise<{ projectId: string; traceId: string }> };

// GET /api/projects/[projectId]/traces/[traceId]/live — SSE proxy for live trace streaming
async function handleGET(_request: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const { projectId, traceId } = await params;

  const accessResult = await requireProjectAccess(user.id, projectId);
  if (accessResult.error) return accessResult.error;

  // URL parsers normalize standalone dot segments even after percent-encoding.
  if (traceId === "." || traceId === "..") {
    return Response.json({ error: "Invalid trace ID" }, { status: 400 });
  }

  let backendRes: Response;
  try {
    backendRes = await fetch(
      `${BACKEND_INTERNAL_URL}/api/v1/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}/live`,
      {
        headers: { cookie: _request.headers.get("cookie") ?? "" },
        signal: _request.signal,
      },
    );
  } catch {
    return Response.json({ error: "Failed to connect to live stream" }, { status: 502 });
  }

  if (!backendRes.ok || !backendRes.body) {
    await backendRes.body?.cancel();
    return Response.json(
      { error: "Failed to connect to live stream" },
      { status: backendRes.status >= 400 ? backendRes.status : 502 },
    );
  }

  // Passthrough the SSE stream
  return new Response(backendRes.body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
export const GET = withImpersonationPolicy(handleGET);
