import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, Role } from "@traceroot/core";
import {
  requireAuth,
  requireProjectAccess,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { generateApiKey, getKeyPrefix, hashApiKey } from "@/lib/api-keys";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { captureServerEvent } from "@/lib/posthog-server";
import { MINTABLE_API_KEY_SCOPES, parseScope } from "@/lib/api-key-scope";

const createAccessKeySchema = z.object({
  name: z.string().max(100, "Name too long").nullable().optional(),
  expire_time: z.string().datetime().nullable().optional(),
  scope: z.enum(MINTABLE_API_KEY_SCOPES).optional(),
});

type RouteParams = { params: Promise<{ projectId: string }> };

// GET /api/projects/[projectId]/api-keys - List access keys
async function handleGET(request: NextRequest, { params }: RouteParams) {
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

// POST /api/projects/[projectId]/api-keys - Create a new access key (MEMBER+)
async function handlePOST(request: NextRequest, { params }: RouteParams) {
  const { projectId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const accessResult = await requireProjectAccess(user.id, projectId, Role.MEMBER);
  if (accessResult.error) return accessResult.error;
  if (isDemoViewer(accessResult.project.workspaceId, accessResult.membership.role)) {
    return errorResponse(DEMO_VIEWER_FORBIDDEN, 403);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const result = createAccessKeySchema.safeParse(body);
  if (!result.success) {
    return errorResponse(result.error.issues[0].message, 400);
  }

  const { name, expire_time } = result.data;
  const scope = result.data.scope ?? "ingest";

  const accessKey = generateApiKey();
  const secretHash = hashApiKey(accessKey);
  const keyHint = getKeyPrefix(accessKey);
  const keyId = crypto.randomUUID();

  const savedKey = await prisma.accessKey.create({
    data: {
      id: keyId,
      projectId,
      secretHash,
      keyHint,
      name: name ?? null,
      // Defaults to ingest; admin keys are never minted from this route.
      scope,
      expireTime: expire_time ? new Date(expire_time) : null,
    },
  });

  captureServerEvent(user.id, "api_key_created", {
    workspace_id: accessResult.project.workspaceId,
    project_id: projectId,
    scope,
  });

  return NextResponse.json(
    {
      id: savedKey.id,
      key: accessKey, // Returned once on creation.
      key_hint: savedKey.keyHint,
      name: savedKey.name,
      scope: parseScope(savedKey.scope),
      expire_time: savedKey.expireTime,
      create_time: savedKey.createTime,
    },
    { status: 201 },
  );
}
export const GET = withImpersonationPolicy(handleGET);
export const POST = withImpersonationPolicy(handlePOST);
