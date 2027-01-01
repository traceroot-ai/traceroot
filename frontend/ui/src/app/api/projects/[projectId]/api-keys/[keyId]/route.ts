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
import { revokeProjectAccessKey } from "@/lib/revoke-access-key";
import { parseScope } from "@/lib/api-key-scope";

const updateAccessKeySchema = z.object({
  name: z.string().max(100, "Name too long").nullable(),
});

type RouteParams = { params: Promise<{ projectId: string; keyId: string }> };

// PATCH /api/projects/[projectId]/api-keys/[keyId] - Update access key name (MEMBER+)
async function handlePATCH(request: NextRequest, { params }: RouteParams) {
  const { projectId, keyId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const accessResult = await requireProjectAccess(user.id, projectId, Role.MEMBER);
  if (accessResult.error) return accessResult.error;

  // Check access key exists and belongs to this project
  const existingKey = await prisma.accessKey.findFirst({
    where: {
      id: keyId,
      projectId,
    },
  });

  if (!existingKey) {
    return errorResponse("Access key not found", 404);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }

  const result = updateAccessKeySchema.safeParse(body);
  if (!result.success) {
    return errorResponse(result.error.issues[0].message, 400);
  }

  const { name } = result.data;

  const accessKey = await prisma.accessKey.update({
    where: { id: keyId },
    data: {
      name,
    },
  });

  return successResponse({
    id: accessKey.id,
    key_hint: accessKey.keyHint,
    name: accessKey.name,
    scope: parseScope(accessKey.scope),
    expire_time: accessKey.expireTime,
    last_use_time: accessKey.lastUseTime,
    create_time: accessKey.createTime,
  });
}

// DELETE /api/projects/[projectId]/api-keys/[keyId] - Delete an access key (ADMIN+)
async function handleDELETE(request: NextRequest, { params }: RouteParams) {
  const { projectId, keyId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  // revokeProjectAccessKey checks ADMIN too; checking here keeps the route's
  // role floor in its own handler.
  const accessResult = await requireProjectAccess(user.id, projectId, Role.ADMIN);
  if (accessResult.error) return accessResult.error;

  const revokeResult = await revokeProjectAccessKey(user.id, projectId, keyId);
  if (revokeResult.error) return revokeResult.error;

  return NextResponse.json({ deleted: true }, { status: 200 });
}
export const PATCH = withImpersonationPolicy(handlePATCH);
export const DELETE = withImpersonationPolicy(handleDELETE);
