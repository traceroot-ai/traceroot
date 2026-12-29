/**
 * processLoopRun's finish queues First look's one-time email: the mark lands in
 * the finish's own metadata, for First look runs that end quiet or succeeded
 * only. Postgres, the start, the model and the agent service are faked; the
 * whole processor runs against Postgres in loop-run-processor.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoopAgentResult } from "@traceroot/core/loops";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  finishLoopRun: vi.fn(),
  publishLoopFindings: vi.fn(),
  postLoopRun: vi.fn(),
}));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: { loopRun: { findUnique: mocks.findUnique } },
}));
vi.mock("../../loops/start.js", () => ({ startLoopRun: async () => "started" }));
vi.mock("../../loops/window-traces.js", () => ({ windowHasTraces: async () => true }));
vi.mock("../../agent/resolve-model.js", () => ({ resolveProjectModel: async () => null }));
vi.mock("../../loops/finish.js", () => ({ finishLoopRun: mocks.finishLoopRun }));
vi.mock("../../loops/publish.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../loops/publish.js")>()),
  publishLoopFindings: mocks.publishLoopFindings,
}));
vi.mock("../loop-run-transport.js", () => ({ postLoopRun: mocks.postLoopRun }));

import { processLoopRun } from "../loop-run-processor.js";

const finding = {
  key: "no-session-ids",
  title: "Setup: most runs have no session id",
  covers: "Runs that carry no session id.",
  summary: "410 of 520 runs carry no session id.",
  traceIds: ["t1"],
};

function agentAnswers(result: Partial<LoopAgentResult>) {
  const body: LoopAgentResult = {
    status: "submitted",
    summary: "Your app looks healthy.",
    tracesRead: 7,
    toolCalls: 12,
    costUsd: 0.42,
    error: null,
    modelUsed: null,
    findings: [],
    ...result,
  };
  mocks.postLoopRun.mockResolvedValue({ status: 200, body: JSON.stringify(body) });
}

async function finishOf(trigger: string) {
  mocks.findUnique.mockResolvedValue({
    id: "r1",
    loopId: "l1",
    trigger,
    status: "pending",
    attempts: 1,
    seq: 1,
    sessionId: "s1",
    loop: { name: "First look", lookbackHours: 720, model: null, provider: null, source: null },
    project: {
      id: "p1",
      workspaceId: "w1",
      rcaModel: null,
      rcaProvider: null,
      rcaSource: null,
    },
  });
  await processLoopRun({ data: { runId: "r1" } });
  expect(mocks.finishLoopRun).toHaveBeenCalledTimes(1);
  const [, finish] = mocks.finishLoopRun.mock.calls[0]!;
  return finish as { status: string; metadata: Record<string, unknown> };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", "unit-test-internal-secret-0123456789abcdef");
  vi.stubEnv("FIRST_LOOK_EMAIL_ENABLED", "true");
  vi.clearAllMocks();
  mocks.finishLoopRun.mockResolvedValue(true);
  mocks.publishLoopFindings.mockResolvedValue(true);
});

describe("processLoopRun: First look's email mark", () => {
  it("leaves the report available without queueing while disabled", async () => {
    vi.stubEnv("FIRST_LOOK_EMAIL_ENABLED", "false");
    agentAnswers({});
    const finish = await finishOf("first_look");
    expect(finish.status).toBe("quiet");
    expect(finish.metadata).not.toHaveProperty("firstLookEmail");
  });
  it("marks a First look run that ends quiet", async () => {
    agentAnswers({});
    const finish = await finishOf("first_look");
    expect(finish.status).toBe("quiet");
    expect(finish.metadata).toMatchObject({ firstLookEmail: "pending", agentStatus: "submitted" });
  });

  it("matches only the finding named in display text, never the prompt or item count", async () => {
    agentAnswers({
      findings: [
        finding,
        { ...finding, key: "other", title: "Something else", summary: "Unrelated." },
      ],
      summary:
        "Two findings.\nWhat to fix first:\n1. [Setup] 410 of 520 runs carry no session id.\nFix prompt: Something else\n2. [Cost] Another issue.",
    });
    expect((await finishOf("first_look")).metadata.firstLookEmailKeys).toEqual([finding.key]);
  });

  it.each([
    ["0123456789abcdef", [finding.key]],
    ["0123456789abcdef00", []],
    ["abcdef0123456789", []],
    ["0123456789abcdef 9999999999999999", []],
  ] as const)(
    "requires a complete and unambiguous trace citation in %s",
    async (citation, keys) => {
      agentAnswers({
        findings: [
          { ...finding, traceIds: ["0123456789abcdef", "abcdef0123456789"] },
          { ...finding, key: "other", traceIds: ["9999999999999999", "abcdef0123456789"] },
        ],
        summary: `Two findings.\nWhat to fix first:\n1. [Setup] Session missing in ${citation}.\n2. [Cost] Another issue.`,
      });
      expect((await finishOf("first_look")).metadata.firstLookEmailKeys).toEqual(keys);
    },
  );

  it("marks a First look run that succeeds, in the write that accepts its findings", async () => {
    agentAnswers({ findings: [finding] });
    const finish = await finishOf("first_look");
    expect(finish.status).toBe("succeeded");
    expect(finish.metadata).toMatchObject({
      firstLookEmail: "pending",
      pendingFindings: { findings: [finding] },
    });
  });

  it("does not mark a failed or timed-out First look run", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    agentAnswers({ status: "error", summary: null, error: "Provider refused" });
    expect((await finishOf("first_look")).metadata).not.toHaveProperty("firstLookEmail");
    vi.clearAllMocks();
    mocks.finishLoopRun.mockResolvedValue(true);
    agentAnswers({ status: "timed_out", summary: null });
    const finish = await finishOf("first_look");
    expect(finish.status).toBe("timed_out");
    expect(finish.metadata).not.toHaveProperty("firstLookEmail");
  });

  it("does not mark a manual or scheduled run", async () => {
    for (const trigger of ["manual", "schedule"]) {
      vi.clearAllMocks();
      mocks.finishLoopRun.mockResolvedValue(true);
      agentAnswers({ findings: [finding] });
      expect((await finishOf(trigger)).metadata).not.toHaveProperty("firstLookEmail");
      vi.clearAllMocks();
      mocks.finishLoopRun.mockResolvedValue(true);
      agentAnswers({});
      expect((await finishOf(trigger)).metadata).not.toHaveProperty("firstLookEmail");
    }
  });
});
