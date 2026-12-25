import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("next/server", () => ({ NextRequest: class {} }));

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const workspaceFindUniqueMock = vi.fn();
const auditCreate = vi.fn();
const modelProviderFindUniqueMock = vi.fn();
const modelProviderCreateMock = vi.fn();

vi.mock("@traceroot/core", () => ({
  prisma: {
    auditLog: { create: (...args: unknown[]) => auditCreate(...args) },
    workspace: { findUnique: (...args: unknown[]) => workspaceFindUniqueMock(...args) },
    modelProvider: {
      findUnique: (...args: unknown[]) => modelProviderFindUniqueMock(...args),
      create: (...args: unknown[]) => modelProviderCreateMock(...args),
    },
  },
  Role: { ADMIN: "ADMIN" },
  encryptKey: (key: string) => `enc(${key})`,
  maskKey: (key: string) => `mask(${key})`,
  hasEntitlement: () => true,
  LLMAdapter: {
    OPENAI: "openai",
    ANTHROPIC: "anthropic",
    AZURE: "azure",
    GOOGLE: "google",
    AMAZON_BEDROCK: "amazon-bedrock",
    DEEPSEEK: "deepseek",
    OPENROUTER: "openrouter",
    XAI: "xai",
    MOONSHOT: "moonshot",
    ZAI: "zai",
    TYPESAFE: "typesafe",
  },
  BEDROCK_USE_DEFAULT_CREDENTIALS: "__BEDROCK_DEFAULT_CREDENTIALS__",
  BEDROCK_TEMP_CREDENTIALS_ERROR:
    "Temporary AWS credentials (ASIA...) are not supported. Use a long-term access key (AKIA...) or the default AWS credential chain.",
  BEDROCK_REGION_REQUIRED_ERROR: "AWS region is required for AWS Bedrock providers.",
  BEDROCK_REGION_INVALID_ERROR:
    "Invalid AWS region format. Use an AWS region such as us-east-1, us-gov-west-1, or a FIPS region (fips-us-east-1 or us-east-1-fips).",
  isTemporaryAwsAccessKeyId: (keyId: string | null | undefined) =>
    typeof keyId === "string" && keyId.trim().toUpperCase().startsWith("ASIA"),
  isValidAwsRegion: (region: string | null | undefined) =>
    typeof region === "string" &&
    /^(?:fips-(?:us|eu|ap|ca|sa|me|af|il|mx|cn|eusc)-(?:gov-|iso[a-z]?-|de-)?(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-[1-9]\d*|(?:us|eu|ap|ca|sa|me|af|il|mx|cn|eusc)-(?:gov-|iso[a-z]?-|de-)?(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-[1-9]\d*(?:-fips)?)$/.test(
      region.trim(),
    ),
}));

const requireAuthMock = vi.fn();
const requireWorkspaceMembershipMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
  requireWorkspaceMembership: (...args: unknown[]) => requireWorkspaceMembershipMock(...args),
  errorResponse: (message: string, status: number) => ({
    status,
    json: async () => ({ error: message }),
  }),
  successResponse: (data: unknown, status = 200) => ({
    status,
    json: async () => data,
  }),
}));

import { POST } from "./route";

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

function makeParams() {
  return { params: Promise.resolve({ workspaceId: "ws-1" }) };
}

beforeEach(() => {
  auditCreate.mockReset();
  vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", "");
  workspaceFindUniqueMock.mockReset();
  modelProviderFindUniqueMock.mockReset();
  modelProviderCreateMock.mockReset();
  requireAuthMock.mockReset();
  requireWorkspaceMembershipMock.mockReset();
  requireAuthMock.mockResolvedValue({ user: { id: "user-1" } });
  requireWorkspaceMembershipMock.mockResolvedValue({ membership: { role: "ADMIN" } });
  workspaceFindUniqueMock.mockResolvedValue({ billingPlan: "pro" });
  modelProviderFindUniqueMock.mockResolvedValue(null);
  modelProviderCreateMock.mockImplementation(async (args: { data: unknown }) => ({
    id: "mp-1",
    ...(args.data as object),
  }));
});

afterEach(() => vi.unstubAllEnvs());

describe("POST model-providers", () => {
  it("saves a TypeSafe AI provider with an encrypted key", async () => {
    const res = await POST(
      makeRequest({
        adapter: "typesafe",
        provider: "TypeSafe AI",
        apiKey: "ts-key",
        customModels: ["jev-1.13.0"],
        withDefaultModels: false,
      }),
      makeParams(),
    );

    expect(res.status).toBe(201);
    const { data } = modelProviderCreateMock.mock.calls[0][0];
    expect(data).toMatchObject({ adapter: "typesafe", keyCipher: "enc(ts-key)" });
  });

  it("creates a provider successfully when name is unique", async () => {
    const res = await POST(
      makeRequest({
        adapter: "openai",
        provider: "My OpenAI",
        apiKey: "sk-proj-12345",
      }),
      makeParams(),
    );

    expect(res.status).toBe(201);
    expect(modelProviderFindUniqueMock).toHaveBeenCalledWith({
      where: {
        workspaceId_provider: { workspaceId: "ws-1", provider: "My OpenAI" },
      },
    });
    expect(modelProviderCreateMock).toHaveBeenCalledTimes(1);
  });

  it("returns 409 Conflict when provider name already exists in the workspace", async () => {
    modelProviderFindUniqueMock.mockResolvedValue({
      id: "existing-1",
      provider: "Existing Provider",
    });

    const res = await POST(
      makeRequest({
        adapter: "openai",
        provider: "Existing Provider",
        apiKey: "sk-proj-12345",
      }),
      makeParams(),
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("A provider with this name already exists in this workspace");
    expect(modelProviderCreateMock).not.toHaveBeenCalled();
  });

  it("returns 409 Conflict when database throws unique constraint error on create", async () => {
    modelProviderFindUniqueMock.mockResolvedValue(null);
    modelProviderCreateMock.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );

    const res = await POST(
      makeRequest({
        adapter: "openai",
        provider: "Concurrent Provider",
        apiKey: "sk-proj-12345",
      }),
      makeParams(),
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("A provider with this name already exists in this workspace");
    expect(modelProviderCreateMock).toHaveBeenCalledTimes(1);
  });

  it.each(["   ", "\u00a0"])("rejects a blank API key (%j) without saving it", async (blank) => {
    const res = await POST(
      makeRequest({ adapter: "anthropic", provider: "Claude", apiKey: blank }),
      makeParams(),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "API key is required" });
    expect(modelProviderCreateMock).not.toHaveBeenCalled();
  });
});

describe("POST model-providers - local address protection", () => {
  it("saves a private IP endpoint authorized by the deployment", async () => {
    vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", "http://10.0.1.20:8000");
    const res = await POST(
      makeRequest({
        adapter: "openai",
        provider: "Private",
        apiKey: "test-key",
        baseUrl: "http://10.0.1.20:8000/v1",
      }),
      makeParams(),
    );
    expect(res.status).toBe(201);
    expect(modelProviderCreateMock.mock.calls[0][0].data).toMatchObject({
      baseUrl: "http://10.0.1.20:8000/v1",
      keyCipher: "enc(test-key)",
    });
  });

  it("does not accept private endpoint authorization from the request body", async () => {
    const res = await POST(
      makeRequest({
        adapter: "openai",
        provider: "Private",
        apiKey: "test-key",
        baseUrl: "http://10.0.1.20:8000/v1",
        PROVIDER_ALLOWED_PRIVATE_ENDPOINTS: "http://10.0.1.20:8000",
      }),
      makeParams(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Provider URL must not target local or private addresses",
    });
    expect(modelProviderCreateMock).not.toHaveBeenCalled();
  });

  it.each([
    "http://127.0.0.1:3000/#",
    "https://[::1]/v1",
    "https://localhost/v1",
    "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.1/v1",
    "http://192.168.1.1/v1",
    "file:///etc/passwd",
  ])("rejects a local target before storing it (%s)", async (baseUrl) => {
    const res = await POST(
      makeRequest({ adapter: "openai", provider: "Probe", apiKey: "test-key", baseUrl }),
      makeParams(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Provider URL must not target local or private addresses",
    });
    expect(modelProviderCreateMock).not.toHaveBeenCalled();
  });
  it.each([
    "https://llm.customer.test/custom/v2/?mode=fast#fragment",
    "http://8.8.8.8:8080/custom/v1?route=1#fragment",
  ])("preserves a custom public URL without rewriting it (%s)", async (baseUrl) => {
    const res = await POST(
      makeRequest({ adapter: "openai", provider: "Custom", apiKey: "test-key", baseUrl }),
      makeParams(),
    );
    expect(res.status).toBe(201);
    expect(modelProviderCreateMock.mock.calls[0][0].data.baseUrl).toBe(baseUrl);
  });

  it("rejects a Base URL longer than 2048 characters without saving it", async () => {
    const baseUrl = `https://h.example/${"a".repeat(2031)}`;
    const res = await POST(
      makeRequest({ adapter: "openai", provider: "Long", apiKey: "test-key", baseUrl }),
      makeParams(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Base URL must be at most 2048 characters" });
    expect(modelProviderCreateMock).not.toHaveBeenCalled();
  });

  it("reports the length limit, not the URL format, without parsing an over-length value", async () => {
    const canParse = vi.spyOn(URL, "canParse");
    const res = await POST(
      makeRequest({
        adapter: "openai",
        provider: "Long",
        apiKey: "test-key",
        baseUrl: "h".repeat(2049),
      }),
      makeParams(),
    );
    const urlChecks = canParse.mock.calls.length;
    canParse.mockRestore();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Base URL must be at most 2048 characters" });
    // The length check stops validation, so the URL format check never runs.
    expect(urlChecks).toBe(0);
    expect(modelProviderCreateMock).not.toHaveBeenCalled();
  });
});

it("audits a new custom provider origin without recording credentials or URL parameters", async () => {
  const res = await POST(
    makeRequest({
      adapter: "openai",
      provider: "Team proxy",
      apiKey: "test-secret",
      baseUrl: "https://proxy.test:8443/team/private?token=hidden#ignored",
    }),
    makeParams(),
  );
  expect(res.status).toBe(201);
  expect(auditCreate).toHaveBeenCalledTimes(1);
  expect(auditCreate.mock.calls[0][0].data).toMatchObject({
    actorUserId: "user-1",
    workspaceId: "ws-1",
    resourceId: "mp-1",
    operation: "set_model_provider_endpoint",
    transport: "ui",
  });
  expect(auditCreate.mock.calls[0][0].data.summary).toEqual({
    previousOrigin: null,
    origin: "https://proxy.test:8443",
  });
});

describe("POST model-providers - amazon-bedrock validation", () => {
  it("refuses temporary ASIA access keys without saving", async () => {
    const res = await POST(
      makeRequest({
        adapter: "amazon-bedrock",
        provider: "Bedrock temp",
        awsAccessKeyId: "ASIAEXAMPLE",
        awsSecretAccessKey: "secret",
        awsRegion: "us-east-1",
      }),
      makeParams(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        "Temporary AWS credentials (ASIA...) are not supported. Use a long-term access key (AKIA...) or the default AWS credential chain.",
    });
    expect(modelProviderCreateMock).not.toHaveBeenCalled();
  });

  it("refuses missing or blank awsRegion without saving", async () => {
    for (const awsRegion of [undefined, "", "   "]) {
      const res = await POST(
        makeRequest({
          adapter: "amazon-bedrock",
          provider: "Bedrock no region",
          useDefaultCredentials: true,
          ...(awsRegion !== undefined ? { awsRegion } : {}),
        }),
        makeParams(),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "AWS region is required for AWS Bedrock providers.",
      });
    }
    expect(modelProviderCreateMock).not.toHaveBeenCalled();
  });

  it("refuses invalid AWS region formats without saving and accepts FIPS forms", async () => {
    for (const awsRegion of ["not-a-region", "fips-us-east-1-fips", "us-east-0"]) {
      const res = await POST(
        makeRequest({
          adapter: "amazon-bedrock",
          provider: "Bedrock invalid region",
          useDefaultCredentials: true,
          awsRegion,
        }),
        makeParams(),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error:
          "Invalid AWS region format. Use an AWS region such as us-east-1, us-gov-west-1, or a FIPS region (fips-us-east-1 or us-east-1-fips).",
      });
    }
    expect(modelProviderCreateMock).not.toHaveBeenCalled();

    const okRes = await POST(
      makeRequest({
        adapter: "amazon-bedrock",
        provider: "Bedrock fips",
        useDefaultCredentials: true,
        awsRegion: " fips-us-east-1 ",
      }),
      makeParams(),
    );
    expect(okRes.status).toBe(201);
    expect(modelProviderCreateMock.mock.calls[0][0].data.config).toEqual({
      awsRegion: "fips-us-east-1",
    });
  });

  it("saves AKIA credentials with a trimmed region", async () => {
    const res = await POST(
      makeRequest({
        adapter: "amazon-bedrock",
        provider: "Bedrock prod",
        awsAccessKeyId: " AKIAEXAMPLE ",
        awsSecretAccessKey: " secret ",
        awsRegion: " us-west-2 ",
      }),
      makeParams(),
    );
    expect(res.status).toBe(201);
    expect(modelProviderCreateMock.mock.calls[0][0].data).toMatchObject({
      adapter: "amazon-bedrock",
      keyCipher: 'enc({"awsAccessKeyId":"AKIAEXAMPLE","awsSecretAccessKey":"secret"})',
      keyPreview: "mask(AKIAEXAMPLE)",
      config: { awsRegion: "us-west-2" },
    });
  });
});
