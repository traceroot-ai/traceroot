import { afterEach, describe, expect, it, vi } from "vitest";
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
// Real bedrockCallOptions; the row and the model stand in for the database and
// for the resolver's public-endpoint check, which refuses 127.0.0.1.
vi.mock("@traceroot/core/model-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core/model-resolver")>()),
  fetchProviderConfig: vi.fn(async () => ({
    adapter: "amazon-bedrock",
    key: STORED_KEYS,
    baseUrl: null,
    config: { awsRegion: "eu-west-3" },
  })),
  resolvePiModel: vi.fn(() => ({
    id: "acme.custom-model-v1",
    name: "acme.custom-model-v1",
    provider: "amazon-bedrock",
    api: "bedrock-converse-stream",
    baseUrl: endpoint.baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
  })),
}));
vi.mock("../session.js", () => ({
  SessionManager: class {
    buildContext = vi.fn(async () => []);
  },
}));

import { ModelSource } from "@traceroot/core/llm-providers";
import { getOrCreateAgent, runAgent } from "../agent.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a chat run on an AWS Bedrock BYOK row", () => {
  it("is signed with the row's keys in the row's region, not the process's AWS settings", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDAMBIENTEXAMPLE01");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
    vi.stubEnv("AWS_REGION", "us-west-2");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    vi.stubEnv("AWS_SESSION_TOKEN", undefined);
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", undefined);
    vi.stubEnv("AWS_PROFILE", undefined);

    const seen: IncomingHttpHeaders[] = [];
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
    try {
      const { agent } = await getOrCreateAgent({
        sessionId: "bedrock-signing",
        projectId: "p1",
        workspaceId: "w1",
        userId: "u1",
        systemPrompt: "sp",
        tools: [],
        model: "acme.custom-model-v1",
        providerName: "My Bedrock",
        source: ModelSource.BYOK,
      });
      await runAgent(agent, "hello", { onEvent: () => {}, onError: () => {}, onDone: () => {} });

      expect(seen.length).toBeGreaterThan(0);
      for (const headers of seen) {
        expect(String(headers.authorization)).toMatch(
          /^AWS4-HMAC-SHA256 Credential=AKIDSTOREDKEYEXAMPLE\/\d{8}\/eu-west-3\/bedrock\/aws4_request,/,
        );
        expect(headers).not.toHaveProperty("x-amz-security-token");
      }
    } finally {
      // The SDK keeps its HTTP/2 session open; close() alone would wait for it.
      for (const session of sessions) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
