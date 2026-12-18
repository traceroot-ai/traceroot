import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  verifyInternalSecret: vi.fn(),
}));

vi.mock("@traceroot/core", async () => {
  const { Prisma } = await vi.importActual<typeof import("@prisma/client")>("@prisma/client");
  return { Prisma, prisma: { $queryRaw: mocks.queryRaw } };
});
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: mocks.verifyInternalSecret,
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
  successResponse: (data: unknown) => Response.json(data),
}));

import { Prisma } from "@prisma/client";
import { GET } from "./route";

function read(params: Record<string, string | string[]>) {
  const url = new URL("http://localhost/api/internal/labels/feed");
  for (const [key, value] of Object.entries(params)) {
    for (const item of [value].flat()) url.searchParams.append(key, item);
  }
  return GET(new Request(url));
}

/** The SQL text and bound values of the last $queryRaw call. */
function lastQuery() {
  const [strings, ...values] = mocks.queryRaw.mock.calls.at(-1)!;
  const sql = Prisma.sql(strings, ...values);
  return { text: sql.text.replace(/\s+/g, " "), values: sql.values };
}

function row(id: string, createTime: string) {
  return { id, traceId: "trace-a", spanId: "", value: "good", source: "SDK", createTime };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.verifyInternalSecret.mockReturnValue(true);
  mocks.queryRaw.mockResolvedValue([]);
});

describe("internal label feed", () => {
  it("refuses a request without the internal secret", async () => {
    mocks.verifyInternalSecret.mockReturnValue(false);

    const response = await read({ projectId: "project-a", limit: "10" });

    expect(response.status).toBe(401);
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it("reads one project in keyset order, holding back the newest rows", async () => {
    await read({ projectId: "project-a", limit: "10" });

    const { text, values } = lastQuery();
    expect(text).toContain("FROM labels WHERE project_id = $1");
    expect(text).toContain("create_time < (now() AT TIME ZONE 'UTC') - interval '30 seconds'");
    expect(text).toContain("to_char(create_time, 'YYYY-MM-DD\"T\"HH24:MI:SS.US')");
    expect(text).toContain("ORDER BY create_time, id LIMIT $2");
    expect(text).not.toContain("author_id");
    expect(values).toEqual(["project-a", 11]);
  });

  it("passes the cursor and filters through as exact microsecond text", async () => {
    await read({
      projectId: "project-a",
      traceId: ["trace-a", "trace-b"],
      value: "good",
      createdAfter: "2026-12-01T00:00:00.000000",
      createdBefore: "2026-12-02T00:00:00.000000",
      afterTime: "2026-12-01T10:00:00.123457",
      afterId: "label-b",
      limit: "2",
    });

    const { text, values } = lastQuery();
    expect(text).toContain("trace_id IN ($2,$3)");
    expect(text).toContain("value = $4");
    expect(text).toContain("create_time >= $5::timestamp");
    expect(text).toContain("create_time < $6::timestamp");
    expect(text).toContain("(create_time, id) > ($7::timestamp, $8)");
    expect(values).toEqual([
      "project-a",
      "trace-a",
      "trace-b",
      "good",
      "2026-12-01T00:00:00.000000",
      "2026-12-02T00:00:00.000000",
      "2026-12-01T10:00:00.123457",
      "label-b",
      3,
    ]);
  });

  it("keeps rows a microsecond apart distinct and reports whether more remain", async () => {
    mocks.queryRaw.mockResolvedValue([
      row("label-b", "2026-12-01T10:00:00.123456"),
      row("label-a", "2026-12-01T10:00:00.123457"),
      row("label-c", "2026-12-01T10:00:00.123458"),
    ]);

    const response = await read({ projectId: "project-a", limit: "2" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      labels: [
        row("label-b", "2026-12-01T10:00:00.123456"),
        row("label-a", "2026-12-01T10:00:00.123457"),
      ],
      hasMore: true,
    });
  });

  it("reports the end of the feed", async () => {
    mocks.queryRaw.mockResolvedValue([row("label-a", "2026-12-01T10:00:00.123457")]);

    const response = await read({ projectId: "project-a", limit: "2" });

    expect(await response.json()).toEqual({
      labels: [row("label-a", "2026-12-01T10:00:00.123457")],
      hasMore: false,
    });
  });

  it.each([
    ["no project", { limit: "10" }],
    ["no limit", { projectId: "project-a" }],
    ["a limit over the page cap", { projectId: "project-a", limit: "501" }],
    [
      "too many traces",
      {
        projectId: "project-a",
        limit: "10",
        traceId: Array.from({ length: 101 }, (_, i) => `t${i}`),
      },
    ],
    [
      "a millisecond cursor",
      { projectId: "project-a", limit: "10", afterTime: "2026-12-01T10:00:00.123", afterId: "x" },
    ],
    [
      "a cursor time without its id",
      { projectId: "project-a", limit: "10", afterTime: "2026-12-01T10:00:00.123456" },
    ],
    [
      "an impossible month",
      { projectId: "project-a", limit: "10", createdAfter: "2026-13-01T00:00:00.000000" },
    ],
    [
      "a calendar rollover date",
      { projectId: "project-a", limit: "10", createdAfter: "2026-02-31T00:00:00.000000" },
    ],
    [
      "year 0000",
      { projectId: "project-a", limit: "10", createdAfter: "0000-01-01T00:00:00.000000" },
    ],
    [
      "hour 24",
      { projectId: "project-a", limit: "10", createdAfter: "2026-01-01T24:00:00.000000" },
    ],
    ["an empty value", { projectId: "project-a", limit: "10", value: "" }],
    [
      "a value over 100 code points",
      { projectId: "project-a", limit: "10", value: "v".repeat(101) },
    ],
    [
      "a trace id over 128 code points",
      { projectId: "project-a", limit: "10", traceId: "\u{1F600}".repeat(129) },
    ],
  ])("rejects %s", async (_, params) => {
    const response = await read(params);

    expect(response.status).toBe(400);
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it("matches a value exactly, without trimming it", async () => {
    await read({ projectId: "project-a", limit: "10", value: " good " });

    expect(lastQuery().values).toEqual(["project-a", " good ", 11]);
  });

  it("measures ids in code points, as the public gateway does", async () => {
    // 128 emoji are 256 UTF-16 units but 128 code points: the gateway accepts them.
    const response = await read({
      projectId: "project-a",
      limit: "10",
      traceId: "\u{1F600}".repeat(128),
      afterTime: "2026-12-01T10:00:00.123456",
      afterId: "\u{1F600}".repeat(128),
    });

    expect(response.status).toBe(200);
  });
});
