import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingHttpHeaders, type ServerHttp2Session } from "node:http2";
import type { AddressInfo } from "node:net";

// A chat run on an AWS Bedrock BYOK row, through the real agent SDK, pi-ai and
// AWS SDK, against a 127.0.0.1 HTTP/2 stand-in that records the signed request.
const endpoint = vi.hoisted(() => ({ baseUrl: "" }));
const STORED_KEYS = JSON.stringify({
  awsAccessKeyId: "AKIDSTOREDKEYEXAMPLE",
  awsSecretAccessKey: "stored-secret",
});

vi.mock("../../../../packages/core/src/lib/prisma.ts", () => ({ prisma: {} }));
vi.mock("@traceroot/core", async () => {
  const providers = await import("@traceroot/core/llm-providers");
  return {
    ADAPTER_TO_PI_AI: providers.ADAPTER_TO_PI_AI,
    BEDROCK_USE_DEFAULT_CREDENTIALS: providers.BEDROCK_USE_DEFAULT_CREDENTIALS,
    ModelSource: providers.ModelSource,
  };
});
// Real resolvePiModel and bedrockCallOptions; the row stands in for the database,
// and only the resolved model's endpoint is replaced by the stand-in.
vi.mock("@traceroot/core/model-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core/model-resolver")>();
  return {
    ...actual,
    fetchProviderConfig: vi.fn(async () => ({
      adapter: "amazon-bedrock",
      key: STORED_KEYS,
      baseUrl: null,
      config: { awsRegion: "eu-west-3" },
    })),
    resolvePiModel: vi.fn((...args: Parameters<typeof actual.resolvePiModel>) => ({
      ...actual.resolvePiModel(...args),
      baseUrl: endpoint.baseUrl,
    })),
  };
});
vi.mock("../session.js", () => ({
  SessionManager: class {
    buildContext = vi.fn(async () => []);
  },
}));

import { BEDROCK_USE_DEFAULT_CREDENTIALS, ModelSource } from "@traceroot/core/llm-providers";
import { fetchProviderConfig, ProviderConfigError } from "@traceroot/core/model-resolver";
import { getOrCreateAgent, runAgent } from "../agent.js";

const ARN_US_WEST_2 =
  "arn:aws:bedrock:us-west-2:111122223333:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0";

/** Start the stand-in; every request it receives is pushed to `seen`. Returns its close. */
async function startStandIn(seen: IncomingHttpHeaders[]): Promise<() => Promise<void>> {
  const server = createServer();
  const sessions: ServerHttp2Session[] = [];
  server.on("session", (session) => sessions.push(session));
  server.on("stream", (stream, headers) => {
    seen.push(headers);
    stream.respond({
      ":status": 403,
      "content-type": "application/json",
      "x-amzn-errortype": "AccessDeniedException",
    });
    stream.end(JSON.stringify({ message: "stand-in" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async () => {
    // The SDK keeps its HTTP/2 session open; close() alone would wait for it.
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}

async function chat(sessionId: string, model: string): Promise<void> {
  const { agent } = await getOrCreateAgent({
    sessionId,
    projectId: "p1",
    workspaceId: "w1",
    userId: "u1",
    systemPrompt: "sp",
    tools: [],
    model,
    providerName: "My Bedrock",
    source: ModelSource.BYOK,
  });
  await runAgent(agent, "hello", { onEvent: () => {}, onError: () => {}, onDone: () => {} });
}

beforeEach(() => {
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDAMBIENTEXAMPLE01");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
  vi.stubEnv("AWS_REGION", "us-west-2");
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
  vi.stubEnv("AWS_SESSION_TOKEN", undefined);
  vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", undefined);
  vi.stubEnv("AWS_PROFILE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a chat run on an AWS Bedrock BYOK row", () => {
  it("is signed with the row's keys in the row's region, not the process's AWS settings", async () => {
    const seen: IncomingHttpHeaders[] = [];
    const close = await startStandIn(seen);
    try {
      await chat("bedrock-signing", "acme.custom-model-v1");

      expect(seen.length).toBeGreaterThan(0);
      for (const headers of seen) {
        expect(String(headers.authorization)).toMatch(
          /^AWS4-HMAC-SHA256 Credential=AKIDSTOREDKEYEXAMPLE\/\d{8}\/eu-west-3\/bedrock\/aws4_request,/,
        );
        expect(headers).not.toHaveProperty("x-amz-security-token");
      }
    } finally {
      await close();
    }
  });

  it.each([
    ["saved keys", STORED_KEYS],
    ["the default credential chain", BEDROCK_USE_DEFAULT_CREDENTIALS],
  ])(
    "sends nothing for a model ARN in another region than the row's, with %s",
    async (label, key) => {
      vi.mocked(fetchProviderConfig).mockResolvedValueOnce({
        adapter: "amazon-bedrock",
        key,
        baseUrl: null,
        config: { awsRegion: "eu-west-3" },
      });
      const seen: IncomingHttpHeaders[] = [];
      const close = await startStandIn(seen);
      try {
        const error = await chat(`bedrock-arn-${label}`, ARN_US_WEST_2).then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(seen.map((headers) => String(headers.authorization).split(",")[0])).toEqual([]);
        expect(error).toBeInstanceOf(ProviderConfigError);
        expect((error as Error).message).toMatch(
          /^AWS Bedrock model ARN is in region us-west-2, not this provider's region eu-west-3;/,
        );
      } finally {
        await close();
      }
    },
  );
});
