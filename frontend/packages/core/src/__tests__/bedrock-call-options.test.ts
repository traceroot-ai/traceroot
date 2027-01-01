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

  it.each([
    ["a slash", "us-east-1/x"],
    ["a dot", "us-east-1.example.com"],
    ["upper case", "US-EAST-1"],
    ["spaces inside", "us east 1"],
    ["no number", "us-east"],
  ])("refuses a saved region with %s, which is no AWS region name", (_label, awsRegion) => {
    for (const key of [STORED_KEYS, BEDROCK_USE_DEFAULT_CREDENTIALS]) {
      expect(() => bedrockCallOptions(bedrockRow(key, { awsRegion }))).toThrow(
        "AWS Bedrock provider has an invalid region; set it again in workspace settings",
      );
    }
  });

  it.each([
    "us-east-1",
    "us-gov-west-1",
    "cn-north-1",
    "ap-southeast-5",
    "il-central-1",
    "eusc-de-east-1",
  ])("passes a saved region of %s", (awsRegion) => {
    expect(bedrockCallOptions(bedrockRow(STORED_KEYS, { awsRegion }))?.env.AWS_REGION).toBe(
      awsRegion,
    );
  });

  // The AWS SDK sends both forms to the FIPS endpoint of the region they name.
  it.each(["fips-us-east-1", "us-east-1-fips", "fips-us-gov-west-1", "us-gov-west-1-fips"])(
    "passes a saved FIPS region of %s",
    (awsRegion) => {
      for (const key of [STORED_KEYS, BEDROCK_USE_DEFAULT_CREDENTIALS]) {
        expect(bedrockCallOptions(bedrockRow(key, { awsRegion }))?.env.AWS_REGION).toBe(awsRegion);
      }
    },
  );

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

const ARN_US_WEST_2 =
  "arn:aws:bedrock:us-west-2:111122223333:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0";
const ARN_US_GOV_WEST_1 =
  "arn:aws-us-gov:bedrock:us-gov-west-1:111122223333:inference-profile/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0";
const ARN_EU_WEST_3 =
  "arn:aws:bedrock:eu-west-3::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0";
const ARN_REGION_REFUSAL =
  "AWS Bedrock model ARN is in region us-west-2, not this provider's region eu-west-3; " +
  "use a model in eu-west-3 or a provider saved for us-west-2";
const CREDENTIAL_MODES = [
  ["saved keys", STORED_KEYS],
  ["the default credential chain", BEDROCK_USE_DEFAULT_CREDENTIALS],
] as const;

describe("resolvePiModel's Bedrock model ARNs", () => {
  // pi-ai's Bedrock transport takes the region from a Bedrock ARN model ID over AWS_REGION.
  it.each([
    ["an inference profile", ARN_US_WEST_2],
    [
      "an application inference profile",
      "arn:aws:bedrock:us-west-2:111122223333:application-inference-profile/a1b2c3d4e5f6",
    ],
    [
      "a foundation model",
      "arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0",
    ],
    ["a provisioned model", "arn:aws:bedrock:us-west-2:111122223333:provisioned-model/abc123"],
  ])("refuses %s ARN in another region than the provider's", (_label, modelId) => {
    for (const [, key] of CREDENTIAL_MODES) {
      const row = bedrockRow(key, { awsRegion: "eu-west-3" });
      expect(() => resolvePiModel(modelId, row)).toThrow(ProviderConfigError);
      expect(() => resolvePiModel(modelId, row)).toThrow(ARN_REGION_REFUSAL);
    }
  });

  it.each(CREDENTIAL_MODES)(
    "refuses an ARN in another region of the same partition, with %s",
    (_label, key) => {
      const row = bedrockRow(key, { awsRegion: "us-gov-west-1" });
      expect(() =>
        resolvePiModel(
          "arn:aws-us-gov:bedrock:us-gov-east-1:111122223333:inference-profile/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0",
          row,
        ),
      ).toThrow(
        "AWS Bedrock model ARN is in region us-gov-east-1, not this provider's region us-gov-west-1",
      );
    },
  );

  // pi-ai runs an ARN at its own region's regular endpoint, so no ARN can use a FIPS region.
  it.each([
    ["fips-us-west-2", "us-west-2", ARN_US_WEST_2],
    ["us-west-2-fips", "us-west-2", ARN_US_WEST_2],
    ["fips-us-gov-west-1", "us-gov-west-1", ARN_US_GOV_WEST_1],
    ["us-gov-west-1-fips", "us-gov-west-1", ARN_US_GOV_WEST_1],
  ])("refuses any model ARN on a provider saved for FIPS region %s", (awsRegion, plain, arn) => {
    const refusal =
      `AWS Bedrock model ARNs run at their own region's regular endpoint, outside the FIPS ` +
      `endpoint of this provider's region ${awsRegion}; use a model ID that is not an ARN, ` +
      `or save the region as ${plain} without FIPS`;
    for (const [, key] of CREDENTIAL_MODES) {
      const row = bedrockRow(key, { awsRegion });
      for (const modelId of [arn, ARN_EU_WEST_3]) {
        expect(() => resolvePiModel(modelId, row)).toThrow(ProviderConfigError);
        expect(() => resolvePiModel(modelId, row)).toThrow(refusal);
      }
    }
  });

  it.each(["fips-us-west-2", "us-west-2-fips", "us-gov-west-1-fips"])(
    "runs a model ID that is not an ARN on a provider saved for FIPS region %s",
    (awsRegion) => {
      const modelId = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
      for (const [, key] of CREDENTIAL_MODES) {
        const row = bedrockRow(key, { awsRegion });
        expect(resolvePiModel(modelId, row).id).toBe(modelId);
        expect(bedrockCallOptions(row)?.env.AWS_REGION).toBe(awsRegion);
      }
    },
  );

  it.each(CREDENTIAL_MODES)("runs an ARN in the provider's own region, with %s", (_label, key) => {
    const row = bedrockRow(key, { awsRegion: " us-west-2 " });
    expect(resolvePiModel(ARN_US_WEST_2, row).id).toBe(ARN_US_WEST_2);
  });

  it.each(CREDENTIAL_MODES)(
    "runs an ARN on a provider with no saved region, with %s",
    (_label, key) => {
      // Nothing to conflict with: the ARN names the call's region.
      expect(resolvePiModel(ARN_US_WEST_2, bedrockRow(key)).id).toBe(ARN_US_WEST_2);
    },
  );

  it("leaves model IDs that are not Bedrock ARNs to the provider's region", () => {
    const row = bedrockRow(STORED_KEYS, { awsRegion: "eu-west-3" });
    for (const modelId of [
      "eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "arn:aws:sagemaker:us-west-2:111122223333:endpoint/marketplace-model",
    ]) {
      expect(resolvePiModel(modelId, row).id).toBe(modelId);
    }
  });

  it("refuses an invalid saved region when resolving the model", () => {
    const row = bedrockRow(STORED_KEYS, { awsRegion: "us-east-1/x" });
    expect(() => resolvePiModel("acme.custom-model-v1", row)).toThrow(
      "AWS Bedrock provider has an invalid region; set it again in workspace settings",
    );
  });
});

/**
 * Run one Bedrock call for a row as the callers do (resolvePiModel, then bedrockCallOptions),
 * against a local HTTP/2 endpoint; return the request headers it saw, also pushed to `seen`.
 */
async function signedHeaders(
  row: ProviderModelConfig,
  modelId = "acme.custom-model-v1",
  seen: IncomingHttpHeaders[] = [],
): Promise<IncomingHttpHeaders[]> {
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
    // Only the endpoint is replaced, so a call can never leave this machine.
    const model = { ...resolvePiModel(modelId, row), baseUrl: `http://127.0.0.1:${port}` };
    const response = await complete(
      model,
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

  /** The credential scope of each request: key ID, date, region and service. */
  const scopes = (seen: IncomingHttpHeaders[]) =>
    seen.map((headers) => String(headers.authorization).split(",")[0]);

  it.each(CREDENTIAL_MODES)(
    "sends nothing for a model ARN in another region than the row's, with %s",
    async (_label, key) => {
      vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDAMBIENTEXAMPLE01");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
      vi.stubEnv("AWS_REGION", "eu-west-3");

      const seen: IncomingHttpHeaders[] = [];
      const row = bedrockRow(key, { awsRegion: "eu-west-3" });
      const error = await signedHeaders(row, ARN_US_WEST_2, seen).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(scopes(seen)).toEqual([]);
      expect(error).toBeInstanceOf(ProviderConfigError);
      expect((error as Error).message).toBe(ARN_REGION_REFUSAL);
    },
  );

  it("signs an ARN in the row's own region with the row's keys", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDAMBIENTEXAMPLE01");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
    vi.stubEnv("AWS_REGION", "eu-west-3");

    const seen = await signedHeaders(
      bedrockRow(STORED_KEYS, { awsRegion: "us-west-2" }),
      ARN_US_WEST_2,
    );
    expect(scopes(seen)).toEqual([
      expect.stringMatching(
        /^AWS4-HMAC-SHA256 Credential=AKIDSTOREDKEYEXAMPLE\/\d{8}\/us-west-2\/bedrock\/aws4_request$/,
      ),
    ]);
  });

  it("signs an ARN in its own region on a row with no saved region", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDAMBIENTEXAMPLE01");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
    vi.stubEnv("AWS_REGION", "eu-west-3");

    const seen = await signedHeaders(bedrockRow(STORED_KEYS), ARN_US_WEST_2);
    expect(scopes(seen)).toEqual([
      expect.stringMatching(
        /^AWS4-HMAC-SHA256 Credential=AKIDSTOREDKEYEXAMPLE\/\d{8}\/us-west-2\/bedrock\/aws4_request$/,
      ),
    ]);
  });
});
