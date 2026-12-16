import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, PlanType } from "@traceroot/core";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { parseScope } from "@/lib/public-auth";

const validateKeySchema = z.object({
  keyHash: z.string().min(1, "Key hash is required"),
  // The scopes beyond `ingest`/`admin` the caller knows how to enforce. A Python
  // service that predates the `read` scope does not send this, and would narrow a
  // `read` key to `ingest` (which can write); such a caller is refused the key.
  acceptsScopes: z.array(z.string()).optional(),
});

// POST /api/internal/validate-api-key
// Internal endpoint for Python backend to validate access keys
export async function POST(request: NextRequest) {
  // Verify internal secret
  if (!verifyInternalSecret(request)) {
    return NextResponse.json({ valid: false, error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ valid: false, error: "Invalid JSON" }, { status: 400 });
  }

  const result = validateKeySchema.safeParse(body);
  if (!result.success) {
    return NextResponse.json(
      { valid: false, error: result.error.issues[0].message },
      { status: 400 },
    );
  }

  const { keyHash, acceptsScopes } = result.data;

  // Look up access key by hash with workspace billing info
  const accessKey = await prisma.accessKey.findUnique({
    where: { secretHash: keyHash },
    include: {
      project: {
        select: {
          id: true,
          name: true,
          deleteTime: true,
          workspace: {
            select: {
              id: true,
              name: true,
              billingPlan: true,
              ingestionBlocked: true,
            },
          },
        },
      },
    },
  });

  if (!accessKey) {
    return NextResponse.json({ valid: false, error: "Invalid API key" }, { status: 200 });
  }

  // Check if project is deleted
  if (accessKey.project.deleteTime) {
    return NextResponse.json({ valid: false, error: "Project has been deleted" }, { status: 200 });
  }

  // Check if key is expired
  if (accessKey.expireTime && accessKey.expireTime < new Date()) {
    return NextResponse.json({ valid: false, error: "API key has expired" }, { status: 200 });
  }

  const scope = parseScope(accessKey.scope);

  // Capability handshake. A caller that has not declared it enforces `read`
  // would treat this key as `ingest`, so it is refused rather than answered:
  // during a rolling deploy an older backend then rejects read-only keys (401)
  // instead of letting them write.
  //
  // The reverse is not covered: rolling this web app back past this change
  // while read keys exist would let the older `parseScope` treat them as
  // `ingest`, which can write. Revoke read keys before any such rollback.
  if (scope === "read" && !acceptsScopes?.includes("read")) {
    return NextResponse.json(
      { valid: false, error: "This API key's scope is not supported by this API version" },
      { status: 200 },
    );
  }

  // Update lastUseTime
  await prisma.accessKey.update({
    where: { id: accessKey.id },
    data: { lastUseTime: new Date() },
  });

  const billingPlan = accessKey.project.workspace.billingPlan || PlanType.FREE;

  return NextResponse.json({
    valid: true,
    projectId: accessKey.projectId,
    projectName: accessKey.project.name,
    workspaceId: accessKey.project.workspace.id,
    workspaceName: accessKey.project.workspace.name,
    keyName: accessKey.name ?? null,
    keyHint: accessKey.keyHint,
    // Enforced by the Python service too: backend/rest/routers/public/key_scope.py.
    scope,
    billingPlan,
    ingestionBlocked: accessKey.project.workspace.ingestionBlocked,
    expiresAt: accessKey.expireTime?.toISOString() ?? null,
  });
}
