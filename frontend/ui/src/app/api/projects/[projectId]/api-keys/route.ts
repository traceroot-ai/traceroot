import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { prisma } from "@traceroot/core";
import {
  requireAuth,
  requireProjectAccess,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { parseScope } from "@/lib/api-key-scope";
import { createProjectKey, type ProjectKeyRouteParams } from "./create-project-key";

// GET /api/projects/[projectId]/api-keys - List access keys
async function handleGET(request: NextRequest, { params }: ProjectKeyRouteParams) {
  const { projectId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const accessResult = await requireProjectAccess(user.id, projectId);
  if (accessResult.error) return accessResult.error;
  if (isDemoViewer(accessResult.project.workspaceId, accessResult.membership.role)) {
    return errorResponse(DEMO_VIEWER_FORBIDDEN, 403);
  }

  const accessKeys = await prisma.accessKey.findMany({
    where: { projectId },
    select: {
      id: true,
      keyHint: true,
      name: true,
      expireTime: true,
      lastUseTime: true,
      createTime: true,
      scope: true,
    },
    orderBy: { createTime: "desc" },
  });

  return successResponse({
    access_keys: accessKeys.map((k) => ({
      id: k.id,
      key_hint: k.keyHint,
      name: k.name,
      scope: parseScope(k.scope),
      expire_time: k.expireTime,
      last_use_time: k.lastUseTime,
      create_time: k.createTime,
    })),
  });
}

export const GET = withImpersonationPolicy(handleGET);
export const POST = withImpersonationPolicy(createProjectKey);
