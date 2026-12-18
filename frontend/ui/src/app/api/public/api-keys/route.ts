import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, type Prisma } from "@traceroot/core";
import { generateApiKey, getKeyPrefix, hashApiKey } from "@/lib/api-keys";
import { readLimitedJson } from "@/lib/eval/body";
import { API_KEY_SCOPES, parseScope } from "@/lib/api-key-scope";
import { publicError, requireApiKeyProject } from "@/lib/public-auth";

const MAX_BODY_BYTES = 64 * 1024;

const createKeySchema = z.object({
  name: z.string().min(1, "Name is required").max(100, "Name too long"),
  expires_in_days: z.number().int().positive().max(3650).nullable().optional(),
  // `admin` parses here so the handler below can refuse it with 403 by name.
  scope: z.enum(API_KEY_SCOPES).optional(),
});

const keyMetadataSelect = {
  id: true,
  keyHint: true,
  name: true,
  projectId: true,
  scope: true,
  expireTime: true,
  lastUseTime: true,
  createTime: true,
} satisfies Prisma.AccessKeySelect;

function serializeKey(key: Prisma.AccessKeyGetPayload<{ select: typeof keyMetadataSelect }>) {
  return {
    id: key.id,
    name: key.name,
    hint: key.keyHint,
    project_id: key.projectId,
    scope: parseScope(key.scope),
    expires_at: key.expireTime ? key.expireTime.toISOString() : null,
    last_used_at: key.lastUseTime ? key.lastUseTime.toISOString() : null,
    created_at: key.createTime.toISOString(),
  };
}

// GET /api/public/api-keys — list this project's keys (metadata only).
export async function GET(request: NextRequest) {
  const result = await requireApiKeyProject(request, { require: "admin" });
  if (!result.ok) {
    return result.response;
  }

  const keys = await prisma.accessKey.findMany({
    where: { projectId: result.auth.projectId },
    select: keyMetadataSelect,
    orderBy: { createTime: "desc" },
  });

  return NextResponse.json({ keys: keys.map(serializeKey) });
}

// POST /api/public/api-keys — mint a key for the caller's project.
export async function POST(request: NextRequest) {
  const result = await requireApiKeyProject(request, { require: "admin" });
  if (!result.ok) {
    return result.response;
  }

  // Bound raw bytes before JSON parsing (direct calls bypass gateway limits).
  const read = await readLimitedJson(request, MAX_BODY_BYTES);
  if (!read.ok) {
    return publicError(read.status === 413 ? "Request body too large" : read.error, read.status);
  }

  const parsed = createKeySchema.safeParse(read.value);
  if (!parsed.success) {
    return publicError(parsed.error.issues[0].message, 400);
  }
  const { name, expires_in_days } = parsed.data;

  // Keys cannot mint admin keys, preventing a leaked admin key from minting successors.
  if (parsed.data.scope === "admin") {
    return publicError(
      "An API key can only create read- or ingest-scoped keys. Create an admin key with a signed-in user's credential.",
      403,
    );
  }
  const scope = parsed.data.scope ?? "ingest";

  const existing = await prisma.accessKey.findFirst({
    where: { projectId: result.auth.projectId, name },
    select: { id: true },
  });
  if (existing) {
    return publicError(`An API key named '${name}' already exists in this project`, 409);
  }

  const secret = generateApiKey();
  const expireTime =
    expires_in_days === null || expires_in_days === undefined
      ? null
      : new Date(Date.now() + expires_in_days * 24 * 60 * 60 * 1000);

  const created = await prisma.accessKey.create({
    data: {
      id: crypto.randomUUID(),
      projectId: result.auth.projectId,
      secretHash: hashApiKey(secret),
      keyHint: getKeyPrefix(secret),
      name,
      scope,
      expireTime,
    },
    select: keyMetadataSelect,
  });

  // `key` is returned once; only its hash is stored.
  return NextResponse.json({ ...serializeKey(created), key: secret }, { status: 201 });
}
