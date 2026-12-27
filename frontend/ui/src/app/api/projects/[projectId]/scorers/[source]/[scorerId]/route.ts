import type { NextRequest } from "next/server";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import {
  requireAuth,
  requireProjectAccess,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { CatalogQueryError, readScorerDetail } from "@/lib/scorers/read";

type Context = { params: Promise<{ projectId: string; source: string; scorerId: string }> };

async function handleGET(_request: NextRequest, context: Context) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const { projectId, source, scorerId } = await context.params;
  const access = await requireProjectAccess(auth.user.id, projectId);
  if (access.error) return access.error;
  if (source !== "sdk" && source !== "detector") return errorResponse("Scorer not found", 404);
  try {
    const result = await readScorerDetail(projectId, source, scorerId);
    return result.data
      ? successResponse(result)
      : errorResponse("Scorer not found in the observed window", 404);
  } catch (error) {
    if (error instanceof CatalogQueryError) return errorResponse(error.message, 400);
    throw error;
  }
}

export const GET = withImpersonationPolicy(handleGET);
