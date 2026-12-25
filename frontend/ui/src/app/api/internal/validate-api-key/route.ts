import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, PlanType } from "@traceroot/core";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { parseScope } from "@/lib/public-auth";

const LAST_USE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

const validateKeySchema = z.object({
  keyHash: z.string().min(1, "Key hash is required"),
  // Scopes beyond ingest/admin that the caller enforces; required to admit `read` keys.
  acceptsScopes: z.array(z.string()).optional(),
});

// POST /api/internal/validate-api-key
export async function POST(request: NextRequest) {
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

  if (accessKey.project.deleteTime) {
    return NextResponse.json({ valid: false, error: "Project has been deleted" }, { status: 200 });
  }

  if (accessKey.expireTime && accessKey.expireTime < new Date()) {
    return NextResponse.json({ valid: false, error: "API key has expired" }, { status: 200 });
  }

  const scope = parseScope(accessKey.scope);

  // Refuse `read` keys to backends that haven't declared `read` enforcement.
  if (scope === "read" && !acceptsScopes?.includes("read")) {
    return NextResponse.json(
      { valid: false, error: "This API key's scope is not supported by this API version" },
      { status: 200 },
    );
  }

  // Every ingest request lands here, so a busy key must not write its row each time.
  const now = new Date();
  if (
    !accessKey.lastUseTime ||
    now.getTime() - accessKey.lastUseTime.getTime() >= LAST_USE_REFRESH_INTERVAL_MS
  ) {
    await prisma.accessKey.update({
      where: { id: accessKey.id },
      data: { lastUseTime: now },
    });
  }

  const billingPlan = accessKey.project.workspace.billingPlan || PlanType.FREE;

  return NextResponse.json({
    valid: true,
    projectId: accessKey.projectId,
    projectName: accessKey.project.name,
    workspaceId: accessKey.project.workspace.id,
    workspaceName: accessKey.project.workspace.name,
    keyName: accessKey.name ?? null,
    keyHint: accessKey.keyHint,
    scope,
    billingPlan,
    ingestionBlocked: accessKey.project.workspace.ingestionBlocked,
    expiresAt: accessKey.expireTime?.toISOString() ?? null,
  });
}
