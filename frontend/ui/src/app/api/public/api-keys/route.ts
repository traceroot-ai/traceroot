import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, type Prisma } from "@traceroot/core";
import { generateApiKey, getKeyPrefix, hashApiKey } from "@/lib/api-keys";
import { readLimitedJson } from "@/lib/eval/body";
import { parseScope } from "@/lib/api-key-scope";
import { publicError, requireApiKeyProject } from "@/lib/public-auth";

/**
 * Public project API keys — list and create.
 *
 * Exists so a CLI or CI job can obtain a credential for the project it is
 * already authenticated against, instead of asking a human to copy one out of
 * the dashboard. `traceroot setup` uses it to give a repository its own key
 * rather than reusing the developer's.
 *
 * The authenticating key's project is the only project reachable here; there is
 * no `project_id` input to confuse or abuse. A key can therefore mint siblings
 * for its own project but can never reach another one, and every sibling it
 * mints is `read` or `ingest`: an admin key comes only from a signed-in user's
 * own credential, never from another key.
 */

/** Well above the largest legal body (three short fields), far below harm. */
const MAX_BODY_BYTES = 64 * 1024;

const createKeySchema = z.object({
  name: z.string().min(1, "Name is required").max(100, "Name too long"),
  /**
   * Days until the new key expires. `null` means non-expiring, which is the
   * right default for an application credential: a key that silently expires
   * takes production tracing down at an arbitrary future date.
   */
  expires_in_days: z.number().int().positive().max(3650).nullable().optional(),
  /**
   * What the new key may do. Defaults to `ingest` — the credential a deployed
   * application carries should be able to send telemetry and read, and nothing
   * more, so that is the scope you get by not thinking about it. `read` is
   * narrower still: it reads project data but cannot send telemetry or change
   * anything, for a job that only needs to look.
   *
   * `admin` parses only so that it can be refused by name, below.
   */
  scope: z.enum(["read", "ingest", "admin"]).optional(),
});

/** The key metadata both routes read back. Never the secret or its hash. */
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

/** Serialized key metadata. Never includes the secret. */
function serializeKey(key: Prisma.AccessKeyGetPayload<{ select: typeof keyMetadataSelect }>) {
  return {
    id: key.id,
    name: key.name,
    hint: key.keyHint,
    project_id: key.projectId,
    // Narrowed the way enforcement narrows it, so an unrecognised stored value
    // is reported as the `ingest` it is enforced as, not echoed back verbatim.
    scope: parseScope(key.scope),
    expires_at: key.expireTime ? key.expireTime.toISOString() : null,
    last_used_at: key.lastUseTime ? key.lastUseTime.toISOString() : null,
    created_at: key.createTime.toISOString(),
  };
}

// GET /api/public/api-keys — list this project's keys (metadata only).
export async function GET(request: NextRequest) {
  // Enumerating a project's credentials is reconnaissance if an ingest key
  // leaks, so it is a management operation like minting one.
  const result = await requireApiKeyProject(request, { require: "admin" });
  if (!result.ok) {
    return result.response;
  }

  const keys = await prisma.accessKey.findMany({
    where: { projectId: result.auth.projectId },
    select: keyMetadataSelect,
    orderBy: { createTime: "desc" },
  });

  // Callers list before creating, to reuse an existing key rather than
  // accumulating a new one on every run.
  return NextResponse.json({ keys: keys.map(serializeKey) });
}

// POST /api/public/api-keys — mint a key for this project.
export async function POST(request: NextRequest) {
  // Without this, a leaked ingest key could mint itself successors that outlive
  // its revocation.
  const result = await requireApiKeyProject(request, { require: "admin" });
  if (!result.ok) {
    return result.response;
  }

  // Bounded on the wire, not after parsing. `request.json()` buffers the whole
  // body with no ceiling — the Pages Router's `bodyParser.sizeLimit` does not
  // apply to Route Handlers — and the gateway's own limit only covers callers who
  // come through it, while a project key can POST here directly. The schema's
  // 100-character `name` is checked after the parse, so it bounds nothing.
  // (The reader lives under `lib/eval/` for historical reasons; it is generic.)
  const read = await readLimitedJson(request, MAX_BODY_BYTES);
  if (!read.ok) {
    return publicError(read.status === 413 ? "Request body too large" : read.error, read.status);
  }

  const parsed = createKeySchema.safeParse(read.value);
  if (!parsed.success) {
    return publicError(parsed.error.issues[0].message, 400);
  }
  const { name, expires_in_days } = parsed.data;

  // A key minted by a key is `read` or `ingest`, never `admin`. If an admin key
  // could mint an admin key, whoever holds a leaked one could mint a fresh successor, and
  // revoking the leak would no longer evict them. Refused rather than quietly
  // downgraded, so a caller that asked for admin is not handed a key that cannot
  // do what it asked for. Every request here is key-authenticated, and both the
  // gateway and a direct call land on this check.
  if (parsed.data.scope === "admin") {
    return publicError(
      "An API key can only create read- or ingest-scoped keys. Create an admin key with a signed-in user's credential.",
      403,
    );
  }
  const scope = parsed.data.scope ?? "ingest";

  // A duplicate name is almost always a client that failed to check for an
  // existing key first; refuse rather than silently growing a pile of
  // identically-named credentials nobody can tell apart later.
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

  // `key` is returned exactly once, here. It is never recoverable afterwards —
  // only the hash is stored — so a caller that discards it must mint another.
  return NextResponse.json({ ...serializeKey(created), key: secret }, { status: 201 });
}
