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
import { parseScope } from "@/lib/api-key-scope";

const createAccessKeySchema = z.object({
  name: z.string().max(100, "Name too long").nullable().optional(),
  expire_time: z.string().datetime().nullable().optional(),
  /**
   * What the new key may do. Defaults to `ingest`, the key the dashboard tells
   * people to paste into `.env`. `read` is narrower — it can read project data
   * but not send telemetry or change anything — so any member who may mint an
   * ingest key may mint one. `admin` is not on offer: it fails this enum and is
   * refused with a 400, because an admin key comes only from a signed-in user's
   * own credential, never from this route.
   */
  scope: z.enum(["read", "ingest"]).optional(),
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
      // Narrowed the way enforcement narrows it, so the badge shows what the key
      // can actually do rather than whatever string the column holds.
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
    // Empty body is fine
    body = {};
  }

  const result = createAccessKeySchema.safeParse(body);
  if (!result.success) {
    return errorResponse(result.error.issues[0].message, 400);
  }

  const { name, expire_time } = result.data;
  const scope = result.data.scope ?? "ingest";

  // Generate new access key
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
      // `ingest` unless the member chose `read`. Stated here rather than left to
      // the column default: the scope a key is minted with is a decision, and it
      // should be readable at the call site that makes it. An admin-scoped key
      // comes only from a signed-in user's own credential, never from this route
      // or from another key.
      scope,
      expireTime: expire_time ? new Date(expire_time) : null,
    },
  });

  captureServerEvent(user.id, "api_key_created", {
    workspace_id: accessResult.project.workspaceId,
    project_id: projectId,
    scope,
  });

  // Return the full access key only once - user must copy it now
  return NextResponse.json(
    {
      id: savedKey.id,
      key: accessKey, // Full key - only returned on creation!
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
