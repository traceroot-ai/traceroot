import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processLoopRun } from "../loop-run-processor.js";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  deleteSession: vi.fn(),
  meter: vi.fn(),
  post: vi.fn(),
  finish: vi.fn(),
}));

vi.mock("@traceroot/core", () => ({
  prisma: {
    loopRun: {
      findUnique: async () => ({
        id: "run",
        status: "pending",
        attempts: 2,
        trigger: "manual",
        loopId: "loop",
        loop: { name: "test", lookbackHours: 24 },
        project: { id: "project", workspaceId: "workspace" },
      }),
      findFirst: mocks.findFirst,
    },
    $transaction(work: (tx: unknown) => Promise<unknown>) {
      return work({
        loopRun: { updateMany: mocks.updateMany },
        aISession: { delete: mocks.deleteSession, update: mocks.meter },
      });
    },
  },
}));
vi.mock("@traceroot/core/agent-service", () => ({ agentRequestHeaders: () => ({}) }));
vi.mock("../../loops/start.js", () => ({ startLoopRun: async () => "started" }));
vi.mock("../../loops/finish.js", () => ({ finishLoopRun: mocks.finish }));
vi.mock("../../loops/publish.js", () => ({ PENDING_FINDINGS_KEY: "pending" }));
vi.mock("../../loops/window-traces.js", () => ({ windowHasTraces: async () => true }));
vi.mock("../../agent/resolve-model.js", () => ({ resolveProjectModel: async () => null }));
vi.mock("../loop-run-transport.js", () => ({ postLoopRun: mocks.post }));

const job = { data: { runId: "run" } };
const attempt = { id: "run", status: "running", attempts: 2 };

describe("loop run ownership before dispatch", () => {
  beforeEach(() => {
    const createSession = vi.fn(async () => Response.json({ id: "fresh" }));
    vi.stubGlobal("fetch", createSession);
    mocks.findFirst.mockResolvedValue({ sessionId: null });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.post.mockResolvedValue({
      status: 200,
      body: JSON.stringify({
        status: "submitted",
        summary: "No issues.",
        tracesRead: 0,
        toolCalls: 1,
        costUsd: 0,
        error: null,
        modelUsed: null,
        findings: [],
      }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("does not create a session after losing the run", async () => {
    mocks.findFirst.mockResolvedValueOnce(null);
    await processLoopRun(job);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it("deletes only the unlinked session if the retry won during creation", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await processLoopRun(job);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { ...attempt, sessionId: null },
      data: { sessionId: "fresh" },
    });
    expect(mocks.deleteSession).toHaveBeenCalledWith({ where: { id: "fresh" } });
    expect(mocks.meter).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it("leaves the linked session for the retry if reclaimed after linking", async () => {
    mocks.findFirst.mockResolvedValueOnce({ sessionId: null });
    mocks.findFirst.mockResolvedValueOnce(null);
    await processLoopRun(job);
    expect(mocks.findFirst).toHaveBeenLastCalledWith({
      where: { ...attempt, sessionId: "fresh" },
      select: { id: true },
    });
    expect(mocks.meter).toHaveBeenCalledOnce();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it.each([null, "existing"])("sends the attempt for %s", async (sessionId) => {
    mocks.findFirst.mockResolvedValueOnce({ sessionId });
    await processLoopRun(job);
    expect(fetch).toHaveBeenCalledTimes(sessionId ? 0 : 1);
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(JSON.parse(mocks.post.mock.calls[0]![2])).toMatchObject({
      attempts: 2,
      sessionId: sessionId ?? "fresh",
    });
    expect(mocks.finish).toHaveBeenCalledWith(
      expect.objectContaining({ attempts: 2 }),
      expect.objectContaining({ status: "quiet" }),
    );
  });
});
