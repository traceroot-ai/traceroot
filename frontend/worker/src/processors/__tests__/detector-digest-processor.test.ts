import { describe, it, expect, vi, beforeEach } from "vitest";

const readDetectorWindowSummary = vi.fn();
const detectorFindMany = vi.fn();
const signalHitGroupBy = vi.fn();
const projectFindFirst = vi.fn();
const sendDigestAlertSlack = vi.fn();
const sendDigestAlertEmail = vi.fn();
const generateDigestSummary = vi.fn();
const aiMessageCreate = vi.fn();

vi.mock("../../detection/findings-reader.js", () => ({
  readDetectorWindowSummary: (...a: any[]) => readDetectorWindowSummary(...a),
}));

vi.mock("@traceroot/core", () => ({
  prisma: {
    detector: { findMany: (...a: any[]) => detectorFindMany(...a) },
    signalHit: { groupBy: (...a: any[]) => signalHitGroupBy(...a) },
    project: { findFirst: (...a: any[]) => projectFindFirst(...a) },
    aIMessage: { create: (...a: any[]) => aiMessageCreate(...a) },
  },
  PlanType: { FREE: "free" },
}));

vi.mock("../../notifications/digest-summary.js", () => ({
  generateDigestSummary: (...a: any[]) => generateDigestSummary(...a),
}));

vi.mock("../../notifications/slack.js", () => ({
  sendDigestAlertSlack: (...a: any[]) => sendDigestAlertSlack(...a),
}));

vi.mock("../../notifications/email.js", () => ({
  sendDigestAlertEmail: (...a: any[]) => sendDigestAlertEmail(...a),
}));

// Avoid pulling bullmq's Redis connection in the factory's module init.
vi.mock("../../queues/digest-queue.js", () => ({
  DETECTOR_DIGEST_QUEUE: "detector-digest",
  createRedisConnection: vi.fn(),
}));

const PROJECT = {
  name: "Acme Corp",
  rcaModel: null,
  rcaProvider: null,
  rcaSource: null,
  alertConfig: { emailAddresses: ["a@example.com"], slackChannelId: "C123" },
  workspace: {
    id: "ws1",
    billingPlan: "pro",
    rcaBlocked: false,
    slackIntegration: { channelId: "C999", botToken: "enc-token" },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  readDetectorWindowSummary.mockResolvedValue({
    d1: { finding_count: 4, run_count: 9, sample_trace_ids: ["trace-d1"] },
    d2: { finding_count: 1, run_count: 3, sample_trace_ids: ["trace-d2"] },
  });
  detectorFindMany.mockResolvedValue([
    { id: "d1", name: "Latency", enableRca: true },
    { id: "d2", name: "Errors", enableRca: true },
  ]);
  signalHitGroupBy.mockResolvedValue([]);
  projectFindFirst.mockResolvedValue(PROJECT);
  sendDigestAlertSlack.mockResolvedValue(undefined);
  sendDigestAlertEmail.mockResolvedValue(undefined);
  generateDigestSummary.mockResolvedValue(null);
  aiMessageCreate.mockResolvedValue(undefined);
});

async function run() {
  const { flushDigest } = await import("../detector-digest-processor.js");
  await flushDigest({ projectId: "p1", windowStart: 0, windowMs: 1_800_000 });
}

describe("flushDigest", () => {
  it("builds one digest grouped by detector and sends it on both channels", async () => {
    await run();

    expect(sendDigestAlertSlack).toHaveBeenCalledTimes(1);
    expect(sendDigestAlertEmail).toHaveBeenCalledTimes(1);

    const slackArg = sendDigestAlertSlack.mock.calls[0][0];
    expect(slackArg.entries).toHaveLength(2);
    expect(slackArg.total).toBe(5);
    expect(slackArg.channelId).toBe("C123"); // alertConfig wins over integration default
    expect(slackArg.encryptedBotToken).toBe("enc-token");
    expect(slackArg.entries).toContainEqual({
      detectorId: "d1",
      detectorName: "Latency",
      findingCount: 4,
      latestTraceId: "trace-d1",
    });

    const emailArg = sendDigestAlertEmail.mock.calls[0][0];
    expect(emailArg.to).toEqual(["a@example.com"]);
    expect(emailArg.entries).toHaveLength(2);
    expect(emailArg.total).toBe(5);
  }, 30_000);

  it("suppresses the detector fallback only when all findings are assigned and no assignment is pending", async () => {
    detectorFindMany.mockResolvedValue([
      {
        id: "d1",
        name: "Latency",
        enableRca: true,
        enableSignals: true,
        assignmentPendingAt: null,
      },
      {
        id: "d2",
        name: "Errors",
        enableRca: true,
        enableSignals: true,
        assignmentPendingAt: new Date(),
      },
    ]);
    signalHitGroupBy.mockResolvedValue([
      { detectorId: "d1", _count: { _all: 4 } },
      { detectorId: "d2", _count: { _all: 1 } },
    ]);
    await run();
    expect(
      sendDigestAlertSlack.mock.calls[0][0].entries.map(
        (entry: { detectorId: string }) => entry.detectorId,
      ),
    ).toEqual(["d2"]);
  });

  it("keeps the detector fallback when assignment is partial", async () => {
    detectorFindMany.mockResolvedValue([
      {
        id: "d1",
        name: "Latency",
        enableRca: true,
        enableSignals: true,
        assignmentPendingAt: null,
      },
      {
        id: "d2",
        name: "Errors",
        enableRca: true,
        enableSignals: false,
        assignmentPendingAt: null,
      },
    ]);
    signalHitGroupBy.mockResolvedValue([{ detectorId: "d1", _count: { _all: 3 } }]);
    await run();
    expect(
      sendDigestAlertSlack.mock.calls[0][0].entries.map(
        (entry: { detectorId: string }) => entry.detectorId,
      ),
    ).toEqual(["d1", "d2"]);
  });

  it("drops detectors with enableRca === false from the digest", async () => {
    detectorFindMany.mockResolvedValue([
      { id: "d1", name: "Latency", enableRca: true },
      { id: "d2", name: "Errors", enableRca: false },
    ]);

    await run();

    const slackArg = sendDigestAlertSlack.mock.calls[0][0];
    expect(slackArg.entries).toHaveLength(1);
    expect(slackArg.entries[0].detectorId).toBe("d1");
    expect(slackArg.total).toBe(4);
  });

  it("preserves detector fallback until every finding has been assigned to a signal", async () => {
    detectorFindMany.mockResolvedValue([
      { id: "d1", name: "Latency", enableRca: true, enableSignals: true },
      { id: "d2", name: "Errors", enableRca: true, enableSignals: false },
    ]);
    await run();
    expect(
      sendDigestAlertSlack.mock.calls[0][0].entries.map(
        (e: { detectorId: string }) => e.detectorId,
      ),
    ).toEqual(["d1", "d2"]);

    // Current provider availability never hides an unassigned finding.
    sendDigestAlertSlack.mockClear();
    await run();
    expect(sendDigestAlertSlack.mock.calls[0][0].entries).toHaveLength(2);
  });

  it("sends nothing when no detector has findings in the window", async () => {
    readDetectorWindowSummary.mockResolvedValue({
      d1: { finding_count: 0, run_count: 9, sample_trace_ids: [] },
      d2: { finding_count: 0, run_count: 3, sample_trace_ids: [] },
    });

    await run();

    expect(detectorFindMany).not.toHaveBeenCalled();
    expect(sendDigestAlertSlack).not.toHaveBeenCalled();
    expect(sendDigestAlertEmail).not.toHaveBeenCalled();
  });

  it("sends nothing when only RCA-disabled detectors fired", async () => {
    detectorFindMany.mockResolvedValue([
      { id: "d1", name: "Latency", enableRca: false },
      { id: "d2", name: "Errors", enableRca: false },
    ]);

    await run();

    // resolveRecipients runs first (project has channels), but we still bail at
    // the RCA-disabled filter before building entries or sending.
    expect(sendDigestAlertSlack).not.toHaveBeenCalled();
    expect(sendDigestAlertEmail).not.toHaveBeenCalled();
  });

  it("skips Slack when no channel is configured but still emails", async () => {
    projectFindFirst.mockResolvedValue({
      ...PROJECT,
      alertConfig: { emailAddresses: ["a@example.com"], slackChannelId: null },
      workspace: { id: "ws1", slackIntegration: null },
    });

    await run();

    expect(sendDigestAlertSlack).not.toHaveBeenCalled();
    expect(sendDigestAlertEmail).toHaveBeenCalledTimes(1);
  });

  it("returns without sending when the project is gone", async () => {
    projectFindFirst.mockResolvedValue(null);

    await run();

    // A soft-deleted project counts as gone.
    expect(projectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: expect.any(String), deleteTime: null } }),
    );

    expect(readDetectorWindowSummary).not.toHaveBeenCalled(); // resolved first, bailed before the summary read
    expect(sendDigestAlertSlack).not.toHaveBeenCalled();
    expect(sendDigestAlertEmail).not.toHaveBeenCalled();
  });

  it("short-circuits before reading counts when the project has no channels", async () => {
    projectFindFirst.mockResolvedValue({
      name: "Acme Corp",
      alertConfig: { emailAddresses: [], slackChannelId: null },
      workspace: { id: "ws1", slackIntegration: null },
    });

    await run();

    expect(readDetectorWindowSummary).not.toHaveBeenCalled();
    expect(detectorFindMany).not.toHaveBeenCalled();
    expect(sendDigestAlertSlack).not.toHaveBeenCalled();
    expect(sendDigestAlertEmail).not.toHaveBeenCalled();
  });

  it("passes the generated summary to both channels and writes an AIMessage", async () => {
    readDetectorWindowSummary.mockResolvedValue({
      d1: {
        finding_count: 4,
        run_count: 9,
        sample_trace_ids: ["trace-d1"],
        sample_summaries: ["s1", "s2"],
      },
    });
    detectorFindMany.mockResolvedValue([{ id: "d1", name: "Latency", enableRca: true }]);
    generateDigestSummary.mockResolvedValue({
      summary: "Payments API is down.",
      usage: {
        model: "claude-haiku-4-5",
        provider: "anthropic",
        isByok: false,
        inputTokens: 900,
        outputTokens: 60,
        cost: 0.001,
      },
    });
    await run();
    expect(readDetectorWindowSummary.mock.calls[0][3]).toEqual({ includeSummaries: true });
    expect(generateDigestSummary.mock.calls[0][0].detectors).toEqual([
      { name: "Latency", findingCount: 4, sampleSummaries: ["s1", "s2"] },
    ]);
    expect(sendDigestAlertSlack.mock.calls[0][0].summary).toBe("Payments API is down.");
    expect(sendDigestAlertEmail.mock.calls[0][0].summary).toBe("Payments API is down.");
    expect(aiMessageCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: "ws1",
        kind: "digest-summary",
        model: "claude-haiku-4-5",
        cost: 0.001,
      }),
    });
    // No self-trace was emitted for this flush: nothing to store.
    expect(aiMessageCreate.mock.calls[0][0].data).not.toHaveProperty("metadata");
  });

  it("stores the flush's trace id on the digest-summary row, so the trace can be found later", async () => {
    detectorFindMany.mockResolvedValue([{ id: "d1", name: "Latency", enableRca: true }]);
    generateDigestSummary.mockResolvedValue({
      summary: "Payments API is down.",
      usage: {
        model: "claude-haiku-4-5",
        provider: "anthropic",
        isByok: false,
        inputTokens: 900,
        outputTokens: 60,
        cost: 0.001,
      },
      trace: { traceId: "f".repeat(32) },
    });
    await run();
    expect(aiMessageCreate.mock.calls[0][0].data.metadata).toEqual({
      traceId: "f".repeat(32),
      traceStatus: "available",
    });
  });

  it("keeps the trace id of a flush that produced no summary, and still sends the digest", async () => {
    // The failing attempt emitted a trace and was billed for it; the row exists
    // purely so that trace is reachable afterwards.
    detectorFindMany.mockResolvedValue([{ id: "d1", name: "Latency", enableRca: true }]);
    generateDigestSummary.mockResolvedValue({
      summary: null,
      failure: "timeout",
      trace: { traceId: "a".repeat(32) },
    });
    await run();
    expect(sendDigestAlertSlack.mock.calls[0][0].summary).toBeUndefined();
    expect(sendDigestAlertEmail.mock.calls[0][0].summary).toBeUndefined();
    expect(aiMessageCreate.mock.calls[0][0].data.metadata).toEqual({
      traceId: "a".repeat(32),
      traceStatus: "available",
      failure: "timeout",
    });
    // Nothing resolved, so the row carries no model or usage.
    expect(aiMessageCreate.mock.calls[0][0].data).toMatchObject({
      model: null,
      provider: null,
      inputTokens: null,
      cost: null,
    });
  });

  it("records the usage a summaryless attempt still burned", async () => {
    detectorFindMany.mockResolvedValue([{ id: "d1", name: "Latency", enableRca: true }]);
    generateDigestSummary.mockResolvedValue({
      summary: null,
      failure: "no-summary",
      trace: { traceId: "b".repeat(32) },
      usage: {
        model: "claude-haiku-4-5",
        provider: "anthropic",
        isByok: false,
        inputTokens: 900,
        outputTokens: 60,
        cost: 0.001,
      },
    });
    await run();
    expect(aiMessageCreate.mock.calls[0][0].data).toMatchObject({
      kind: "digest-summary",
      model: "claude-haiku-4-5",
      cost: 0.001,
    });
    expect(aiMessageCreate.mock.calls[0][0].data.metadata).toMatchObject({ failure: "no-summary" });
  });

  it("sends the digest unchanged when summary generation returns null", async () => {
    generateDigestSummary.mockResolvedValue(null);
    await run();
    expect(sendDigestAlertSlack.mock.calls[0][0].summary).toBeUndefined();
    expect(sendDigestAlertEmail.mock.calls[0][0].summary).toBeUndefined();
    expect(aiMessageCreate).not.toHaveBeenCalled();
  });

  it("skips summary generation entirely for rca-blocked free workspaces", async () => {
    projectFindFirst.mockResolvedValue({
      ...PROJECT,
      workspace: { ...PROJECT.workspace, billingPlan: "free", rcaBlocked: true },
    });
    await run();
    expect(generateDigestSummary).not.toHaveBeenCalled();
    // Blocked workspaces also skip the extra ClickHouse summaries join.
    expect(readDetectorWindowSummary.mock.calls[0][3]).toEqual({ includeSummaries: false });
    expect(sendDigestAlertSlack).toHaveBeenCalledTimes(1); // digest still sends
  });

  it.each(["false", "FALSE", " false "])(
    "skips summary generation when DIGEST_SUMMARY_ENABLED is %j",
    async (value) => {
      // vi.stubEnv restores the pre-test value (set or unset) on unstub.
      vi.stubEnv("DIGEST_SUMMARY_ENABLED", value);
      try {
        await run();
        expect(generateDigestSummary).not.toHaveBeenCalled();
        expect(readDetectorWindowSummary.mock.calls[0][3]).toEqual({ includeSummaries: false });
        expect(sendDigestAlertSlack).toHaveBeenCalledTimes(1); // digest still sends
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('leaves summaries enabled for values other than "false" (e.g. "0")', async () => {
    vi.stubEnv("DIGEST_SUMMARY_ENABLED", "0");
    try {
      await run();
      expect(readDetectorWindowSummary.mock.calls[0][3]).toEqual({ includeSummaries: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
