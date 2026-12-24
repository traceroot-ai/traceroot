import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingHttpHeaders, type ServerHttp2Session } from "node:http2";
import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the resolver module off the database: only the pure helper is under test.
vi.mock("../lib/prisma", () => ({ prisma: {} }));

import {
  bedrockCallOptions,
  ProviderConfigError,
  resolvePiModel,
  type ProviderModelConfig,
} from "../model-resolver.ts";
import { BEDROCK_USE_DEFAULT_CREDENTIALS } from "../llm-providers.ts";

const STORED_KEYS = JSON.stringify({
  awsAccessKeyId: "AKIDSTOREDKEYEXAMPLE",
  awsSecretAccessKey: "stored-secret",
});

function bedrockRow(
  key: string,
  config: Record<string, unknown> | null = null,
): ProviderModelConfig {
  return { adapter: "amazon-bedrock", key, baseUrl: null, config };
}

// Stored keys are refused while the process sets either token; a shell or
// runner that exports temporary AWS credentials must not change the results.
beforeEach(() => {
  vi.stubEnv("AWS_SESSION_TOKEN", undefined);
  vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("bedrockCallOptions", () => {
  it("passes a row's stored keys and region and drops the key JSON from apiKey", () => {
    expect(bedrockCallOptions(bedrockRow(STORED_KEYS, { awsRegion: " eu-west-3 " }))).toEqual({
      apiKey: undefined,
      env: {
        AWS_REGION: "eu-west-3",
        AWS_ACCESS_KEY_ID: "AKIDSTOREDKEYEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "stored-secret",
      },
    });
  });

  it("passes only the region for a default-credentials row", () => {
    expect(
      bedrockCallOptions(
        bedrockRow(BEDROCK_USE_DEFAULT_CREDENTIALS, { awsRegion: "us-gov-west-1" }),
      ),
    ).toEqual({ apiKey: undefined, env: { AWS_REGION: "us-gov-west-1" } });
  });

  it("sets no region when the row has none", () => {
    expect(bedrockCallOptions(bedrockRow(STORED_KEYS))?.env).not.toHaveProperty("AWS_REGION");
    expect(
      bedrockCallOptions(bedrockRow(STORED_KEYS, { modelProtocols: {} }))?.env,
    ).not.toHaveProperty("AWS_REGION");
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["a number", 123],
    ["null", null],
    ["an object", { region: "eu-west-3" }],
  ])("refuses a saved region that is %s instead of using the service's", (_label, awsRegion) => {
    for (const key of [STORED_KEYS, BEDROCK_USE_DEFAULT_CREDENTIALS]) {
      expect(() => bedrockCallOptions(bedrockRow(key, { awsRegion }))).toThrow(
        "AWS Bedrock provider has an invalid region; set it again in workspace settings",
      );
    }
  });

  it("leaves every other adapter and a missing row alone", () => {
    expect(bedrockCallOptions(null)).toBeUndefined();
    expect(
      bedrockCallOptions({ adapter: "openai", key: "sk-test", baseUrl: null, config: null }),
    ).toBeUndefined();
  });

  it.each([
    ["not JSON", "not-json"],
    ["a missing secret", JSON.stringify({ awsAccessKeyId: "AKIDSTOREDKEYEXAMPLE" })],
    ["an empty key id", JSON.stringify({ awsAccessKeyId: "", awsSecretAccessKey: "s" })],
    ["a non-object", "42"],
  ])("refuses stored keys that are %s instead of using another identity", (_label, key) => {
    expect(() => bedrockCallOptions(bedrockRow(key))).toThrow(/no usable access keys/);
  });

  it.each(["AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK"])(
    "refuses stored keys while the service sets %s",
    (name) => {
      vi.stubEnv(name, "ambient-token");
      expect(() => bedrockCallOptions(bedrockRow(STORED_KEYS))).toThrow(name);
      // A default-credentials row runs on the service's credentials by design.
      expect(bedrockCallOptions(bedrockRow(BEDROCK_USE_DEFAULT_CREDENTIALS))).toEqual({
        apiKey: undefined,
        env: {},
      });
    },
  );

  it("refuses stored keys while the service defines an empty AWS_BEARER_TOKEN_BEDROCK", () => {
    // The AWS SDK picks bearer auth whenever the variable is defined, even empty.
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "");
    expect(() => bedrockCallOptions(bedrockRow(STORED_KEYS))).toThrow(
      "AWS Bedrock access keys cannot be used while this service sets AWS_BEARER_TOKEN_BEDROCK",
    );
  });

  it("keeps stored keys while the service's AWS_SESSION_TOKEN is empty", () => {
    // pi-ai and the AWS SDK both ignore an empty session token.
    vi.stubEnv("AWS_SESSION_TOKEN", "");
    expect(bedrockCallOptions(bedrockRow(STORED_KEYS))?.env).toMatchObject({
      AWS_ACCESS_KEY_ID: "AKIDSTOREDKEYEXAMPLE",
    });
  });

  it("reports each refusal as a ProviderConfigError", () => {
    expect(() => bedrockCallOptions(bedrockRow("not-json"))).toThrow(ProviderConfigError);
    expect(() => bedrockCallOptions(bedrockRow(STORED_KEYS, { awsRegion: 7 }))).toThrow(
      ProviderConfigError,
    );
    vi.stubEnv("AWS_SESSION_TOKEN", "ambient-token");
    expect(() => bedrockCallOptions(bedrockRow(STORED_KEYS))).toThrow(ProviderConfigError);
    const openai: ProviderModelConfig = {
      adapter: "openai",
      key: "sk-test",
      baseUrl: null,
      config: { modelProtocols: { "gpt-5.4": "bedrock-converse-stream" } },
    };
    expect(() => resolvePiModel("gpt-5.4", openai)).toThrow(ProviderConfigError);
  });
});

describe("resolvePiModel's Bedrock protocol pairing", () => {
  // pi-ai picks the transport by `api`; only an amazon-bedrock row's calls get AWS keys.
  it("runs an amazon-bedrock row on Bedrock Converse", () => {
    expect(resolvePiModel("openai.gpt-5.4", bedrockRow(STORED_KEYS)).api).toBe(
      "bedrock-converse-stream",
    );
  });

  it("refuses an amazon-bedrock row overridden to another protocol", () => {
    const row = bedrockRow(STORED_KEYS, {
      modelProtocols: { "openai.gpt-5.4": "openai-completions" },
    });
    expect(() => resolvePiModel("openai.gpt-5.4", row)).toThrow(
      'API protocol "openai-completions" is not available for BYOK adapter "amazon-bedrock"',
    );
  });

  it("refuses Bedrock Converse on any other adapter", () => {
    const row: ProviderModelConfig = {
      adapter: "openai",
      key: "sk-test",
      baseUrl: null,
      config: { modelProtocols: { "gpt-5.4": "bedrock-converse-stream" } },
    };
    expect(() => resolvePiModel("gpt-5.4", row)).toThrow(
      'API protocol "bedrock-converse-stream" is not available for BYOK adapter "openai"',
    );
  });

  it("keeps other protocol overrides", () => {
    const row: ProviderModelConfig = {
      adapter: "openai",
      key: "sk-test",
      baseUrl: null,
      config: { modelProtocols: { "gpt-5.4": "openai-completions" } },
    };
    expect(resolvePiModel("gpt-5.4", row).api).toBe("openai-completions");
  });
});

/** Run one Bedrock call for a row against a local HTTP/2 endpoint; return the request headers it saw. */
async function signedHeaders(row: ProviderModelConfig): Promise<IncomingHttpHeaders[]> {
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
    stream.end(JSON.stringify({ message: "denied" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const { complete } = await import("@earendil-works/pi-ai/compat");
    const response = await complete(
      {
        id: "acme.custom-model-v1",
        name: "acme.custom-model-v1",
        provider: "amazon-bedrock",
        api: "bedrock-converse-stream",
        baseUrl: `http://127.0.0.1:${port}`,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 1024,
      },
      { messages: [{ role: "user", content: "test", timestamp: 1 }] },
      { apiKey: row.key, maxRetries: 0, ...bedrockCallOptions(row) },
    );
    expect(response.stopReason).toBe("error");
    return seen;
  } finally {
    // The SDK keeps its HTTP/2 session open; close() alone would wait for it.
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const SIGNED_BY_ROW =
  /^AWS4-HMAC-SHA256 Credential=AKIDSTOREDKEYEXAMPLE\/\d{8}\/eu-west-3\/bedrock\/aws4_request,/;

describe("pi-ai's Bedrock transport with bedrockCallOptions", () => {
  beforeEach(() => {
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    vi.stubEnv("AWS_PROFILE", undefined);
  });

  it("signs with the row's keys in the row's region, not the process's AWS settings", async () => {
    // Different keys and region in the process: the call must not use them.
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDAMBIENTEXAMPLE01");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
    vi.stubEnv("AWS_REGION", "us-west-2");

    const seen = await signedHeaders(bedrockRow(STORED_KEYS, { awsRegion: "eu-west-3" }));
    expect(seen).toHaveLength(1);
    expect(String(seen[0].authorization)).toMatch(SIGNED_BY_ROW);
    expect(seen[0]).not.toHaveProperty("x-amz-security-token");
  });

  it("signs with the row's keys, and no session token, while the service's AWS_SESSION_TOKEN is empty", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDAMBIENTEXAMPLE01");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
    vi.stubEnv("AWS_SESSION_TOKEN", "");

    const seen = await signedHeaders(bedrockRow(STORED_KEYS, { awsRegion: "eu-west-3" }));
    expect(seen).toHaveLength(1);
    expect(String(seen[0].authorization)).toMatch(SIGNED_BY_ROW);
    expect(seen[0]).not.toHaveProperty("x-amz-security-token");
  });

  it("signs with the row's keys and region in an EKS pod with an IAM role for its service account", async () => {
    // What the EKS pod identity webhook sets: a role, its web identity token file and the
    // cluster's region. These are not process tokens, so stored keys are not refused.
    const tokenFile = join(mkdtempSync(join(tmpdir(), "irsa-")), "token");
    writeFileSync(tokenFile, "web-identity-token");
    vi.stubEnv("AWS_ACCESS_KEY_ID", undefined);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", undefined);
    vi.stubEnv("AWS_ROLE_ARN", "arn:aws:iam::111122223333:role/traceroot-app");
    vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", tokenFile);
    vi.stubEnv("AWS_STS_REGIONAL_ENDPOINTS", "regional");
    vi.stubEnv("AWS_REGION", "us-west-2");
    vi.stubEnv("AWS_DEFAULT_REGION", "us-west-2");
    // Were the call to fall back to the role, its STS request would fail here, locally.
    vi.stubEnv("AWS_ENDPOINT_URL_STS", "http://127.0.0.1:9");

    const row = bedrockRow(STORED_KEYS, { awsRegion: "eu-west-3" });
    expect(() => bedrockCallOptions(row)).not.toThrow();
    const seen = await signedHeaders(row);
    expect(seen).toHaveLength(1);
    expect(String(seen[0].authorization)).toMatch(SIGNED_BY_ROW);
    expect(seen[0]).not.toHaveProperty("x-amz-security-token");
  });
});
