import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.TEST_DATABASE_URL;
const state = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
}));
vi.mock("@traceroot/core", async (load) => {
  const actual = await load<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL ?? "postgresql://unused/unused";
  state.db = new actual.PrismaClient({ datasourceUrl: url });
  return { ...actual, prisma: state.db };
});
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: () => true,
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
  successResponse: (data: unknown) => Response.json(data),
  requireAuth: vi.fn(),
  requireProjectAccess: vi.fn(),
}));

import { GET } from "./route";

type FeedRow = {
  id: string;
  traceId: string;
  spanId: string;
  value: string;
  source: string;
  createTime: string;
};

type FeedBody = {
  labels: FeedRow[];
  hasMore: boolean;
};

function read(params: Record<string, string | string[]>) {
  const url = new URL("http://localhost/api/internal/labels/feed");
  for (const [key, value] of Object.entries(params)) {
    for (const item of [value].flat()) url.searchParams.append(key, item);
  }
  return GET(new Request(url));
}

describe.skipIf(!databaseUrl)("internal label feed on PostgreSQL", () => {
  let suffix: string;
  let workspaceId: string;
  let projectId: string;
  let otherProjectId: string;

  beforeEach(async () => {
    suffix = crypto.randomUUID();
    workspaceId = `label-feed-ws-${suffix}`;
    projectId = `label-feed-proj-${suffix}`;
    otherProjectId = `label-feed-other-${suffix}`;
    await state.db.workspace.create({
      data: {
        id: workspaceId,
        name: "Label feed test",
        projects: {
          create: [
            {
              id: projectId,
              name: "Primary",
              labels: {
                create: [
                  { name: "good", createdBy: "test-user" },
                  { name: "bad", createdBy: "test-user" },
                ],
              },
            },
            {
              id: otherProjectId,
              name: "Other",
              labels: { create: [{ name: "good", createdBy: "test-user" }] },
            },
          ],
        },
      },
    });
  });

  afterEach(async () => {
    await state.db.workspace.deleteMany({ where: { id: workspaceId } });
  });

  afterAll(() => state.db.$disconnect());

  async function insertLabel(row: {
    id: string;
    projectId?: string;
    traceId?: string;
    spanId?: string;
    value?: string;
    source?: "HUMAN" | "SDK";
    authorId?: string;
    createTime: string;
  }) {
    await state.db.$executeRaw`
      INSERT INTO labels (id, project_id, trace_id, span_id, value, source, author_id, create_time)
      VALUES (
        ${row.id},
        ${row.projectId ?? projectId},
        ${row.traceId ?? "trace-1"},
        ${row.spanId ?? ""},
        ${row.value ?? "good"},
        ${row.source ?? "SDK"}::"LabelSource",
        ${row.authorId ?? "author-secret"},
        ${row.createTime}::timestamp
      )
    `;
  }

  it("pages by (create_time, id) across microsecond gaps and ties without duplicates or skips", async () => {
    const id = (name: string) => `${suffix}-${name}`;
    await insertLabel({ id: id("b"), createTime: "2026-01-01T10:00:00.123456" });
    await insertLabel({ id: id("a"), createTime: "2026-01-01T10:00:00.123457" });
    await insertLabel({ id: id("c2"), createTime: "2026-01-01T10:00:00.123458" });
    await insertLabel({ id: id("c1"), createTime: "2026-01-01T10:00:00.123458" });
    await insertLabel({ id: id("c3"), createTime: "2026-01-01T10:00:00.123458" });

    const seen: FeedRow[] = [];
    let cursor: { afterTime: string; afterId: string } | undefined;
    const pages: FeedBody[] = [];
    while (true) {
      const response = await read({ projectId, limit: "2", ...(cursor ?? {}) });
      expect(response.status).toBe(200);
      const body = (await response.json()) as FeedBody;
      pages.push(body);
      seen.push(...body.labels);
      if (!body.hasMore) break;
      const last = body.labels.at(-1)!;
      cursor = { afterTime: last.createTime, afterId: last.id };
    }

    expect(pages.map((p) => p.hasMore)).toEqual([true, true, false]);
    expect(seen.map((row) => [row.id, row.createTime])).toEqual([
      [id("b"), "2026-01-01T10:00:00.123456"],
      [id("a"), "2026-01-01T10:00:00.123457"],
      [id("c1"), "2026-01-01T10:00:00.123458"],
      [id("c2"), "2026-01-01T10:00:00.123458"],
      [id("c3"), "2026-01-01T10:00:00.123458"],
    ]);
  });

  it("holds back labels from the last 30 seconds while serving older rows", async () => {
    const oldId = `${suffix}-old`;
    const newId = `${suffix}-new`;
    await state.db.$executeRaw`
      INSERT INTO labels (id, project_id, trace_id, span_id, value, source, author_id, create_time)
      VALUES
        (${oldId}, ${projectId}, 'trace-1', '', 'good', 'SDK'::"LabelSource", 'u1', (now() AT TIME ZONE 'UTC') - interval '60 seconds'),
        (${newId}, ${projectId}, 'trace-1', '', 'good', 'SDK'::"LabelSource", 'u1', (now() AT TIME ZONE 'UTC') - interval '5 seconds')
    `;

    const response = await read({ projectId, limit: "10" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as FeedBody;
    expect(body.labels.map((row) => row.id)).toEqual([oldId]);
    expect(body.hasMore).toBe(false);
  });

  it("filters by traceId, value, time bounds, isolates projects, and omits author_id", async () => {
    const matchId = `${suffix}-match`;
    await insertLabel({
      id: matchId,
      traceId: "t1",
      spanId: "s1",
      value: "good",
      source: "HUMAN",
      authorId: "secret-author",
      createTime: "2026-01-02T00:00:00.000000",
    });
    await insertLabel({
      id: `${suffix}-wrong-value`,
      traceId: "t1",
      value: "bad",
      createTime: "2026-01-02T00:00:01.000000",
    });
    await insertLabel({
      id: `${suffix}-wrong-trace`,
      traceId: "t3",
      value: "good",
      createTime: "2026-01-02T00:00:02.000000",
    });
    await insertLabel({
      id: `${suffix}-at-upper-bound`,
      traceId: "t1",
      value: "good",
      createTime: "2026-01-03T00:00:00.000000",
    });
    await insertLabel({
      id: `${suffix}-other-project`,
      projectId: otherProjectId,
      traceId: "t1",
      value: "good",
      createTime: "2026-01-02T00:00:00.000000",
    });

    const filtered = await read({
      projectId,
      traceId: ["t1", "t2"],
      value: "good",
      createdAfter: "2026-01-02T00:00:00.000000",
      createdBefore: "2026-01-03T00:00:00.000000",
      limit: "10",
    });
    expect(filtered.status).toBe(200);
    const rawText = await filtered.text();
    expect(rawText).not.toContain("author");
    expect(rawText).not.toContain("secret-author");
    expect(JSON.parse(rawText)).toEqual({
      labels: [
        {
          id: matchId,
          traceId: "t1",
          spanId: "s1",
          value: "good",
          source: "HUMAN",
          createTime: "2026-01-02T00:00:00.000000",
        },
      ],
      hasMore: false,
    });
  });

  it.each(["2026-02-31T00:00:00.000000", "0000-01-01T00:00:00.000000"])(
    "rejects impossible timestamp %s with 400 without querying Postgres",
    async (badTimestamp) => {
      const spy = vi.spyOn(state.db, "$queryRaw");
      try {
        const response = await read({ projectId, createdAfter: badTimestamp, limit: "10" });
        expect(response.status).toBe(400);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    },
  );
});
