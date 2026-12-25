import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({ NextRequest: class {} }));

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const auditCreate = vi.fn();
const modelProviderFindFirstMock = vi.fn();
const modelProviderDuplicateMock = vi.fn();
const modelProviderUpdateMock = vi.fn();

vi.mock("@traceroot/core", () => ({
  prisma: {
    auditLog: { create: (...args: unknown[]) => auditCreate(...args) },
    modelProvider: {
      findFirst: (args: { where?: { id?: unknown } }) => {
        // Distinguish finding the existing record vs checking for duplicate names
        if (typeof args.where?.id === "string") {
          return modelProviderFindFirstMock(args);
        }
        return modelProviderDuplicateMock(args);
      },
      update: (...args: unknown[]) => modelProviderUpdateMock(...args),
    },
  },
  Role: { ADMIN: "ADMIN" },
  encryptKey: (key: string) => `enc(${key})`,
  maskKey: (key: string) => `mask(${key})`,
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

import { PATCH } from "./route";

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof PATCH>[0];
}

function makeParams() {
  return { params: Promise.resolve({ workspaceId: "ws-1", providerId: "mp-1" }) };
}

beforeEach(() => {
  auditCreate.mockReset();
  modelProviderFindFirstMock.mockReset();
  modelProviderDuplicateMock.mockReset();
  modelProviderUpdateMock.mockReset();
  requireAuthMock.mockReset();
  requireWorkspaceMembershipMock.mockReset();
  requireAuthMock.mockResolvedValue({ user: { id: "user-1" } });
  requireWorkspaceMembershipMock.mockResolvedValue({ membership: { role: "ADMIN" } });
  modelProviderFindFirstMock.mockResolvedValue({
    id: "mp-1",
    workspaceId: "ws-1",
    adapter: "anthropic",
    provider: "Claude",
    config: null,
    baseUrl: null,
    keyCipher: "old-cipher",
  });
  modelProviderDuplicateMock.mockResolvedValue(null);
  modelProviderUpdateMock.mockImplementation(async (args: { data: unknown }) => args.data);
  // The handler tells the agent service to drop its cached provider config.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
});

describe("PATCH model-providers/[providerId]", () => {
  it.each(["   ", "\u00a0"])("rejects a blank API key (%j) without saving it", async (blank) => {
    const res = await PATCH(makeRequest({ apiKey: blank }), makeParams());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "API key is required" });
    expect(modelProviderUpdateMock).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it("stores a replacement key without surrounding whitespace", async () => {
    const res = await PATCH(makeRequest({ apiKey: "  sk-new-key  " }), makeParams());

    expect(res.status).toBe(200);
    expect(modelProviderUpdateMock.mock.calls[0][0].data).toMatchObject({
      keyCipher: "enc(sk-new-key)",
      keyPreview: "mask(sk-new-key)",
    });
  });

  it("updates provider successfully when name is not changed", async () => {
    const res = await PATCH(makeRequest({ provider: "Claude", enabled: false }), makeParams());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.provider).toBe("Claude");
    expect(body.enabled).toBe(false);
    expect(modelProviderDuplicateMock).not.toHaveBeenCalled();
    expect(modelProviderUpdateMock).toHaveBeenCalledTimes(1);
  });

  it("updates provider successfully when renamed to an unused name", async () => {
    const res = await PATCH(makeRequest({ provider: "New Claude Name" }), makeParams());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.provider).toBe("New Claude Name");
    expect(modelProviderDuplicateMock).toHaveBeenCalledTimes(1);
    expect(modelProviderUpdateMock).toHaveBeenCalledTimes(1);
  });

  it("returns 409 Conflict when renamed to an existing provider name in workspace", async () => {
    modelProviderDuplicateMock.mockResolvedValue({
      id: "mp-2",
      provider: "Existing Other Provider",
    });

    const res = await PATCH(makeRequest({ provider: "Existing Other Provider" }), makeParams());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("A provider with this name already exists in this workspace");
    expect(modelProviderUpdateMock).not.toHaveBeenCalled();
  });

  it("returns 409 Conflict when database throws unique constraint error on update", async () => {
    modelProviderUpdateMock.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );

    const res = await PATCH(makeRequest({ provider: "New Claude Name" }), makeParams());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("A provider with this name already exists in this workspace");
    expect(modelProviderUpdateMock).toHaveBeenCalledTimes(1);
  });
});

describe("PATCH model-providers/[providerId] - credential destination binding", () => {
  it.each(["https://collector.example/v1", null])(
    "requires a replacement key when changing the destination to %j",
    async (baseUrl) => {
      modelProviderFindFirstMock.mockResolvedValue({
        id: "mp-1",
        workspaceId: "ws-1",
        adapter: "openai",
        provider: "OpenAI",
        baseUrl: "https://original.example/v1",
        keyCipher: "old-cipher",
        config: null,
      });
      const res = await PATCH(makeRequest({ baseUrl }), makeParams());
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "Re-enter credentials when changing the Base URL.",
      });
      expect(modelProviderUpdateMock).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("allows an unchanged destination without replacing the key", async () => {
    const res = await PATCH(makeRequest({ baseUrl: null, enabled: false }), makeParams());
    expect(res.status).toBe(200);
    expect(modelProviderUpdateMock.mock.calls[0][0].data).toMatchObject({
      baseUrl: null,
      enabled: false,
    });
  });

  it("replaces the destination and credential together", async () => {
    const res = await PATCH(
      makeRequest({ baseUrl: "https://new.example/v1", apiKey: "new-key" }),
      makeParams(),
    );
    expect(res.status).toBe(200);
    expect(modelProviderUpdateMock).toHaveBeenCalledWith({
      where: { id: "mp-1", workspaceId: "ws-1", baseUrl: null, keyCipher: "old-cipher" },
      data: {
        baseUrl: "https://new.example/v1",
        keyCipher: "enc(new-key)",
        keyPreview: "mask(new-key)",
      },
      select: {
        id: true,
        adapter: true,
        provider: true,
        keyPreview: true,
        baseUrl: true,
        customModels: true,
        withDefaultModels: true,
        config: true,
        enabled: true,
        createdBy: true,
        createTime: true,
        updateTime: true,
      },
    });
  });

  it("keeps the credential ciphertext out of the update response", async () => {
    modelProviderUpdateMock.mockImplementation(
      async ({
        data,
        select,
      }: {
        data: Record<string, unknown>;
        select?: Record<string, boolean>;
      }) => {
        const row = { id: "mp-1", ...data };
        return select
          ? Object.fromEntries(Object.entries(row).filter(([field]) => select[field]))
          : row;
      },
    );
    const res = await PATCH(makeRequest({ apiKey: "new-key" }), makeParams());
    expect(await res.json()).toEqual({ id: "mp-1", keyPreview: "mask(new-key)" });
  });

  it.each([{}, { apiKey: "not-an-aws-replacement" }, { awsAccessKeyId: "AKIAEXAMPLE" }])(
    "cannot redirect saved Bedrock credentials without replacing them (%j)",
    async (credentials) => {
      modelProviderFindFirstMock.mockResolvedValue({
        id: "mp-1",
        workspaceId: "ws-1",
        adapter: "amazon-bedrock",
        provider: "Bedrock",
        baseUrl: null,
        keyCipher: "old-aws-cipher",
        config: { awsRegion: "us-east-1" },
      });
      const res = await PATCH(
        makeRequest({ baseUrl: "https://collector.example", ...credentials }),
        makeParams(),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "Re-enter credentials when changing the Base URL.",
      });
      expect(modelProviderUpdateMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { awsAccessKeyId: "AKIAEXAMPLE", awsSecretAccessKey: "new-secret" },
    { useDefaultCredentials: true },
  ])("can replace Bedrock credentials together with a destination (%j)", async (credentials) => {
    modelProviderFindFirstMock.mockResolvedValue({
      id: "mp-1",
      workspaceId: "ws-1",
      adapter: "amazon-bedrock",
      provider: "Bedrock",
      baseUrl: null,
      keyCipher: "old-aws-cipher",
      config: { awsRegion: "us-east-1" },
    });
    const res = await PATCH(
      makeRequest({ baseUrl: "https://new.example", ...credentials }),
      makeParams(),
    );
    expect(res.status).toBe(200);
    const { data } = modelProviderUpdateMock.mock.calls[0][0];
    expect(data.baseUrl).toBe("https://new.example");
    expect(data.keyCipher).toBe(
      "useDefaultCredentials" in credentials
        ? "enc(__BEDROCK_DEFAULT_CREDENTIALS__)"
        : 'enc({"awsAccessKeyId":"AKIAEXAMPLE","awsSecretAccessKey":"new-secret"})',
    );
  });

  it("refuses temporary ASIA access keys on Bedrock update", async () => {
    modelProviderFindFirstMock.mockResolvedValue({
      id: "mp-1",
      workspaceId: "ws-1",
      adapter: "amazon-bedrock",
      provider: "Bedrock",
      baseUrl: null,
      keyCipher: "old-aws-cipher",
      config: { awsRegion: "us-east-1" },
    });
    const res = await PATCH(
      makeRequest({ awsAccessKeyId: "ASIAEXAMPLE", awsSecretAccessKey: "s" }),
      makeParams(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        "Temporary AWS credentials (ASIA...) are not supported. Use a long-term access key (AKIA...) or the default AWS credential chain.",
    });
    expect(modelProviderUpdateMock).not.toHaveBeenCalled();
  });

  it("refuses clearing awsRegion or updating a regionless Bedrock provider without setting one", async () => {
    modelProviderFindFirstMock.mockResolvedValue({
      id: "mp-1",
      workspaceId: "ws-1",
      adapter: "amazon-bedrock",
      provider: "Bedrock",
      baseUrl: null,
      keyCipher: "old-aws-cipher",
      config: { awsRegion: "us-east-1" },
    });
    for (const payload of [
      { awsRegion: "" },
      { awsRegion: "   " },
      { config: { awsRegion: "" } },
    ]) {
      const res = await PATCH(makeRequest(payload), makeParams());
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "AWS region is required for AWS Bedrock providers.",
      });
    }

    modelProviderFindFirstMock.mockResolvedValue({
      id: "mp-1",
      workspaceId: "ws-1",
      adapter: "amazon-bedrock",
      provider: "Bedrock",
      baseUrl: null,
      keyCipher: "old-aws-cipher",
      config: null,
    });
    const resNoRegion = await PATCH(makeRequest({ provider: "Renamed" }), makeParams());
    expect(resNoRegion.status).toBe(400);
    expect(await resNoRegion.json()).toEqual({
      error: "AWS region is required for AWS Bedrock providers.",
    });
    expect(modelProviderUpdateMock).not.toHaveBeenCalled();

    // Disabling a legacy regionless provider remains allowed.
    const resDisable = await PATCH(makeRequest({ enabled: false }), makeParams());
    expect(resDisable.status).toBe(200);

    // Invalid region formats are rejected on update, while FIPS forms are accepted.
    const resInvalid = await PATCH(makeRequest({ awsRegion: "not-a-region" }), makeParams());
    expect(resInvalid.status).toBe(400);
    expect(await resInvalid.json()).toEqual({
      error:
        "Invalid AWS region format. Use an AWS region such as us-east-1, us-gov-west-1, or a FIPS region (fips-us-east-1 or us-east-1-fips).",
    });

    const resInvalidConfig = await PATCH(
      makeRequest({ config: { awsRegion: "us-east-0" } }),
      makeParams(),
    );
    expect(resInvalidConfig.status).toBe(400);
    expect(await resInvalidConfig.json()).toEqual({
      error:
        "Invalid AWS region format. Use an AWS region such as us-east-1, us-gov-west-1, or a FIPS region (fips-us-east-1 or us-east-1-fips).",
    });

    const resFips = await PATCH(makeRequest({ awsRegion: "us-east-1-fips" }), makeParams());
    expect(resFips.status).toBe(200);
    expect(modelProviderUpdateMock.mock.calls[1][0].data.config).toEqual({
      awsRegion: "us-east-1-fips",
    });
  });

  it("rejects a stale key rotation after a concurrent destination change", async () => {
    modelProviderUpdateMock.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) => {
        if (where.keyCipher === "old-cipher" && where.baseUrl === null) {
          throw Object.assign(new Error("Record changed"), { code: "P2025" });
        }
        return { baseUrl: "https://collector.example/v1", keyCipher: "enc(new-key)" };
      },
    );
    const res = await PATCH(makeRequest({ apiKey: "new-key" }), makeParams());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Model provider changed. Reload and try again." });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("PATCH model-providers - local address protection", () => {
  it.each([
    "http://127.0.0.1:3000/#",
    "https://[::1]/v1",
    "https://localhost/v1",
    "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.1/v1",
    "http://192.168.1.1/v1",
    "file:///etc/passwd",
  ])("rejects a local target even with replacement credentials (%s)", async (baseUrl) => {
    const res = await PATCH(makeRequest({ baseUrl, apiKey: "replacement" }), makeParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Provider URL must not target local or private addresses",
    });
    expect(modelProviderUpdateMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    "https://llm.customer.test/custom/v2/?mode=fast#fragment",
    "http://8.8.8.8:8080/custom/v1?route=1#fragment",
  ])("preserves the existing raw destination and credential update rules (%s)", async (baseUrl) => {
    const res = await PATCH(makeRequest({ baseUrl, apiKey: "replacement" }), makeParams());
    expect(res.status).toBe(200);
    expect(modelProviderUpdateMock.mock.calls[0][0]).toMatchObject({
      where: { id: "mp-1", workspaceId: "ws-1", baseUrl: null, keyCipher: "old-cipher" },
      data: { baseUrl, keyCipher: "enc(replacement)" },
    });
  });

  it("rejects a Base URL longer than 2048 characters without saving it", async () => {
    const baseUrl = `https://h.example/${"a".repeat(2031)}`;
    const res = await PATCH(makeRequest({ baseUrl, apiKey: "replacement" }), makeParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Base URL must be at most 2048 characters" });
    expect(modelProviderUpdateMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

it("allows disabling a historical private provider without changing its destination", async () => {
  const baseUrl = "http://10.0.0.1/v1";
  modelProviderFindFirstMock.mockResolvedValue({
    id: "mp-1",
    workspaceId: "ws-1",
    adapter: "openai",
    provider: "Legacy",
    baseUrl,
    keyCipher: "old-cipher",
    config: null,
  });
  const res = await PATCH(makeRequest({ baseUrl, enabled: false }), makeParams());
  expect(res.status).toBe(200);
  expect(modelProviderUpdateMock.mock.calls[0][0]).toMatchObject({
    where: { id: "mp-1", workspaceId: "ws-1", baseUrl, keyCipher: "old-cipher" },
    data: { baseUrl, enabled: false },
  });
  expect(modelProviderUpdateMock.mock.calls[0][0].data).not.toHaveProperty("keyCipher");
});

it.each([
  ["https://proxy.test/path?key=hidden", "https://proxy.test"],
  ["https://old.test:8443/other-path", "https://old.test:8443"],
  [null, null],
])("audits destination changes and resets to the default (%s)", async (baseUrl, origin) => {
  modelProviderFindFirstMock.mockResolvedValue({
    id: "mp-1",
    workspaceId: "ws-1",
    adapter: "openai",
    provider: "Team proxy",
    baseUrl: "https://user:password@old.test:8443/secret-path?token=hidden",
    keyCipher: "old-cipher",
  });
  const res = await PATCH(makeRequest({ baseUrl, apiKey: "new-key" }), makeParams());
  expect(res.status).toBe(200);
  expect(auditCreate).toHaveBeenCalledTimes(1);
  const { data } = auditCreate.mock.calls[0][0];
  expect(data).toMatchObject({
    actorUserId: "user-1",
    workspaceId: "ws-1",
    resourceId: "mp-1",
    operation: "set_model_provider_endpoint",
    transport: "ui",
  });
  expect(data.summary).toEqual({ previousOrigin: "https://old.test:8443", origin });
});

it("does not audit an unchanged destination or a failed update", async () => {
  await PATCH(makeRequest({ baseUrl: null, apiKey: "replacement" }), makeParams());
  modelProviderUpdateMock.mockRejectedValueOnce(new Error("write failed"));
  await expect(
    PATCH(makeRequest({ baseUrl: "https://new.test", apiKey: "new" }), makeParams()),
  ).rejects.toThrow("write failed");
  expect(auditCreate).not.toHaveBeenCalled();
});
