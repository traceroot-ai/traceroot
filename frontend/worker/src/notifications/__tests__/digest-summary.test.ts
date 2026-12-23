import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  buildDigestSummaryPrompt,
  buildDigestSummaryTool,
  DIGEST_SUMMARY_MAX_PROMPT_CHARS,
  type DigestSummaryInput,
} from "../digest-summary.js";

const complete = vi.fn();
const resolveDetectorApiKey = vi.fn();
const priceReportedCall = vi.hoisted(() =>
  vi.fn(async (_model: string, call: { cost: number }) => (call.cost > 0 ? call.cost : 4.2)),
);
vi.mock("@traceroot/core", () => ({
  priceReportedCall: (model: string, call: { input: number; cost: number }) =>
    priceReportedCall(model, call),
}));
vi.mock("@earendil-works/pi-ai/compat", () => ({
  complete: (...a: any[]) => complete(...a),
  getEnvApiKey: vi.fn(),
}));
vi.mock("../../detection/sandbox-eval.js", () => ({
  resolveDetectorApiKey: (...a: any[]) => resolveDetectorApiKey(...a),
}));
vi.mock("@traceroot/core/model-resolver", () => ({
  resolvePiModel: vi.fn(() => ({
    id: "claude-haiku-4-5",
    provider: "anthropic",
    api: "anthropic-messages",
  })),
  fetchProviderConfig: vi.fn(async () => null),
  bedrockCallOptions: vi.fn(() => undefined),
}));
vi.mock("@traceroot/core/llm-providers", () => ({
  DIGEST_SUMMARY_SYSTEM_MODEL_ID: "claude-haiku-4-5",
}));

// Dynamic import AFTER mocks, like detector-digest-processor.test.ts:
async function callGenerate(cfgOverrides = {}) {
  const { generateDigestSummary } = await import("../digest-summary.js");
  return generateDigestSummary(
    {
      projectName: "Acme",
      windowStart: new Date("2026-07-13T19:00:00Z"),
      windowEnd: new Date("2026-07-13T19:10:00Z"),
      detectors: [{ name: "D", findingCount: 2, sampleSummaries: ["a", "b"] }],
    },
    {
      projectId: "p1",
      workspaceId: "ws1",
      rcaModel: null,
      rcaProvider: null,
      rcaSource: null,
      ...cfgOverrides,
    },
  );
}

const WINDOW = {
  windowStart: new Date("2026-07-13T19:00:00Z"),
  windowEnd: new Date("2026-07-13T19:10:00Z"),
};

function input(detectors: DigestSummaryInput["detectors"]): DigestSummaryInput {
  return { projectName: "Acme", ...WINDOW, detectors };
}

describe("buildDigestSummaryPrompt", () => {
  it("includes detector name, count, and each sentence", () => {
    const p = buildDigestSummaryPrompt(
      input([{ name: "Failure Detector", findingCount: 2, sampleSummaries: ["a", "b"] }]),
    );
    expect(p).not.toBeNull();
    expect(p!.userText).toContain("Failure Detector");
    expect(p!.userText).toContain("2 findings");
    expect(p!.userText).toContain("- a");
    expect(p!.userText).toContain("- b");
  });

  it("returns null when no detector has any sentences", () => {
    expect(
      buildDigestSummaryPrompt(input([{ name: "D", findingCount: 3, sampleSummaries: [] }])),
    ).toBeNull();
  });

  it("keeps zero-sample detectors with an explicit no-sample disclosure", () => {
    const p = buildDigestSummaryPrompt(
      input([
        { name: "Sampled", findingCount: 2, sampleSummaries: ["a"] },
        { name: "Starved", findingCount: 5, sampleSummaries: [] },
      ]),
    );
    expect(p!.userText).toContain("DETECTOR: Starved — 5 findings (no sample available)");
  });

  it("discloses sampling when findingCount exceeds the sample", () => {
    const p = buildDigestSummaryPrompt(
      input([{ name: "D", findingCount: 3412, sampleSummaries: ["x", "y"] }]),
    );
    expect(p!.userText).toContain("latest 2 of 3412 findings");
  });

  it("drops whole detectors (largest kept first) to stay under the char budget", () => {
    const bigSentence = "s".repeat(300);
    const detectors = Array.from({ length: 80 }, (_, i) => ({
      name: `detector-${i}`,
      findingCount: 80 - i, // detector-0 has the most findings
      sampleSummaries: Array.from({ length: 10 }, () => bigSentence),
    }));
    const p = buildDigestSummaryPrompt(input(detectors));
    expect(p).not.toBeNull();
    expect(p!.userText.length).toBeLessThanOrEqual(DIGEST_SUMMARY_MAX_PROMPT_CHARS);
    expect(p!.userText).toContain("detector-0"); // biggest survives
    expect(p!.userText).not.toContain("detector-79"); // smallest dropped whole
    // Dropped detectors are disclosed so the model doesn't treat the list as complete.
    expect(p!.userText).toMatch(/\+\d+ more detectors omitted/);
  });

  it("singularizes the omission tail when exactly one detector is dropped", () => {
    const p = buildDigestSummaryPrompt(
      input([
        { name: "big", findingCount: 2, sampleSummaries: ["x".repeat(15_000)] },
        { name: "bumped", findingCount: 1, sampleSummaries: ["y".repeat(2_000)] },
      ]),
    );
    expect(p).not.toBeNull();
    expect(p!.userText).toMatch(/\+1 more detector omitted/);
  });

  it("stays under the cap even when sections land exactly on the budget boundary", () => {
    // Sweep section sizes so at least one packing lands flush against the
    // budget; the omission tail must be reserved, never overflow the cap.
    for (let sentenceLen = 280; sentenceLen <= 320; sentenceLen++) {
      const detectors = Array.from({ length: 200 }, (_, i) => ({
        name: `d-${i}`,
        findingCount: 200 - i,
        sampleSummaries: Array.from({ length: 10 }, () => "x".repeat(sentenceLen)),
      }));
      const p = buildDigestSummaryPrompt(input(detectors));
      expect(p).not.toBeNull();
      expect(p!.userText.length).toBeLessThanOrEqual(DIGEST_SUMMARY_MAX_PROMPT_CHARS);
      expect(p!.userText).toMatch(/\+\d+ more detectors omitted/);
    }
  });
});

describe("buildDigestSummaryTool", () => {
  it("requires a single summary string", () => {
    const tool = buildDigestSummaryTool();
    expect(tool.name).toBe("submit_digest_summary");
    expect((tool.parameters as any).required).toEqual(["summary"]);
  });
});

describe("generateDigestSummary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveDetectorApiKey.mockResolvedValue("sk-test");
  });

  it("returns the tool-call summary and usage on success", async () => {
    complete.mockResolvedValue({
      stopReason: "toolUse",
      model: "claude-haiku-4-5",
      provider: "anthropic",
      usage: { input: 900, output: 60, cost: { total: 0.001 } },
      content: [
        {
          type: "toolCall",
          name: "submit_digest_summary",
          arguments: { summary: "Payments API is down." },
        },
      ],
    });
    const r = await callGenerate();
    const { resolvePiModel } = await import("@traceroot/core/model-resolver");
    expect(resolvePiModel).toHaveBeenCalledWith("claude-haiku-4-5", null);
    expect(priceReportedCall).toHaveBeenCalledWith("claude-haiku-4-5", {
      input: 900,
      output: 60,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      cost: 0.001,
    });
    expect(r).toEqual({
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
  });

  it("records the catalogue price of a zero stream total, including cache and output", async () => {
    complete.mockResolvedValue({
      stopReason: "toolUse",
      model: "gpt-5.6-sol",
      provider: "openai",
      usage: {
        input: 300_000,
        output: 10,
        cacheRead: 20,
        cacheWrite: 30,
        cacheWrite1h: 5,
        cost: { total: 0 },
      },
      content: [
        { type: "toolCall", name: "submit_digest_summary", arguments: { summary: "Down." } },
      ],
    });
    const r = await callGenerate();
    expect(priceReportedCall).toHaveBeenCalledWith("gpt-5.6-sol", {
      input: 300_000,
      output: 10,
      cacheRead: 20,
      cacheWrite: 30,
      cacheWrite1h: 5,
      cost: 0,
    });
    expect(r?.usage?.cost).toBe(4.2);
  });

  it("returns null when the model never calls the tool", async () => {
    complete.mockResolvedValue({
      stopReason: "stop",
      content: [{ type: "text", text: "hi" }],
      usage: {},
    });
    expect(await callGenerate()).toBeNull();
  });

  it("returns null when complete() rejects", async () => {
    complete.mockRejectedValue(new Error("boom"));
    expect(await callGenerate()).toBeNull();
  });

  it("returns null when no API key resolves", async () => {
    resolveDetectorApiKey.mockResolvedValue(null);
    expect(await callGenerate()).toBeNull();
    expect(complete).not.toHaveBeenCalled();
  });

  it("sends an AWS Bedrock provider's own keys and region, not an API key", async () => {
    const { bedrockCallOptions, fetchProviderConfig, resolvePiModel } =
      await import("@traceroot/core/model-resolver");
    const key = '{"awsAccessKeyId":"AKIDSTOREDKEYEXAMPLE","awsSecretAccessKey":"s"}';
    const row = {
      adapter: "amazon-bedrock",
      key,
      baseUrl: null,
      config: { awsRegion: "eu-west-3" },
    };
    const env = {
      AWS_REGION: "eu-west-3",
      AWS_ACCESS_KEY_ID: "AKIDSTOREDKEYEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "s",
    };
    vi.mocked(fetchProviderConfig).mockResolvedValueOnce(row);
    vi.mocked(bedrockCallOptions).mockReturnValueOnce({ apiKey: undefined, env });
    vi.mocked(resolvePiModel).mockReturnValueOnce({
      id: "openai.gpt-5.4",
      provider: "amazon-bedrock",
      api: "bedrock-converse-stream",
    } as never);
    resolveDetectorApiKey.mockResolvedValue(key);
    complete.mockResolvedValue({
      stopReason: "toolUse",
      usage: {},
      content: [{ type: "toolCall", name: "submit_digest_summary", arguments: { summary: "Ok." } }],
    });

    const r = await callGenerate({
      rcaSource: "byok",
      rcaProvider: "My Bedrock",
      rcaModel: "openai.gpt-5.4",
    });

    expect(r?.summary).toBe("Ok.");
    expect(bedrockCallOptions).toHaveBeenCalledWith(row);
    const options = complete.mock.calls[0][2] as Record<string, unknown>;
    expect(options).toHaveProperty("apiKey", undefined);
    expect(options.env).toEqual(env);
  });

  it("returns null when the tool returns an empty summary", async () => {
    complete.mockResolvedValue({
      stopReason: "toolUse",
      content: [{ type: "toolCall", name: "submit_digest_summary", arguments: { summary: "   " } }],
      usage: {},
    });
    expect(await callGenerate()).toBeNull();
  });

  it("returns null when the response resolved as aborted (timeout)", async () => {
    // pi-ai can RESOLVE an aborted call with stopReason "aborted" instead of
    // rejecting — the timeout branch must still degrade to null.
    complete.mockResolvedValue({
      stopReason: "aborted",
      content: [],
      usage: {},
    });
    expect(await callGenerate()).toBeNull();
  });
});

describe("parseDigestSummaryTimeoutMs", () => {
  it("falls back to the default (15s) for empty and non-numeric values", async () => {
    const { parseDigestSummaryTimeoutMs, DEFAULT_DIGEST_SUMMARY_TIMEOUT_MS } =
      await import("../digest-summary.js");
    expect(DEFAULT_DIGEST_SUMMARY_TIMEOUT_MS).toBe(15_000);
    expect(parseDigestSummaryTimeoutMs("")).toBe(DEFAULT_DIGEST_SUMMARY_TIMEOUT_MS);
    expect(parseDigestSummaryTimeoutMs("15s")).toBe(DEFAULT_DIGEST_SUMMARY_TIMEOUT_MS);
  });

  it("clamps oversized values to the max (60s) so a bad env var cannot stall digests", async () => {
    const { parseDigestSummaryTimeoutMs, MAX_DIGEST_SUMMARY_TIMEOUT_MS } =
      await import("../digest-summary.js");
    expect(MAX_DIGEST_SUMMARY_TIMEOUT_MS).toBe(60_000);
    expect(parseDigestSummaryTimeoutMs("2147483647")).toBe(MAX_DIGEST_SUMMARY_TIMEOUT_MS);
    expect(parseDigestSummaryTimeoutMs("1e9")).toBe(MAX_DIGEST_SUMMARY_TIMEOUT_MS);
    expect(parseDigestSummaryTimeoutMs("30000")).toBe(30_000);
  });
});
