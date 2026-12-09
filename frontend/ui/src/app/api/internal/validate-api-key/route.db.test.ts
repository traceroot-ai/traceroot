import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import { generateApiKey, getKeyPrefix, hashApiKey } from "@/lib/api-keys";

const databaseUrl = process.env.TEST_DATABASE_URL;
const state = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
}));

vi.mock("@traceroot/core", async (load) => {
  const actual = await load<typeof import("@traceroot/core")>();
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://unused/unused");
  state.db = new actual.PrismaClient({ datasourceUrl: url.toString() });
  return { ...actual, prisma: state.db };
});
vi.mock("@/env", () => ({ env: { TRACEROOT_CLOUD_ENV: undefined } }));
vi.mock("@/lib/auth-helpers", async () => {
  const { verifyInternalSecret } = await import("@/lib/internal-secret");
  return { verifyInternalSecret };
});

import { POST } from "./route";
import { resolveApiKeyProject } from "@/lib/public-auth";

describe.skipIf(!databaseUrl)("validate-api-key and key scopes on PostgreSQL", () => {
  let workspaceId: string;
  let projectId: string;
  const internalSecret = process.env.INTERNAL_API_SECRET!;

  beforeEach(async () => {
    const suffix = crypto.randomUUID();
    workspaceId = `scope-ws-${suffix}`;
    projectId = `scope-proj-${suffix}`;
    await state.db.workspace.create({
      data: {
        id: workspaceId,
        name: "Scope test workspace",
        billingPlan: "pro",
        projects: {
          create: { id: projectId, name: "Scope test project" },
        },
      },
    });
  });

  afterEach(async () => {
    await state.db.workspace.deleteMany({ where: { id: workspaceId } });
  });

  afterAll(() => state.db.$disconnect());

  async function seedKey(scope: "read" | "ingest" | "admin") {
    const rawKey = generateApiKey();
    const keyHash = hashApiKey(rawKey);
    const key = await state.db.accessKey.create({
      data: {
        id: crypto.randomUUID(),
        projectId,
        secretHash: keyHash,
        keyHint: getKeyPrefix(rawKey),
        name: `${scope}-key`,
        scope,
      },
    });
    return { id: key.id, rawKey, keyHash };
  }

  function validate(body: Record<string, unknown>) {
    return POST(
      new NextRequest("http://localhost/api/internal/validate-api-key", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Internal-Secret": internalSecret,
        },
        body: JSON.stringify(body),
      }),
    );
  }

  it("rejects a stored read key without acceptsScopes and accepts it with acceptsScopes: ['read']", async () => {
    const { id, keyHash } = await seedKey("read");

    const refusedRes = await validate({ keyHash });
    expect(refusedRes.status).toBe(200);
    expect(await refusedRes.json()).toMatchObject({ valid: false });
    expect((await state.db.accessKey.findUniqueOrThrow({ where: { id } })).lastUseTime).toBeNull();

    const acceptedRes = await validate({ keyHash, acceptsScopes: ["read"] });
    expect(acceptedRes.status).toBe(200);
    expect(await acceptedRes.json()).toMatchObject({ valid: true, projectId, scope: "read" });
    expect(
      (await state.db.accessKey.findUniqueOrThrow({ where: { id } })).lastUseTime,
    ).toBeInstanceOf(Date);
  });

  it.each(["ingest", "admin"] as const)(
    "accepts a stored %s key without acceptsScopes",
    async (scope) => {
      const { id, keyHash } = await seedKey(scope);

      const res = await validate({ keyHash });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ valid: true, projectId, scope });
      expect(
        (await state.db.accessKey.findUniqueOrThrow({ where: { id } })).lastUseTime,
      ).toBeInstanceOf(Date);
    },
  );

  it("resolves a stored read key on GET and refuses POST and admin GET as read_only", async () => {
    const { id, rawKey } = await seedKey("read");
    const req = (method: string) =>
      new Request("http://localhost/api/public/datasets", {
        method,
        headers: { authorization: `Bearer ${rawKey}` },
      });

    expect(await resolveApiKeyProject(req("GET"))).toMatchObject({
      ok: true,
      auth: { projectId, scope: "read" },
    });
    expect(await resolveApiKeyProject(req("POST"))).toEqual({
      ok: false,
      reason: "read_only",
    });
    expect(await resolveApiKeyProject(req("GET"), { require: "admin" })).toEqual({
      ok: false,
      reason: "read_only",
    });

    await vi.waitFor(async () => {
      expect(
        (await state.db.accessKey.findUniqueOrThrow({ where: { id } })).lastUseTime,
      ).toBeInstanceOf(Date);
    });
  });
});
