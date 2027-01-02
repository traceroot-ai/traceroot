import type { NextRequest } from "next/server";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import {
  requireAuth,
  requireProjectAccess,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { CatalogQueryError, parseCatalogQuery, readScorerCatalog } from "@/lib/scorers/read";

type Context = { params: Promise<{ projectId: string }> };

async function handleGET(request: NextRequest, context: Context) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const { projectId } = await context.params;
  const access = await requireProjectAccess(auth.user.id, projectId);
  if (access.error) return access.error;
  try {
    return successResponse(
      await readScorerCatalog(projectId, parseCatalogQuery(request.nextUrl.searchParams)),
    );
  } catch (error) {
    if (error instanceof CatalogQueryError) return errorResponse(error.message, 400);
    throw error;
  }
}

export const GET = withImpersonationPolicy(handleGET);
