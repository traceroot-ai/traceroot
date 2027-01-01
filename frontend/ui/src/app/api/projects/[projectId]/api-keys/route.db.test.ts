import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.TEST_DATABASE_URL;
const state = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  user: { id: "", email: "", name: "Test" },
}));

vi.mock("@traceroot/core", async (load) => {
  const actual = await load<typeof import("@traceroot/core")>();
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://unused/unused");
  state.db = new actual.PrismaClient({ datasourceUrl: url.toString() });
  return { ...actual, prisma: state.db };
});
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("@/lib/request-session", () => ({
  getRequestSession: async () => ({ user: { ...state.user } }),
}));
vi.mock("@/lib/demo-workspace", () => ({
  DEMO_VIEWER_FORBIDDEN: "Forbidden",
  isDemoViewer: () => false,
}));
vi.mock("@/lib/posthog-server", () => ({
  captureServerEvent: vi.fn(),
}));

import { GET, POST } from "./route";
import { PATCH } from "./[keyId]/route";

describe.skipIf(!databaseUrl)("project api-keys routes on PostgreSQL", () => {
  let userId: string;
  let workspaceId: string;
  let projectId: string;

  beforeEach(async () => {
    const suffix = crypto.randomUUID();
    userId = `keys-user-${suffix}`;
    workspaceId = `keys-ws-${suffix}`;
    projectId = `keys-proj-${suffix}`;
    state.user = { id: userId, email: `${suffix}@example.test`, name: "Member" };
    await state.db.user.create({ data: { ...state.user, emailVerified: true } });
    await state.db.workspace.create({
      data: {
        id: workspaceId,
        name: "API keys test workspace",
        billingPlan: "pro",
        members: { create: { id: crypto.randomUUID(), userId, role: "MEMBER" } },
        projects: { create: { id: projectId, name: "API keys test project" } },
      },
    });
  });

  afterEach(async () => {
    await state.db.workspace.deleteMany({ where: { id: workspaceId } });
    await state.db.user.deleteMany({ where: { id: userId } });
  });

  afterAll(() => state.db.$disconnect());

  function postKey(body: Record<string, unknown>) {
    return POST(
      new NextRequest(`http://localhost/api/projects/${projectId}/api-keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ projectId }) },
    );
  }

  function listKeys() {
    return GET(new NextRequest(`http://localhost/api/projects/${projectId}/api-keys`), {
      params: Promise.resolve({ projectId }),
    });
  }

  function patchKey(keyId: string, body: Record<string, unknown>) {
    return PATCH(
      new NextRequest(`http://localhost/api/projects/${projectId}/api-keys/${keyId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ projectId, keyId }) },
    );
  }

  it("persists read and default ingest scopes, rejects admin without writing, and returns stored scopes on GET and PATCH", async () => {
    const defaultRes = await postKey({ name: "Default SDK" });
    expect(defaultRes.status).toBe(201);
    const defaultBody = await defaultRes.json();
    expect(defaultBody.scope).toBe("ingest");

    const readRes = await postKey({ name: "Exports", scope: "read" });
    expect(readRes.status).toBe(201);
    const readBody = await readRes.json();
    expect(readBody.scope).toBe("read");

    const adminRes = await postKey({ name: "Forbidden Admin", scope: "admin" });
    expect(adminRes.status).toBe(400);

    const rows = await state.db.accessKey.findMany({
      where: { projectId },
      select: { id: true, scope: true },
    });
    expect(rows).toHaveLength(2);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.scope]))).toEqual({
      [defaultBody.id]: "ingest",
      [readBody.id]: "read",
    });

    const listRes = await listKeys();
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { access_keys: { id: string; scope: string }[] };
    expect(Object.fromEntries(listBody.access_keys.map((k) => [k.id, k.scope]))).toEqual({
      [defaultBody.id]: "ingest",
      [readBody.id]: "read",
    });

    const patchRes = await patchKey(readBody.id, { name: "BI Exports" });
    expect(patchRes.status).toBe(200);
    expect(await patchRes.json()).toMatchObject({
      id: readBody.id,
      name: "BI Exports",
      scope: "read",
    });
  });
});
