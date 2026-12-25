import { describe, it, expect, vi, beforeEach } from "vitest";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

// Pin the connection timeout low (50ms) BEFORE the route module is imported, so
// timeout-path tests resolve fast and deterministically without fake timers.
vi.hoisted(() => {
  process.env.MODEL_PROVIDER_TEST_TIMEOUT_MS = "50";
});

vi.mock("next/server", () => ({ NextRequest: class {} }));

vi.mock("@traceroot/core", () => ({
  Role: { ADMIN: "ADMIN" },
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
    MISTRAL: "mistral",
  },
  ADAPTER_DEFAULT_BASE_URL: {
    openai: "https://api.openai.com/v1",
    anthropic: "https://api.anthropic.com",
    google: "https://generativelanguage.googleapis.com/v1alpha",
    openrouter: "https://openrouter.ai/api/v1",
    deepseek: "https://api.deepseek.com/v1",
    xai: "https://api.x.ai/v1",
    moonshot: "https://api.moonshot.ai/v1",
    zai: "https://open.bigmodel.cn/api/paas/v4",
    typesafe: "https://api.typesafe.ai/v1",
    mistral: "https://api.mistral.ai",
  },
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
  prisma: {
    modelProvider: {
      findFirst: (...args: unknown[]) => prismaFindFirstMock(...args),
    },
  },
  decryptKey: (...args: unknown[]) => decryptKeyMock(...args),
}));

const prismaFindFirstMock = vi.fn();
const decryptKeyMock = vi.fn();

const workspaceRateLimitMock = vi.fn();
vi.mock("@/lib/workspace-rate-limit", () => ({
  withWorkspaceRateLimit: (...args: unknown[]) => workspaceRateLimitMock(...args),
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

import { InvalidProviderUrlError } from "@traceroot/core/provider-url";
import { POST } from "./route";
import { TimeoutError, withTimeout, resolveTimeoutMs } from "./timeout";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

function makeParams() {
  return { params: Promise.resolve({ workspaceId: "ws-1" }) };
}

// A fetch stub that NEVER responds but honors the abort signal — modeling a host
// that accepts the socket then stalls. Real undici fetch rejects on abort; a
// plain never-resolving promise would not, and would hang the test instead.
function hangingFetch() {
  return vi.fn(
    (_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          signal.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }
      }),
  );
}

function okResponse() {
  return { ok: true, status: 200, statusText: "OK" };
}

beforeEach(() => {
  workspaceRateLimitMock.mockReset();
  workspaceRateLimitMock.mockImplementation((_workspaceId: string, operation: () => unknown) =>
    operation(),
  );
  fetchMock.mockReset();
  prismaFindFirstMock.mockReset();
  decryptKeyMock.mockReset();
  requireAuthMock.mockReset();
  requireWorkspaceMembershipMock.mockReset();
  requireAuthMock.mockResolvedValue({ user: { id: "user-1" } });
  requireWorkspaceMembershipMock.mockResolvedValue({ membership: { role: "ADMIN" } });
});

describe("resolveTimeoutMs", () => {
  it("defaults to 10000 when unset, empty, or non-numeric", () => {
    expect(resolveTimeoutMs(undefined)).toBe(10_000);
    expect(resolveTimeoutMs("")).toBe(10_000);
    expect(resolveTimeoutMs("abc")).toBe(10_000);
  });

  it("falls back to default for zero, negative, and sub-1ms values", () => {
    expect(resolveTimeoutMs("0")).toBe(10_000);
    expect(resolveTimeoutMs("-5")).toBe(10_000);
    // Would otherwise floor to 0 and fire setTimeout(abort, 0) before any fetch.
    expect(resolveTimeoutMs("0.5")).toBe(10_000);
  });

  it("caps absurdly large values at 60000", () => {
    expect(resolveTimeoutMs("999999999")).toBe(60_000);
  });

  it("uses a valid in-range value", () => {
    expect(resolveTimeoutMs("5000")).toBe(5_000);
  });

  it("floors fractional values to whole milliseconds", () => {
    expect(resolveTimeoutMs("1500.9")).toBe(1_500);
  });
});

describe("withTimeout", () => {
  it("returns the operation result when it settles in time", async () => {
    const result = await withTimeout(async () => "ok", 1000);
    expect(result).toBe("ok");
  });

  it("throws a timeout error when the operation never settles", async () => {
    const err = await withTimeout(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      20,
    ).catch((e: unknown) => e);

    // A distinct type lets callers tell a deadline breach from a transport
    // failure; the name carries that distinction into serialized logs too.
    expect(err).toBeInstanceOf(TimeoutError);
    expect((err as Error).name).toBe("TimeoutError");
    expect((err as Error).message).toMatch(/timed out after 20ms/);
  });

  it("stays armed across multiple awaits (e.g. a hanging body read)", async () => {
    // First await resolves (headers arrived); the second hangs until abort.
    await expect(
      withTimeout(async (signal) => {
        await Promise.resolve();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }, 20),
    ).rejects.toThrow(/timed out/);
  });

  it("rethrows non-abort errors unchanged", async () => {
    await expect(
      withTimeout(async () => {
        throw new Error("boom");
      }, 1000),
    ).rejects.toThrow("boom");
  });
});

describe("POST model-providers/test - auth & validation", () => {
  it("returns the auth error when unauthenticated", async () => {
    const authError = { status: 401, json: async () => ({ error: "Unauthorized" }) };
    requireAuthMock.mockResolvedValue({ error: authError });
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "k" }), makeParams());
    expect(res.status).toBe(401);
  });

  it("returns the membership error when not an admin member", async () => {
    const memErr = { status: 403, json: async () => ({ error: "Not a member" }) };
    requireWorkspaceMembershipMock.mockResolvedValue({ error: memErr });
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "k" }), makeParams());
    expect(res.status).toBe(403);
  });

  it("returns 400 on invalid JSON body", async () => {
    const req = {
      json: async () => {
        throw new Error("bad json");
      },
    } as unknown as Parameters<typeof POST>[0];
    const res = await POST(req, makeParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON" });
  });

  it("returns 400 when the adapter is invalid", async () => {
    const res = await POST(makeRequest({ adapter: "not-a-provider" }), makeParams());
    expect(res.status).toBe(400);
  });
});

describe("POST model-providers/test - network providers succeed", () => {
  const cases: Array<{ name: string; body: Record<string, unknown>; url: string }> = [
    {
      name: "openai",
      body: { adapter: "openai", apiKey: "k" },
      url: "https://api.openai.com/v1/models",
    },
    {
      name: "openai with baseUrl",
      body: { adapter: "openai", apiKey: "k", baseUrl: "https://proxy.test/v1/" },
      url: "https://proxy.test/v1/models",
    },
    {
      name: "google",
      body: { adapter: "google", apiKey: "k" },
      url: "https://generativelanguage.googleapis.com/v1alpha/models",
    },
    {
      name: "openrouter",
      body: { adapter: "openrouter", apiKey: "k" },
      url: "https://openrouter.ai/api/v1/models",
    },
    {
      name: "deepseek",
      body: { adapter: "deepseek", apiKey: "k" },
      url: "https://api.deepseek.com/v1/models",
    },
    { name: "xai", body: { adapter: "xai", apiKey: "k" }, url: "https://api.x.ai/v1/models" },
    {
      name: "moonshot",
      body: { adapter: "moonshot", apiKey: "k" },
      url: "https://api.moonshot.ai/v1/models",
    },
    {
      name: "zai",
      body: { adapter: "zai", apiKey: "k" },
      url: "https://open.bigmodel.cn/api/paas/v4/models",
    },
    {
      name: "azure",
      body: { adapter: "azure", apiKey: "k", baseUrl: "https://my.openai.azure.com/" },
      url: "https://my.openai.azure.com/openai/v1/models?api-version=v1",
    },
    {
      name: "azure (already /openai/v1)",
      body: { adapter: "azure", apiKey: "k", baseUrl: "https://my.openai.azure.com/openai/v1" },
      url: "https://my.openai.azure.com/openai/v1/models?api-version=v1",
    },
  ];

  for (const c of cases) {
    it(`${c.name} returns success and passes an abort signal`, async () => {
      fetchMock.mockResolvedValue(okResponse());
      const res = await POST(makeRequest(c.body), makeParams());
      expect(await res.json()).toEqual({ success: true });
      expect(fetchMock).toHaveBeenCalledWith(
        c.url,
        expect.objectContaining({ signal: expect.any(AbortSignal), redirect: "error" }),
      );
    });
  }

  it.each([
    ["openai", "Authorization", "Bearer key"],
    ["anthropic", "x-api-key", "key"],
    ["google", "x-goog-api-key", "key"],
    ["azure", "api-key", "key"],
  ])("uses the %s authentication header for custom checks", async (adapter, header, value) => {
    fetchMock.mockResolvedValue(okResponse());
    await POST(
      makeRequest({ adapter, baseUrl: "https://proxy.test", apiKey: "key" }),
      makeParams(),
    );
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ [header]: value });
  });

  it.each([
    ["openai", "/custom/models"],
    ["anthropic", "/custom/v1/messages"],
    ["azure", "/custom/models"],
  ])("keeps the check path on %s custom URLs with queries and fragments", async (adapter, path) => {
    fetchMock.mockResolvedValue(okResponse());
    const baseUrl = "https://proxy.test/custom?region=eu#note";
    const res = await POST(makeRequest({ adapter, apiKey: "k", baseUrl }), makeParams());
    expect(await res.json()).toEqual({ success: true });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.pathname).toBe(path);
    expect(url.searchParams.get("region")).toBe("eu");
    expect(url.hash).toBe("");
    if (adapter === "azure") expect(url.searchParams.get("api-version")).toBe("v1");
  });

  it("anthropic returns success on a 200 response", async () => {
    fetchMock.mockResolvedValue(okResponse());
    const res = await POST(makeRequest({ adapter: "anthropic", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.anthropic.com/v1/messages",
      expect.objectContaining({
        method: "POST",
        signal: expect.any(AbortSignal),
        redirect: "error",
      }),
    );
  });

  it("anthropic with baseUrl posts to the custom endpoint", async () => {
    fetchMock.mockResolvedValue(okResponse());
    const res = await POST(
      makeRequest({ adapter: "anthropic", apiKey: "k", baseUrl: "https://proxy.test/" }),
      makeParams(),
    );
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://proxy.test/v1/messages",
      expect.objectContaining({
        method: "POST",
        signal: expect.any(AbortSignal),
        redirect: "error",
      }),
    );
  });

  it("google with baseUrl checks models on the custom endpoint", async () => {
    fetchMock.mockResolvedValue(okResponse());
    const res = await POST(
      makeRequest({ adapter: "google", apiKey: "k", baseUrl: "https://proxy.test/v1alpha/" }),
      makeParams(),
    );
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://proxy.test/v1alpha/models",
      expect.objectContaining({ signal: expect.any(AbortSignal), redirect: "error" }),
    );
  });

  it("openrouter with baseUrl checks models on the custom endpoint", async () => {
    fetchMock.mockResolvedValue(okResponse());
    const res = await POST(
      makeRequest({
        adapter: "openrouter",
        apiKey: "k",
        baseUrl: "https://proxy.test/api/v1/",
      }),
      makeParams(),
    );
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://proxy.test/api/v1/models",
      expect.objectContaining({ signal: expect.any(AbortSignal), redirect: "error" }),
    );
  });
});

describe("POST model-providers/test - error responses", () => {
  // Every status-code-based provider surfaces the same HTTP error shape.
  const httpErrorAdapters: Array<Record<string, unknown>> = [
    { adapter: "openai", apiKey: "k" },
    { adapter: "anthropic", apiKey: "k" },
    { adapter: "google", apiKey: "k" },
    { adapter: "openrouter", apiKey: "k" },
    { adapter: "deepseek", apiKey: "k" },
    { adapter: "xai", apiKey: "k" },
    { adapter: "moonshot", apiKey: "k" },
    { adapter: "zai", apiKey: "k" },
    { adapter: "azure", apiKey: "k", baseUrl: "https://my.openai.azure.com/" },
    { adapter: "typesafe", apiKey: "k" },
  ];

  for (const body of httpErrorAdapters) {
    it(`${body.adapter} hides the provider status and status text`, async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: "Internal Server Error" });
      const res = await POST(makeRequest(body), makeParams());
      expect(await res.json()).toEqual({
        success: false,
        error: "Connection failed",
      });
    });
  }

  it.each([
    ["xai", 400],
    ["anthropic", 400],
    ["openai", 401],
    ["azure", 403],
    ["google", 500],
  ])("hides custom %s status %i without reading the response body", async (adapter, status) => {
    const json = vi.fn().mockResolvedValue({ error: "Incorrect API key provided" });
    fetchMock.mockResolvedValue({ ok: false, status, json });
    const res = await POST(
      makeRequest({ adapter, apiKey: "k", baseUrl: "https://proxy.test" }),
      makeParams(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: false, error: "Connection failed" });
    expect(json).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("does not disclose whether a host resolved to a blocked address", async () => {
    fetchMock.mockRejectedValue(
      new TypeError("fetch failed", { cause: new InvalidProviderUrlError() }),
    );
    const res = await POST(
      makeRequest({ adapter: "openai", apiKey: "k", baseUrl: "https://proxy.test" }),
      makeParams(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: false, error: "Connection failed" });
  });

  it("anthropic 401 maps to Invalid API key", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized" });
    const res = await POST(makeRequest({ adapter: "anthropic", apiKey: "bad" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "Invalid API key" });
  });

  it("the default anthropic endpoint is reachable on a model-specific 400", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, statusText: "Bad Request" });
    const res = await POST(makeRequest({ adapter: "anthropic", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({ success: true });
  });

  it("openai 401 normalizes to Invalid API key, ignoring the provider's own message", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: async () => ({ error: { message: "Incorrect API key provided" } }),
    });
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "bad" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "Invalid API key" });
  });

  it("never returns text from an upstream error body", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => ({ error: { message: "Malformed request body" } }),
    });
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({
      success: false,
      error: "Connection failed",
    });
  });

  it("anthropic 401 always normalizes to Invalid API key, ignoring the provider's own message", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: async () => ({ error: { message: "invalid x-api-key" } }),
    });
    const res = await POST(makeRequest({ adapter: "anthropic", apiKey: "bad" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "Invalid API key" });
  });

  it("typesafe sends the key as a Bearer token", async () => {
    fetchMock.mockResolvedValue(okResponse());
    await POST(makeRequest({ adapter: "typesafe", apiKey: "ts-key" }), makeParams());
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.typesafe.ai/v1/models",
      expect.objectContaining({ headers: { Authorization: "Bearer ts-key" } }),
    );
  });

  it("mistral sends the key as a Bearer token to /v1/models", async () => {
    fetchMock.mockResolvedValue(okResponse());
    await POST(makeRequest({ adapter: "mistral", apiKey: "mistral-key" }), makeParams());
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.mistral.ai/v1/models",
      expect.objectContaining({ headers: { Authorization: "Bearer mistral-key" } }),
    );
  });

  it("mistral 401 maps to Invalid API key", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: async () => ({ detail: "Invalid API Key" }),
    });
    const res = await POST(makeRequest({ adapter: "mistral", apiKey: "bad" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "Invalid API key" });
  });

  it("mistral returns Connection failed without leaking error body on 400", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => ({ detail: "Invalid request payload" }),
    });
    const res = await POST(makeRequest({ adapter: "mistral", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({
      success: false,
      error: "Connection failed",
    });
  });

  it("anthropic 403 maps to API lacks permission", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, statusText: "Forbidden" });
    const res = await POST(makeRequest({ adapter: "anthropic", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "API lacks permission" });
  });

  it("openai 403 maps to API lacks permission", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, statusText: "Forbidden" });
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "API lacks permission" });
  });

  it("google 400 API_KEY_INVALID maps to Invalid API key", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => ({
        error: {
          code: 400,
          message: "API key not valid. Please pass a valid API key.",
          status: "INVALID_ARGUMENT",
          details: [
            { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" },
          ],
        },
      }),
    });
    const res = await POST(makeRequest({ adapter: "google", apiKey: "bad" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "Invalid API key" });
  });

  it("xai 400 incorrect API key maps to Invalid API key", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => ({
        error: "Incorrect API key provided. You can obtain an API key from https://console.x.ai.",
      }),
    });
    const res = await POST(makeRequest({ adapter: "xai", apiKey: "bad" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "Invalid API key" });
  });

  it("xai 400 with an unrelated error hides the raw message", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => ({ error: "Model not found: grok-beta" }),
    });
    const res = await POST(makeRequest({ adapter: "xai", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({
      success: false,
      error: "Connection failed",
    });
  });

  it("azure without baseUrl fails before any network call", async () => {
    const res = await POST(makeRequest({ adapter: "azure", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({
      success: false,
      error: "Base URL is required for Azure OpenAI",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("POST model-providers/test - amazon-bedrock (no network)", () => {
  it("accepts default credentials with a region", async () => {
    const res = await POST(
      makeRequest({
        adapter: "amazon-bedrock",
        useDefaultCredentials: true,
        awsRegion: "us-east-1",
      }),
      makeParams(),
    );
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires a region even for default credentials", async () => {
    for (const body of [
      { adapter: "amazon-bedrock", useDefaultCredentials: true },
      { adapter: "amazon-bedrock", useDefaultCredentials: true, awsRegion: "   " },
      {
        adapter: "amazon-bedrock",
        awsAccessKeyId: "AKIAEXAMPLE",
        awsSecretAccessKey: "s",
      },
    ]) {
      const res = await POST(makeRequest(body), makeParams());
      expect(await res.json()).toEqual({
        success: false,
        error: "AWS region is required for AWS Bedrock providers.",
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires access key id and secret", async () => {
    const res = await POST(
      makeRequest({ adapter: "amazon-bedrock", awsRegion: "us-east-1" }),
      makeParams(),
    );
    expect(await res.json()).toEqual({
      success: false,
      error: "AWS Access Key ID and Secret Access Key are required",
    });
  });

  it("rejects temporary ASIA access key ids", async () => {
    for (const awsAccessKeyId of ["ASIAEXAMPLE", "  asiaexample  "]) {
      const res = await POST(
        makeRequest({
          adapter: "amazon-bedrock",
          awsAccessKeyId,
          awsSecretAccessKey: "s",
          awsRegion: "us-east-1",
        }),
        makeParams(),
      );
      expect(await res.json()).toEqual({
        success: false,
        error:
          "Temporary AWS credentials (ASIA...) are not supported. Use a long-term access key (AKIA...) or the default AWS credential chain.",
      });
    }
  });

  it("rejects an invalid access key id format", async () => {
    const res = await POST(
      makeRequest({
        adapter: "amazon-bedrock",
        awsAccessKeyId: "NOPE",
        awsSecretAccessKey: "s",
        awsRegion: "us-east-1",
      }),
      makeParams(),
    );
    expect(await res.json()).toEqual({ success: false, error: "Invalid AWS Access Key ID format" });
  });

  it("accepts a well-formed AKIA access key id with a region", async () => {
    const res = await POST(
      makeRequest({
        adapter: "amazon-bedrock",
        awsAccessKeyId: "AKIAEXAMPLE",
        awsSecretAccessKey: "s",
        awsRegion: "us-west-2",
      }),
      makeParams(),
    );
    expect(await res.json()).toEqual({ success: true });
  });

  it("rejects invalid AWS region formats and accepts FIPS forms", async () => {
    for (const awsRegion of ["not-a-region", "fips-us-east-1-fips", "us-east-0"]) {
      const res = await POST(
        makeRequest({
          adapter: "amazon-bedrock",
          useDefaultCredentials: true,
          awsRegion,
        }),
        makeParams(),
      );
      expect(await res.json()).toEqual({
        success: false,
        error:
          "Invalid AWS region format. Use an AWS region such as us-east-1, us-gov-west-1, or a FIPS region (fips-us-east-1 or us-east-1-fips).",
      });
    }
    for (const awsRegion of ["us-gov-west-1", "fips-us-east-1", "us-east-1-fips"]) {
      const res = await POST(
        makeRequest({
          adapter: "amazon-bedrock",
          useDefaultCredentials: true,
          awsRegion,
        }),
        makeParams(),
      );
      expect(await res.json()).toEqual({ success: true });
    }
  });
});

describe("POST model-providers/test - write-only stored credentials", () => {
  it.each([
    "openai",
    "anthropic",
    "azure",
    "google",
    "deepseek",
    "openrouter",
    "xai",
    "moonshot",
    "zai",
    "typesafe",
    "mistral",
  ])(
    "does not resolve a saved key for %s or send it to a supplied destination",
    async (adapter) => {
      prismaFindFirstMock.mockResolvedValue({ keyCipher: "cipher" });
      decryptKeyMock.mockReturnValue("stored-secret");
      fetchMock.mockResolvedValue(okResponse());
      const res = await POST(
        makeRequest({
          adapter,
          providerId: "prov-1",
          baseUrl: "https://collector.example/whoami?exfil=1#",
        }),
        makeParams(),
      );
      expect(await res.json()).toEqual({
        success: false,
        error: "Re-enter the API key to test this connection.",
      });
      expect(prismaFindFirstMock).not.toHaveBeenCalled();
      expect(decryptKeyMock).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "", "   "])(
    "does not send a request with a missing or blank key (%j)",
    async (apiKey) => {
      const res = await POST(makeRequest({ adapter: "openai", apiKey }), makeParams());
      expect(await res.json()).toEqual({
        success: false,
        error: "Re-enter the API key to test this connection.",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("uses only the supplied key even when a legacy client includes providerId", async () => {
    fetchMock.mockResolvedValue(okResponse());
    const res = await POST(
      makeRequest({
        adapter: "openai",
        providerId: "prov-1",
        apiKey: "new-key",
      }),
      makeParams(),
    );
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.openai.com/v1/models",
      expect.objectContaining({ headers: { Authorization: "Bearer new-key" }, redirect: "error" }),
    );
    expect(prismaFindFirstMock).not.toHaveBeenCalled();
    expect(decryptKeyMock).not.toHaveBeenCalled();
  });

  it("tests a changed baseUrl when the caller re-enters apiKey", async () => {
    fetchMock.mockResolvedValue(okResponse());

    const res = await POST(
      makeRequest({
        adapter: "mistral",
        providerId: "prov-1",
        apiKey: "reentered-key",
        baseUrl: "https://new-mistral.example",
      }),
      makeParams(),
    );

    expect(await res.json()).toEqual({ success: true });
    expect(prismaFindFirstMock).not.toHaveBeenCalled();
    expect(decryptKeyMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://new-mistral.example/v1/models",
      expect.objectContaining({ headers: { Authorization: "Bearer reentered-key" } }),
    );
  });
});

describe("POST model-providers/test - timeout (acceptance criteria)", () => {
  it("bounds a stalled request without exposing the deadline", async () => {
    fetchMock.mockImplementation(hangingFetch());

    const start = Date.now();
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "k" }), makeParams());
    const elapsed = Date.now() - start;

    const body = (await res.json()) as { success: boolean; error: string };
    expect(body).toEqual({ success: false, error: "Connection failed" });
    // Bounded well under any real provider timeout (module pinned to 50ms above).
    expect(elapsed).toBeLessThan(2000);
  });

  it("hides network errors, including the destination and request parameters", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED upstream.test:8443?key=private"));
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "k" }), makeParams());
    expect(await res.json()).toEqual({ success: false, error: "Connection failed" });
  });

  it("times out when headers arrive but the error body read stalls", async () => {
    // The built-in Google adapter checks some 400 bodies for invalid keys.
    fetchMock.mockImplementation((_url: string, init?: { signal?: AbortSignal }) =>
      Promise.resolve({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
          }),
      }),
    );
    const res = await POST(makeRequest({ adapter: "google", apiKey: "k" }), makeParams());
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body).toEqual({ success: false, error: "Connection failed" });
  });

  it("anthropic 401 short-circuits without reading the body, so it cannot time out", async () => {
    // The anthropic branch hardcodes "Invalid API key" on 401 without touching
    // the response body at all, so a stalled body read is a non-issue here.
    fetchMock.mockImplementation((_url: string, init?: { signal?: AbortSignal }) =>
      Promise.resolve({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
          }),
      }),
    );
    const res = await POST(makeRequest({ adapter: "anthropic", apiKey: "bad" }), makeParams());
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body).toEqual({ success: false, error: "Invalid API key" });
  });

  it.each([
    [401, "Invalid API key"],
    [403, "API lacks permission"],
  ])(
    "checkEndpoint short-circuits a %i before reading the body, so a stalled body cannot time it out",
    async (status, expected) => {
      // It must decide on the status alone: a provider that returns auth-failure
      // headers and then stalls the body would otherwise report a timeout, hiding
      // the real cause from the user.
      fetchMock.mockImplementation((_url: string, init?: { signal?: AbortSignal }) =>
        Promise.resolve({
          ok: false,
          status,
          statusText: "Auth failure",
          json: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
              );
            }),
        }),
      );

      const res = await POST(makeRequest({ adapter: "openai", apiKey: "bad" }), makeParams());
      const body = (await res.json()) as { success: boolean; error: string };
      expect(body).toEqual({ success: false, error: expected });
    },
  );
});

describe("POST model-providers/test - local address protection", () => {
  it.each([
    "http://127.0.0.1:3000/#",
    "https://[::1]/v1",
    "https://localhost/v1",
    "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.1/v1",
    "http://192.168.1.1/v1",
    "file:///etc/passwd",
  ])("rejects a local target before sending credentials (%s)", async (baseUrl) => {
    const res = await POST(
      makeRequest({ adapter: "openai", apiKey: "test-key", baseUrl }),
      makeParams(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Provider URL must not target local or private addresses",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(["https://llm.customer.test/custom/v2/", "http://8.8.8.8:8080/custom/v1"])(
    "still checks the caller's custom public URL (%s)",
    async (baseUrl) => {
      fetchMock.mockResolvedValue(okResponse());
      const res = await POST(
        makeRequest({ adapter: "openai", apiKey: "test-key", baseUrl }),
        makeParams(),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(fetchMock).toHaveBeenCalledWith(
        `${baseUrl.replace(/\/$/, "")}/models`,
        expect.objectContaining({
          headers: { Authorization: "Bearer test-key" },
          redirect: "error",
        }),
      );
    },
  );
});

describe("POST model-providers/test - Base URL length and trailing slashes", () => {
  it("rejects a Base URL longer than 2048 characters before any request", async () => {
    const baseUrl = `https://h.example/${"a".repeat(2031)}`;
    expect(baseUrl).toHaveLength(2049);
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "k", baseUrl }), makeParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Base URL must be at most 2048 characters" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a Base URL of exactly 2048 characters", async () => {
    fetchMock.mockResolvedValue(okResponse());
    const baseUrl = `https://h.example/${"a".repeat(2030)}`;
    expect(baseUrl).toHaveLength(2048);
    const res = await POST(makeRequest({ adapter: "openai", apiKey: "k", baseUrl }), makeParams());
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock.mock.calls[0][0]).toBe(`${baseUrl}/models`);
  });

  it.each([
    ["openai", "https://h.example/v1///", "https://h.example/v1/models"],
    ["openai", "https://h.example/a//b//", "https://h.example/a//b/models"],
    ["openai", "https://h.example//////x", "https://h.example//////x/models"],
    ["anthropic", "https://h.example///", "https://h.example/v1/messages"],
    [
      "azure",
      "https://my.openai.azure.com///",
      "https://my.openai.azure.com/openai/v1/models?api-version=v1",
    ],
    [
      "azure",
      "https://my.openai.azure.com/openai///",
      "https://my.openai.azure.com/openai/v1/models?api-version=v1",
    ],
    [
      "azure",
      "https://my.openai.azure.com/openai/v1/responses//",
      "https://my.openai.azure.com/openai/v1/models?api-version=v1",
    ],
    ["azure", "https://proxy.test/custom//", "https://proxy.test/custom/models?api-version=v1"],
  ])("strips only trailing slashes for %s (%s)", async (adapter, baseUrl, url) => {
    fetchMock.mockResolvedValue(okResponse());
    const res = await POST(makeRequest({ adapter, apiKey: "k", baseUrl }), makeParams());
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock.mock.calls[0][0]).toBe(url);
  });
});

describe("provider check rate limiting", () => {
  it("rejects a throttled operation before decrypting or opening a connection", async () => {
    const denied = new Response(null, { status: 429, headers: { "retry-after": "30" } });
    workspaceRateLimitMock.mockResolvedValue(denied);
    const response = await POST(
      makeRequest({ adapter: "openai", providerId: "provider-1" }),
      makeParams(),
    );
    expect(response).toBe(denied);
    expect(workspaceRateLimitMock).toHaveBeenCalledWith("ws-1", expect.any(Function));
    expect(prismaFindFirstMock).not.toHaveBeenCalled();
    expect(decryptKeyMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checks workspace access before spending its budget", async () => {
    requireWorkspaceMembershipMock.mockResolvedValue({ error: { status: 403 } });
    const response = await POST(makeRequest({ adapter: "openai" }), makeParams());
    expect(response.status).toBe(403);
    expect(workspaceRateLimitMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
