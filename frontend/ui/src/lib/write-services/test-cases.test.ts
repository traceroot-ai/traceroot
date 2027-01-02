/**
 * saveTraceAsTestCase: the save-from-trace write behind the public API and the in-app
 * agent. Datasets, versions and cases live in the in-memory fake prisma; the tenancy
 * rows are mocks; the trace store is a stubbed `fetch`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Prisma } from "@prisma/client";

const db = vi.hoisted(() => ({
  project: { findUnique: vi.fn() },
  workspaceMember: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
  auditLog: { create: vi.fn() },
}));

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const { fakePrisma } = await import("@/lib/eval/__tests__/fake-prisma");
  const prisma = {
    ...db,
    // Getters: reset() replaces the fake's models.
    get dataset() {
      return fakePrisma.dataset;
    },
    get datasetVersion() {
      return fakePrisma.datasetVersion;
    },
    get testCase() {
      return fakePrisma.testCase;
    },
    $transaction: <T>(fn: (tx: typeof fakePrisma) => Promise<T>) => fakePrisma.$transaction(fn),
  };
  return { ...actual, prisma };
});
vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "test-internal-secret" } }));

import { fakePrisma } from "@/lib/eval/__tests__/fake-prisma";
import { decodeJsonValue } from "@/lib/eval/json-value";
import { saveTraceAsTestCase, TraceStoreUnavailable } from "./test-cases";

const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
const OBSERVED_OUTPUT = "OBSERVED OUTPUT THAT MUST NEVER BE EXPECTED";

type SpanRow = { span_id: string; parent_span_id: string | null; name: string; span_kind: string };
type Io = { input: string | null; output: string | null; metadata: string | null };

/** What the stubbed trace store holds; tests edit it before saving. */
let store: {
  traceStatus: number;
  traceStart: string;
  spans: SpanRow[];
  io: Record<string, Io>;
  ioStatus: number;
};
const fetchMock = vi.fn();

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function fakeFetch(url: string | URL) {
  const path = new URL(String(url)).pathname;
  const io = /^\/api\/v1\/projects\/p1\/traces\/([^/]+)\/spans\/([^/]+)\/io$/.exec(path);
  if (io) {
    const body = store.io[decodeURIComponent(io[2])];
    if (store.ioStatus !== 200) return json(store.ioStatus, { detail: "boom" });
    if (!body) return json(404, { detail: "Span not found" });
    return json(200, { span_id: io[2], trace_id: io[1], ...body });
  }
  const trace = /^\/api\/v1\/projects\/p1\/traces\/([^/]+)$/.exec(path);
  if (trace) {
    if (store.traceStatus !== 200) return json(store.traceStatus, { detail: "Trace not found" });
    return json(200, {
      trace_id: decodeURIComponent(trace[1]),
      project_id: "p1",
      name: "support-agent",
      trace_start_time: store.traceStart,
      spans: store.spans.map((s) => ({ ...s, trace_id: trace[1], input: null, output: null })),
    });
  }
  return json(404, { detail: "Not Found" });
}

/** The store answers `body` verbatim with a 200 for one read; the other read is as usual. */
function storeAnswers(read: "trace" | "io", body: unknown) {
  fetchMock.mockImplementation(async (url: string | URL) => {
    const isIo = new URL(String(url)).pathname.endsWith("/io");
    return isIo === (read === "io") ? json(200, body) : fakeFetch(url);
  });
}

const provenance = { transport: "public-api" as const };
const base = {
  actorUserId: "u1",
  projectId: "p1",
  datasetId: "ds_client",
  traceId: "tr_1",
  provenance,
};

function save(over: Partial<Parameters<typeof saveTraceAsTestCase>[0]> = {}) {
  return saveTraceAsTestCase({ ...base, ...over });
}

/** The project row the access check reads, with its workspace's plan. */
function ownedBy(workspace: { billingPlan: string } | null) {
  db.project.findUnique.mockResolvedValue({ workspaceId: "w1", deleteTime: null, workspace });
}

function currentCases() {
  const dataset = fakePrisma.dataset.rows.find((d) => d.id === "ds_row")!;
  return fakePrisma.testCase.rows.filter((c) => c.datasetVersionId === dataset.currentVersionId);
}

function savedRow(spanId = "sp_root") {
  return currentCases().find((c) => c.sourceSpanId === spanId)!;
}

beforeEach(() => {
  fakePrisma.reset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(fakeFetch);
  vi.stubGlobal("fetch", fetchMock);
  for (const model of Object.values(db)) for (const fn of Object.values(model)) fn.mockReset();

  ownedBy({ billingPlan: "pro" });
  db.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
  db.user.findUnique.mockResolvedValue({ email: "dev@example.com" });
  db.auditLog.create.mockResolvedValue({});

  store = {
    traceStatus: 200,
    traceStart: daysAgo(0.01),
    spans: [
      { span_id: "sp_root", parent_span_id: null, name: "support-agent", span_kind: "AGENT" },
      { span_id: "sp_llm", parent_span_id: "sp_root", name: "chat gpt-5", span_kind: "LLM" },
    ],
    io: {
      sp_root: { input: "Where is my refund?", output: OBSERVED_OUTPUT, metadata: "{}" },
      sp_llm: { input: '{"messages":[1]}', output: OBSERVED_OUTPUT, metadata: null },
    },
    ioStatus: 200,
  };

  fakePrisma.dataset.rows.push({
    id: "ds_row",
    projectId: "p1",
    clientDatasetId: "ds_client",
    key: "support",
    name: "Support",
    currentVersionId: "dv1",
  });
  fakePrisma.datasetVersion.rows.push({
    id: "dv1",
    datasetId: "ds_row",
    projectId: "p1",
    versionNumber: 1,
    label: "v1",
  });
  fakePrisma.testCase.rows.push({
    id: "row1",
    testCaseId: "case-1",
    datasetVersionId: "dv1",
    datasetId: "ds_row",
    projectId: "p1",
    input: '"older case"',
    expected: '"billing"',
    review: "ready",
    captureReason: "manual",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("saveTraceAsTestCase: a new case", () => {
  it("saves the root span's input as a needs_review case in a new version", async () => {
    const result = await save();

    expect(result).toMatchObject({ ok: true, created: true });
    if (!result.ok) return;
    const row = savedRow();
    expect(result.data).toEqual({
      testCase: {
        testCaseId: row.testCaseId,
        datasetId: "ds_client",
        review: "needs_review",
        expectedSet: false,
        captureReason: "manual",
        sourceTraceId: "tr_1",
        sourceSpanId: "sp_root",
        sourceSpanName: "support-agent",
        sourceSpanKind: "AGENT",
        inputPreview: "Where is my refund?",
      },
      dataset: { id: "ds_row", name: "Support" },
      datasetVersionId: fakePrisma.dataset.rows[0].currentVersionId,
      versionNumber: 2,
    });
    // The input text as given, JSON-encoded like every other case.
    expect(decodeJsonValue(row.input as string)).toBe("Where is my refund?");
    expect(row).toMatchObject({
      expected: null,
      review: "needs_review",
      captureReason: "manual",
      addedBy: "dev@example.com",
    });
    // v1 keeps its one case; v2 holds both.
    expect(fakePrisma.testCase.rows.filter((c) => c.datasetVersionId === "dv1")).toHaveLength(1);
    expect(currentCases()).toHaveLength(2);
  });

  it("saves the span it is given", async () => {
    const result = await save({ spanId: "sp_llm" });

    expect(result.ok && result.data.testCase).toMatchObject({
      sourceSpanId: "sp_llm",
      sourceSpanName: "chat gpt-5",
      sourceSpanKind: "LLM",
    });
    // Copied as given, not reformatted.
    expect(decodeJsonValue(savedRow("sp_llm").input as string)).toBe('{"messages":[1]}');
  });

  it("stores the given expected and reports it set", async () => {
    const result = await save({ expected: "Refunds take 5 days" });

    expect(result.ok && result.data.testCase.expectedSet).toBe(true);
    expect(decodeJsonValue(savedRow().expected as string)).toBe("Refunds take 5 days");
  });

  it.each([
    ["empty", ""],
    ["whitespace only", "  \n"],
    ["blank past the length cap", " ".repeat(1_000_001)],
  ])("stores a blank expected (%s) as none and reports it not set", async (_, expected) => {
    const result = await save({ expected });

    expect(result).toMatchObject({ ok: true, created: true });
    expect(result.ok && result.data.testCase.expectedSet).toBe(false);
    expect(savedRow().expected).toBeNull();
  });

  it("stores a non-blank expected exactly as given, untrimmed", async () => {
    const result = await save({ expected: "  x " });

    expect(result.ok && result.data.testCase.expectedSet).toBe(true);
    expect(decodeJsonValue(savedRow().expected as string)).toBe("  x ");
  });

  it("stores the given metadata on the case", async () => {
    await save({ metadata: { ticket: "T-1" } });
    expect(savedRow().metadata).toEqual({ ticket: "T-1" });
  });

  it("never copies the span's output into expected or anywhere else on the case", async () => {
    await save();
    await save({ spanId: "sp_llm", expected: null });

    for (const row of fakePrisma.testCase.rows) {
      expect(JSON.stringify(row)).not.toContain(OBSERVED_OUTPUT);
    }
    expect(savedRow().expected).toBeNull();
    expect(savedRow("sp_llm").expected).toBeNull();
  });

  it("addresses the dataset by its row ID as well, and answers its public ID", async () => {
    const result = await save({ datasetId: "ds_row" });
    expect(result.ok && result.data.testCase.datasetId).toBe("ds_client");
  });

  it("answers the dataset's row ID and name beside the public ID, for its page link", async () => {
    const created = await save({ datasetId: "ds_client" });
    const again = await save({ datasetId: "ds_row" });

    for (const result of [created, again]) {
      expect(result.ok && result.data.dataset).toEqual({ id: "ds_row", name: "Support" });
      expect(result.ok && result.data.testCase.datasetId).toBe("ds_client");
    }
    expect(created.ok && created.created).toBe(true);
    expect(again.ok && again.created).toBe(false);
  });

  it("answers the row ID as the dataset ID when the dataset has no client ID", async () => {
    delete fakePrisma.dataset.rows[0].clientDatasetId;
    const result = await save({ datasetId: "ds_row" });
    expect(result.ok && result.data.testCase.datasetId).toBe("ds_row");
  });

  it("cuts the input preview at 200 characters", async () => {
    store.io.sp_root.input = "x".repeat(250);
    const result = await save();
    expect(result.ok && result.data.testCase.inputPreview).toBe("x".repeat(200));
  });

  it("stamps the channel in the version note: public API", async () => {
    await save();
    const v2 = fakePrisma.datasetVersion.rows.find((v) => v.versionNumber === 2)!;
    expect(v2.note).toBe("Added a test case from a trace (public API)");
    expect(v2.createdBy).toBe("dev@example.com");
  });

  it("stamps the channel in the version note: in-app agent", async () => {
    await save({ provenance: { transport: "agent", agentSessionId: "as1" } });
    const v2 = fakePrisma.datasetVersion.rows.find((v) => v.versionNumber === 2)!;
    expect(v2.note).toBe("Added a test case from a trace (in-app agent)");
  });

  it("records the write in the audit log with its provenance", async () => {
    const result = await save({ provenance: { transport: "agent", agentSessionId: "as1" } });
    if (!result.ok) throw new Error("expected a save");

    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({
      actorUserId: "u1",
      operation: "create_test_case",
      resourceType: "test_case",
      resourceId: result.data.testCase.testCaseId,
      workspaceId: "w1",
      projectId: "p1",
      transport: "agent",
      agentSessionId: "as1",
      summary: {
        datasetId: "ds_client",
        datasetVersionId: result.data.datasetVersionId,
        versionNumber: 2,
        sourceTraceId: "tr_1",
        sourceSpanId: "sp_root",
        expectedSet: false,
      },
    });
  });

  it("reads the trace store as the actor with the internal secret, never cached", async () => {
    await save({ traceId: "tr 1", spanId: "sp_root" });

    const [traceUrl, init] = fetchMock.mock.calls[0];
    const backend = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
    expect(String(traceUrl)).toBe(`${backend}/api/v1/projects/p1/traces/tr%201`);
    expect(init).toMatchObject({
      cache: "no-store",
      headers: { "X-Internal-Secret": "test-internal-secret", "x-user-id": "u1" },
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("reads the span's input from customer traffic only, like the trace it picked the span from", async () => {
    await save({ traceId: "tr 1", spanId: "sp_root" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const backend = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
    expect(String(fetchMock.mock.calls[1][0])).toBe(
      `${backend}/api/v1/projects/p1/traces/tr%201/spans/sp_root/io?customer_only=true`,
    );
  });

  it("takes the first root span when the trace has several", async () => {
    store.spans = [
      { span_id: "sp_a", parent_span_id: null, name: "first", span_kind: "AGENT" },
      { span_id: "sp_b", parent_span_id: "", name: "second", span_kind: "AGENT" },
    ];
    store.io = { sp_a: { input: "a", output: null, metadata: null } };

    const result = await save();
    expect(result.ok && result.data.testCase.sourceSpanId).toBe("sp_a");
  });
});

describe("saveTraceAsTestCase: refusals", () => {
  it("answers a non-member with the missing-project 404 and reads nothing", async () => {
    db.workspaceMember.findUnique.mockResolvedValue(null);
    expect(await save()).toEqual({ ok: false, status: 404, error: "Project not found" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a role below MEMBER (a demo viewer included) with a 403", async () => {
    db.workspaceMember.findUnique.mockResolvedValue({ role: "VIEWER" });
    expect(await save()).toEqual({
      ok: false,
      status: 403,
      error: "Requires MEMBER role or higher",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("404s a missing dataset before reading the trace", async () => {
    expect(await save({ datasetId: "nope" })).toEqual({
      ok: false,
      status: 404,
      error: "Dataset not found",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("404s a dataset in another project", async () => {
    fakePrisma.dataset.rows[0].projectId = "p2";
    expect(await save()).toMatchObject({ ok: false, status: 404, error: "Dataset not found" });
  });

  it("404s a trace the store does not have", async () => {
    store.traceStatus = 404;
    expect(await save()).toEqual({ ok: false, status: 404, error: "Trace not found" });
  });

  it("404s a dot-segment trace ID without reading the store", async () => {
    for (const traceId of [".", ".."]) {
      expect(await save({ traceId })).toEqual({ ok: false, status: 404, error: "Trace not found" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("404s a span that is not in the trace", async () => {
    expect(await save({ spanId: "sp_other" })).toEqual({
      ok: false,
      status: 404,
      error: "Span not found in this trace",
    });
  });

  it("404s a trace with no root span and asks for a span ID", async () => {
    store.spans = [
      { span_id: "sp_x", parent_span_id: "sp_gone", name: "orphan", span_kind: "SPAN" },
    ];
    const result = await save();
    expect(result).toMatchObject({ ok: false, status: 404 });
    expect(!result.ok && result.error).toMatch(/no root span.*span ID/i);
  });

  it("404s a span whose input the store cannot find", async () => {
    store.io = {};
    expect(await save()).toEqual({ ok: false, status: 404, error: "Span not found" });
  });

  it("refuses a span with no input", async () => {
    for (const input of [null, ""]) {
      store.io.sp_root.input = input;
      const result = await save();
      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(!result.ok && result.error).toMatch(/no input/i);
    }
    expect(fakePrisma.datasetVersion.rows).toHaveLength(1);
  });

  it("refuses a span whose I/O answer carries no input field", async () => {
    storeAnswers("io", { span_id: "sp_root", trace_id: "tr_1", output: OBSERVED_OUTPUT });
    const result = await save();
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(!result.ok && result.error).toMatch(/no input/i);
  });

  it("refuses a span input over 1,000,000 characters", async () => {
    store.io.sp_root.input = "x".repeat(1_000_001);
    const result = await save();
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(!result.ok && result.error).toMatch(/1,000,000/);
  });

  it("accepts a span input of exactly 1,000,000 characters", async () => {
    store.io.sp_root.input = "x".repeat(1_000_000);
    expect(await save()).toMatchObject({ ok: true, created: true });
  });

  it("refuses an expected over 1,000,000 characters before reading the trace", async () => {
    const result = await save({ expected: "x".repeat(1_000_001) });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(!result.ok && result.error).toMatch(/1,000,000/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses metadata that is not an object", async () => {
    expect(await save({ metadata: ["a"] })).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses an input no case ID can be derived from", async () => {
    store.io.sp_root.input = "bad \ud800 text";
    expect(await save()).toEqual({
      ok: false,
      status: 400,
      error: "Input contains invalid Unicode",
    });
  });

  it("throws TraceStoreUnavailable when the trace store fails", async () => {
    store.traceStatus = 500;
    await expect(save()).rejects.toBeInstanceOf(TraceStoreUnavailable);
    store.traceStatus = 200;
    store.ioStatus = 502;
    await expect(save()).rejects.toBeInstanceOf(TraceStoreUnavailable);
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(save()).rejects.toBeInstanceOf(TraceStoreUnavailable);
    expect(fakePrisma.datasetVersion.rows).toHaveLength(1);
  });
});

/**
 * A 200 from the trace store in a shape it never answers is the store's fault: the
 * save throws TraceStoreUnavailable, which the internal route answers as a
 * retryable 503, and publishes nothing.
 */
describe("saveTraceAsTestCase: a malformed trace store answer", () => {
  const root = { span_id: "sp_root", parent_span_id: null, name: "agent", span_kind: "AGENT" };
  const traceWith = (spans: unknown) => ({ trace_start_time: store.traceStart, spans });
  const ioWith = (input: unknown) => ({ span_id: "sp_root", trace_id: "tr_1", input });

  async function expectUnavailable() {
    await expect(save()).rejects.toBeInstanceOf(TraceStoreUnavailable);
    expect(fakePrisma.datasetVersion.rows).toHaveLength(1);
    expect(fakePrisma.testCase.rows).toHaveLength(1);
    expect(db.auditLog.create).not.toHaveBeenCalled();
  }

  it("treats a null span element as unavailable", async () => {
    storeAnswers("trace", traceWith([null, root]));
    await expectUnavailable();
  });

  it("treats a span element with no span_id as unavailable, even beside a good root", async () => {
    const noId = { parent_span_id: "sp_root", name: "x", span_kind: "LLM" };
    storeAnswers("trace", traceWith([root, noId]));
    await expectUnavailable();
  });

  it.each([
    ["a number element", 7],
    ["an array element", [root]],
    ["a numeric span_id", { ...root, span_id: 1 }],
    ["a numeric parent_span_id", { ...root, parent_span_id: 0 }],
    ["an absent parent_span_id", { span_id: "sp_root", name: "agent", span_kind: "AGENT" }],
    ["an absent name", { span_id: "sp_root", parent_span_id: null, span_kind: "AGENT" }],
    ["a numeric span_kind", { ...root, span_kind: 3 }],
  ])("treats %s in the spans as unavailable", async (_label, element) => {
    storeAnswers("trace", traceWith([element]));
    await expectUnavailable();
  });

  it("treats a numeric span input as unavailable, not as a span with no input", async () => {
    storeAnswers("io", ioWith(5));
    await expectUnavailable();
  });

  it.each([
    ["a boolean", true],
    ["an object", { text: "Where is my refund?" }],
    ["an array", ["Where is my refund?"]],
  ])("treats %s span input as unavailable", async (_label, input) => {
    storeAnswers("io", ioWith(input));
    await expectUnavailable();
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["a number", 5],
    ["a string", "Where is my refund?"],
  ])("treats an I/O answer that is %s as unavailable", async (_label, body) => {
    storeAnswers("io", body);
    await expectUnavailable();
  });

  it("treats a trace answer that is null as unavailable, not as a missing trace", async () => {
    storeAnswers("trace", null);
    await expectUnavailable();
  });
});

describe("saveTraceAsTestCase: retention", () => {
  const OUTSIDE = { ok: false, status: 403, error: "Data outside retention window" };

  it("refuses a FREE-plan trace older than its window even though the store served it", async () => {
    ownedBy({ billingPlan: "free" });
    store.traceStart = daysAgo(30);

    expect(await save()).toEqual(OUTSIDE);
    // The internal secret skips the store's own gate, so the store answered 200.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fakePrisma.datasetVersion.rows).toHaveLength(1);
  });

  it("fails closed to FREE when the workspace is missing", async () => {
    ownedBy(null);
    store.traceStart = daysAgo(30);
    expect(await save()).toEqual(OUTSIDE);
  });

  it("fails closed to FREE when the workspace has no plan", async () => {
    ownedBy({ billingPlan: "" });
    store.traceStart = daysAgo(30);
    expect(await save()).toEqual(OUTSIDE);
  });

  it("reads the plan of the workspace that owns the project in the project's own read", async () => {
    await save();
    expect(db.project.findUnique).toHaveBeenCalledTimes(1);
    expect(db.project.findUnique).toHaveBeenCalledWith({
      where: { id: "p1" },
      include: { workspace: { select: { billingPlan: true } } },
    });
  });

  it("reads the store's offset-less start time as UTC, whatever the server's zone", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "Etc/GMT+8"; // UTC-8: local reading would move the start 8 hours later
    try {
      ownedBy({ billingPlan: "free" });
      // Two hours past FREE's 15 days plus the one-hour buffer, as the store writes it.
      const start = new Date(Date.now() - (15 * 24 + 1 + 2) * 3_600_000);
      store.traceStart = start.toISOString().replace("Z", "");
      expect(await save()).toEqual(OUTSIDE);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("saves a trace inside the plan's window", async () => {
    ownedBy({ billingPlan: "pro" });
    store.traceStart = daysAgo(30);
    expect(await save()).toMatchObject({ ok: true, created: true });
  });
});

describe("saveTraceAsTestCase: saving the same source again", () => {
  async function savedOnce(expected: string | null = null) {
    const first = await save({ expected });
    if (!first.ok) throw new Error("first save failed");
    db.auditLog.create.mockClear();
    return first.data;
  }

  it("answers the existing case, created false, when saved again with no expected", async () => {
    const first = await savedOnce("Refunds take 5 days");

    const again = await save({ expected: null });

    expect(again).toEqual({ ok: true, created: false, data: first });
    expect(fakePrisma.datasetVersion.rows).toHaveLength(2);
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it("answers created false when saved again with the same expected", async () => {
    const first = await savedOnce("Refunds take 5 days");
    const again = await save({ expected: "Refunds take 5 days" });
    expect(again).toEqual({ ok: true, created: false, data: first });
  });

  it("409s a different expected and names the existing case", async () => {
    const first = await savedOnce("Refunds take 5 days");

    const again = await save({ expected: "Refunds take 3 days" });

    expect(again).toMatchObject({ ok: false, status: 409 });
    expect(!again.ok && again.error).toContain(first.testCase.testCaseId);
    expect(fakePrisma.datasetVersion.rows).toHaveLength(2);
  });

  it("answers created false when a case saved without expected is saved again with a blank one", async () => {
    const first = await savedOnce(null);
    const again = await save({ expected: " \n " });
    expect(again).toEqual({ ok: true, created: false, data: first });
    expect(fakePrisma.datasetVersion.rows).toHaveLength(2);
  });

  it("409s an expected for a case that was saved without one", async () => {
    const first = await savedOnce(null);
    const again = await save({ expected: "Refunds take 5 days" });
    expect(again).toMatchObject({ ok: false, status: 409 });
    expect(!again.ok && again.error).toContain(first.testCase.testCaseId);
  });

  it("describes the existing case when another path saved it", async () => {
    // As the web app's save drawer would have stored it.
    fakePrisma.testCase.rows.push({
      id: "row-ui",
      testCaseId: "case-ui",
      datasetVersionId: "dv1",
      datasetId: "ds_row",
      projectId: "p1",
      input: '"edited input"',
      expected: '"billing"',
      review: "ready",
      captureReason: "manual",
      sourceTraceId: "tr_1",
      sourceSpanId: "sp_root",
      sourceSpanName: "support-agent",
      sourceSpanKind: "AGENT",
    });

    expect(await save()).toEqual({
      ok: true,
      created: false,
      data: {
        testCase: {
          testCaseId: "case-ui",
          datasetId: "ds_client",
          review: "ready",
          expectedSet: true,
          captureReason: "manual",
          sourceTraceId: "tr_1",
          sourceSpanId: "sp_root",
          sourceSpanName: "support-agent",
          sourceSpanKind: "AGENT",
          inputPreview: "edited input",
        },
        dataset: { id: "ds_row", name: "Support" },
        datasetVersionId: "dv1",
        versionNumber: 1,
      },
    });
  });
});

describe("saveTraceAsTestCase: a version race", () => {
  it("retries once after losing the pointer swap", async () => {
    vi.spyOn(fakePrisma.dataset, "updateMany").mockResolvedValueOnce({ count: 0 });

    const result = await save();

    expect(result).toMatchObject({ ok: true, created: true, data: { versionNumber: 2 } });
    expect(fakePrisma.datasetVersion.rows).toHaveLength(2);
    expect(currentCases()).toHaveLength(2);
  });

  it("retries once after a concurrent publish took the version number", async () => {
    vi.spyOn(fakePrisma.datasetVersion, "create").mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "5.22.0",
        meta: { target: ["dataset_id", "version_number"] },
      }),
    );
    expect(await save()).toMatchObject({ ok: true, created: true });
  });

  it("answers the winner's case when the race was a save of the same source", async () => {
    const real = fakePrisma.dataset.updateMany.bind(fakePrisma.dataset);
    vi.spyOn(fakePrisma.dataset, "updateMany").mockImplementationOnce(async () => {
      // The winner committed v2 with this very source while this publish was in flight.
      fakePrisma.datasetVersion.rows.push({
        id: "dv_winner",
        datasetId: "ds_row",
        projectId: "p1",
        versionNumber: 2,
        label: "v2",
      });
      fakePrisma.testCase.rows.push({
        id: "row-winner",
        testCaseId: "case-winner",
        datasetVersionId: "dv_winner",
        datasetId: "ds_row",
        projectId: "p1",
        input: '"Where is my refund?"',
        expected: null,
        review: "needs_review",
        captureReason: "manual",
        sourceTraceId: "tr_1",
        sourceSpanId: "sp_root",
      });
      await real({ where: { id: "ds_row" }, data: { currentVersionId: "dv_winner" } });
      return { count: 0 };
    });

    const result = await save();

    expect(result).toMatchObject({
      ok: true,
      created: false,
      data: {
        testCase: { testCaseId: "case-winner" },
        datasetVersionId: "dv_winner",
        versionNumber: 2,
      },
    });
    expect(currentCases().filter((c) => c.sourceSpanId === "sp_root")).toHaveLength(1);
  });

  it("409s after losing twice and writes nothing", async () => {
    vi.spyOn(fakePrisma.dataset, "updateMany").mockResolvedValue({ count: 0 });

    expect(await save()).toEqual({
      ok: false,
      status: 409,
      error: "The dataset changed while saving; please retry",
    });
    expect(fakePrisma.datasetVersion.rows).toHaveLength(1);
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it("404s a dataset deleted while the save was in flight", async () => {
    vi.spyOn(fakePrisma.dataset, "findFirst").mockResolvedValue(null);
    expect(await save({ datasetId: "ds_client" })).toEqual({
      ok: false,
      status: 404,
      error: "Dataset not found",
    });
  });
});
