import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, Role } from "@traceroot/core";
import { generateApiKey, getKeyPrefix, hashApiKey } from "@/lib/api-keys";
import { API_KEY_SCOPES } from "@/lib/api-key-scope";
import { verifyInternalSecret } from "@/lib/auth-helpers";

const createKeySchema = z.object({
  userId: z.string().min(1, "userId is required"),
  projectId: z.string().min(1, "projectId is required"),
  name: z.string().min(1, "Name is required").max(100, "Name too long"),
  // Defaults to `ingest`; `admin` requires workspace ADMIN role below.
  scope: z.enum(API_KEY_SCOPES).optional(),
  expiresInDays: z.number().int().positive().max(3650).nullable().optional(),
});

// POST /api/internal/user-create-project-key — mints a project key for an authenticated userId.
export async function POST(request: NextRequest) {
  if (!verifyInternalSecret(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = createKeySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
  }

  const { userId, projectId, name, expiresInDays } = parsed.data;
  const scope = parsed.data.scope ?? "ingest";

  const project = await prisma.project.findUnique({
    where: { id: projectId, deleteTime: null },
    select: { id: true, name: true, workspaceId: true },
  });
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const membership = await prisma.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId: project.workspaceId, userId } },
    select: { role: true },
  });
  if (!membership || membership.role === Role.VIEWER) {
    return NextResponse.json({ error: "Insufficient project permissions" }, { status: 403 });
  }

  // Only workspace ADMINs may mint admin keys, matching the dashboard revoke threshold.
  if (scope === "admin" && membership.role !== Role.ADMIN) {
    return NextResponse.json(
      { error: "Minting an admin-scoped key requires the workspace admin role" },
      { status: 403 },
    );
  }

  const existing = await prisma.accessKey.findFirst({
    where: { projectId: project.id, name },
    select: { id: true },
  });
  if (existing) {
    return NextResponse.json(
      { error: `An API key named '${name}' already exists in this project` },
      { status: 409 },
    );
  }

  const secret = generateApiKey();
  const expireTime =
    expiresInDays === null || expiresInDays === undefined
      ? null
      : new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);

  const created = await prisma.accessKey.create({
    data: {
      id: crypto.randomUUID(),
      projectId: project.id,
      secretHash: hashApiKey(secret),
      keyHint: getKeyPrefix(secret),
      name,
      scope,
      expireTime,
    },
    select: {
      id: true,
      keyHint: true,
      name: true,
      projectId: true,
      scope: true,
      expireTime: true,
      createTime: true,
    },
  });

  // `key` is returned once; only its hash is stored.
  return NextResponse.json(
    {
      valid: true,
      id: created.id,
      name: created.name,
      hint: created.keyHint,
      project_id: created.projectId,
      project_name: project.name,
      scope: created.scope,
      expires_at: created.expireTime ? created.expireTime.toISOString() : null,
      created_at: created.createTime.toISOString(),
      key: secret,
    },
    { status: 201 },
  );
}
