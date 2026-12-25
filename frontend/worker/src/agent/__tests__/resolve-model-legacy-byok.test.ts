import { afterEach, describe, expect, it, vi } from "vitest";

// A legacy RCA or Loop config names only a model (no rcaSource, no rcaProvider); the
// resolver finds the BYOK provider by its custom models and runs the real resolvePiModel.
const findManyMock = vi.fn();
const fetchProviderConfigMock = vi.fn();

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  return {
    ...actual,
    prisma: {
      ...actual.prisma,
      modelProvider: { findMany: (...a: unknown[]) => findManyMock(...a) },
    },
  };
});
vi.mock("@traceroot/core/model-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core/model-resolver")>()),
  fetchProviderConfig: (...a: unknown[]) => fetchProviderConfigMock(...a),
}));

import { resolveProjectModel } from "../resolve-model.js";

const BEDROCK_KEYS = JSON.stringify({ awsAccessKeyId: "AKIDEXAMPLE", awsSecretAccessKey: "s" });

function legacyProvider(config: {
  adapter: string;
  key: string;
  config: Record<string, unknown> | null;
}) {
  findManyMock.mockResolvedValue([{ provider: "legacy-provider", customModels: ["legacy-model"] }]);
  fetchProviderConfigMock.mockResolvedValue({ baseUrl: null, ...config });
}

afterEach(() => {
  vi.restoreAllMocks();
  findManyMock.mockReset();
  fetchProviderConfigMock.mockReset();
});

describe("resolveProjectModel for a legacy BYOK config", () => {
  it("resolves the model on the provider that lists it", async () => {
    legacyProvider({ adapter: "amazon-bedrock", key: BEDROCK_KEYS, config: null });
    expect(await resolveProjectModel("legacy-model", null, null, "ws-1")).toEqual({
      model: "legacy-model",
      providerName: "legacy-provider",
      source: "byok",
    });
  });

  it("fails an AWS Bedrock provider set to another protocol instead of running the default model", async () => {
    legacyProvider({
      adapter: "amazon-bedrock",
      key: BEDROCK_KEYS,
      config: { modelProtocols: { "legacy-model": "openai-completions" } },
    });
    await expect(resolveProjectModel("legacy-model", null, null, "ws-1")).rejects.toThrow(
      'API protocol "openai-completions" is not available for BYOK adapter "amazon-bedrock"',
    );
  });

  it("fails another provider set to the Bedrock protocol instead of running the default model", async () => {
    legacyProvider({
      adapter: "openai",
      key: "sk-test",
      config: { modelProtocols: { "legacy-model": "bedrock-converse-stream" } },
    });
    await expect(resolveProjectModel("legacy-model", null, null, "ws-1")).rejects.toThrow(
      'API protocol "bedrock-converse-stream" is not available for BYOK adapter "openai"',
    );
  });

  it("fails an AWS Bedrock provider whose model ARN is in another region instead of running the default model", async () => {
    const arn =
      "arn:aws:bedrock:us-west-2:111122223333:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0";
    findManyMock.mockResolvedValue([{ provider: "legacy-provider", customModels: [arn] }]);
    fetchProviderConfigMock.mockResolvedValue({
      adapter: "amazon-bedrock",
      key: BEDROCK_KEYS,
      baseUrl: null,
      config: { awsRegion: "eu-west-3" },
    });
    await expect(resolveProjectModel(arn, null, null, "ws-1")).rejects.toThrow(
      "AWS Bedrock model ARN is in region us-west-2, not this provider's region eu-west-3",
    );
  });

  it("still falls back when the provider lookup itself fails", async () => {
    findManyMock.mockRejectedValue(new Error("database unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await resolveProjectModel("legacy-model", null, null, "ws-1")).toBeNull();
  });
});
