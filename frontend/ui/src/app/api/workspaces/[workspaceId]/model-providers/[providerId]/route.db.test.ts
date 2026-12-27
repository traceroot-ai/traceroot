import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";

// Opt in with a throwaway, migrated PostgreSQL database. The session is a fixture.
const databaseUrl = process.env.WORKSPACE_SEATS_TEST_DATABASE_URL;
const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));

vi.mock("@traceroot/core", async (load) => {
  const actual = await load<typeof import("@traceroot/core")>();
  const url = new URL(
    process.env.WORKSPACE_SEATS_TEST_DATABASE_URL ?? "postgresql://unused/unused",
  );
  url.searchParams.set("connection_limit", "10");
  // Lets the overlap test count only this file's lock waits.
  url.searchParams.set("application_name", "provider-rename-test");
  state.db = new actual.PrismaClient({ datasourceUrl: url.toString() });
  return { ...actual, prisma: state.db };
});
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
const getRequestSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/request-session", () => ({ getRequestSession }));

import { PATCH } from "./route";

describe.skipIf(!databaseUrl)("renaming a model provider on PostgreSQL", () => {
  let userId: string;
  let workspaceIds: string[];

  // One workspace whose detector, Agent model and Loop all use `source` with the label "Claude".
  const seedWorkspace = async (source: "byok" | "system") => {
    const id = crypto.randomUUID();
    workspaceIds.push(id);
    await state.db.workspace.create({
      data: { id, name: id, members: { create: { id, userId, role: "ADMIN" } } },
    });
    await state.db.modelProvider.create({
      data: {
        id,
        workspaceId: id,
        adapter: "anthropic",
        provider: "Claude",
        keyCipher: "cipher",
        keyPreview: "preview",
        createdBy: userId,
      },
    });
    await state.db.project.create({
      data: { id, workspaceId: id, name: "project", rcaProvider: "Claude", rcaSource: source },
    });
    await state.db.detector.create({
      data: {
        id,
        projectId: id,
        name: "detector",
        template: "blank",
        prompt: "prompt",
        outputSchema: {},
        detectionProvider: "Claude",
        detectionSource: source,
      },
    });
    await state.db.loop.create({
      data: {
        id,
        projectId: id,
        detectorId: id,
        name: "loop",
        instructions: "instructions",
        scheduleKind: "daily",
        provider: "Claude",
        source,
        createdBy: userId,
      },
    });
    return id;
  };

  const savedProviders = async (id: string) => {
    const project = await state.db.project.findUniqueOrThrow({
      where: { id },
      include: { detectors: true, loops: true },
    });
    return [project.rcaProvider, project.detectors[0].detectionProvider, project.loops[0].provider];
  };

  const rename = (id: string, provider: string) =>
    PATCH(
      new NextRequest(`http://localhost/api/workspaces/${id}/model-providers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ provider }),
      }),
      { params: Promise.resolve({ workspaceId: id, providerId: id }) },
    );

  beforeEach(async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
    userId = crypto.randomUUID();
    workspaceIds = [];
    getRequestSession.mockResolvedValue({ user: { id: userId } });
    await state.db.user.create({ data: { id: userId, email: `${userId}@example.com` } });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await state.db.loop.deleteMany({ where: { projectId: { in: workspaceIds } } });
    await state.db.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await state.db.user.deleteMany({ where: { id: userId } });
  });
  afterAll(() => state.db.$disconnect());

  it("keeps detectors, the Agent model and Loops on the renamed provider", async () => {
    const id = await seedWorkspace("byok");

    expect((await rename(id, "Production Claude")).status).toBe(200);

    expect(await savedProviders(id)).toEqual(Array(3).fill("Production Claude"));
  });

  it("leaves hosted models and other workspaces alone", async () => {
    const hosted = await seedWorkspace("system");
    const other = await seedWorkspace("byok");

    expect((await rename(hosted, "Production Claude")).status).toBe(200);

    expect(await savedProviders(hosted)).toEqual(Array(3).fill("Claude"));
    expect(await savedProviders(other)).toEqual(Array(3).fill("Claude"));
  });

  it("leaves no setting on an old name when two renames overlap", async () => {
    const id = await seedWorkspace("byok");

    const responses = await state.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM model_providers WHERE id = ${id} FOR UPDATE`;
        const renames = Promise.all([rename(id, "First"), rename(id, "Second")]);
        await vi.waitFor(
          async () => {
            const [result] = await state.db.$queryRaw<{ waiting: number }[]>`
              SELECT COUNT(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND application_name = 'provider-rename-test'
            `;
            expect(result.waiting).toBe(2);
          },
          { timeout: 5000 },
        );
        return { renames };
      },
      { timeout: 10000 },
    );
    const statuses = (await responses.renames).map((res) => res.status);

    const { provider } = await state.db.modelProvider.findUniqueOrThrow({ where: { id } });
    expect(await savedProviders(id)).toEqual(Array(3).fill(provider));
    expect(statuses.sort()).toEqual([200, 409]);
  });

  it("changes nothing when the new name is taken", async () => {
    const id = await seedWorkspace("byok");
    await state.db.modelProvider.create({
      data: {
        workspaceId: id,
        adapter: "openai",
        provider: "Taken",
        keyCipher: "cipher",
        keyPreview: "preview",
        createdBy: userId,
      },
    });

    expect((await rename(id, "Taken")).status).toBe(409);

    expect(await savedProviders(id)).toEqual(Array(3).fill("Claude"));
  });
});
