import { NextResponse } from "next/server";
import { READ_ONLY_KEY_MESSAGE, resolveApiKeyProject, type ApiKeyScope } from "@/lib/public-auth";

/** Authenticate an SDK reporting request (`/api/public/...`) with `{error}` responses. */
export async function requireEvalApiKeyProject(
  request: Request,
  options: { require?: ApiKeyScope } = {},
): Promise<{ projectId: string; error?: never } | { projectId?: never; error: NextResponse }> {
  const result = await resolveApiKeyProject(request, options);
  if (result.ok) {
    return { projectId: result.auth.projectId };
  }
  switch (result.reason) {
    case "gateway_required":
      return {
        error: NextResponse.json(
          { error: "Use the public API gateway at /api/v1/public." },
          { status: 403 },
        ),
      };
    case "missing_token":
      return { error: NextResponse.json({ error: "Missing bearer API key" }, { status: 401 }) };
    case "expired":
      return { error: NextResponse.json({ error: "API key expired" }, { status: 401 }) };
    case "not_found":
    case "project_deleted":
      return { error: NextResponse.json({ error: "Invalid API key" }, { status: 401 }) };
    case "insufficient_scope":
      return {
        error: NextResponse.json(
          { error: "This API key is scoped to telemetry ingestion and cannot perform this write." },
          { status: 403 },
        ),
      };
    case "read_only":
      return { error: NextResponse.json({ error: READ_ONLY_KEY_MESSAGE }, { status: 403 }) };
  }
}
