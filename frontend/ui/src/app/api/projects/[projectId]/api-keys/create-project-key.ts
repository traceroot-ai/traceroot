import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, Role } from "@traceroot/core";
import { requireAuth, requireProjectAccess, errorResponse } from "@/lib/auth-helpers";
import { generateApiKey, getKeyPrefix, hashApiKey } from "@/lib/api-keys";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { captureServerEvent } from "@/lib/posthog-server";
import { MINTABLE_API_KEY_SCOPES, parseScope } from "@/lib/api-key-scope";

const createAccessKeySchema = z.object({
  name: z.string().max(100, "Name too long").nullable().optional(),
  // A past expiry would mint a key that public-auth rejects on its first use.
  expire_time: z
    .string()
    .datetime()
    .refine((value) => Date.parse(value) > Date.now(), "expire_time must be in the future")
    .nullable()
    .optional(),
  scope: z.enum(MINTABLE_API_KEY_SCOPES).optional(),
});

export type ProjectKeyRouteParams = { params: Promise<{ projectId: string }> };

export async function createProjectKey(
  request: NextRequest,
  { params }: ProjectKeyRouteParams,
  requiredScope?: "read",
) {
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
  if (requiredScope && result.data.scope && result.data.scope !== requiredScope) {
    return errorResponse("This endpoint only creates read-only keys.", 400);
  }
  const scope = requiredScope ?? result.data.scope ?? "ingest";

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
      key: accessKey,
      key_hint: savedKey.keyHint,
      name: savedKey.name,
      scope: parseScope(savedKey.scope),
      expire_time: savedKey.expireTime,
      create_time: savedKey.createTime,
    },
    { status: 201 },
  );
}
