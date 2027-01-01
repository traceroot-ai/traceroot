import { runWithEndpointContext } from "@better-auth/core/context";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withTokenDatabaseOutageAdapter } from "@/lib/oauth/database-outage";

const captureMock = vi.hoisted(() => vi.fn());
const adapterState = vi.hoisted(() => ({
  findOneError: null as unknown,
}));

vi.mock("@/lib/oauth/project-selection", () => ({
  clearProjectSelection: vi.fn(),
  readProjectSelection: vi.fn(),
}));

vi.mock("@traceroot/core", () => ({
  prisma: {
    oauthRefreshToken: {
      findUnique: async () => null,
    },
  },
}));

vi.mock("@traceroot/core/oauth-scopes", () => ({
  MCP_OAUTH_SCOPES: ["mcp:read", "offline_access"],
}));

vi.mock("@/lib/posthog-server", () => ({
  captureServerEvent: (...args: unknown[]) => captureMock(...args),
}));

vi.mock("@/lib/support/session", () => ({
  impersonationContext: vi.fn(),
}));

const baseURL = "http://localhost:3000";
const RESOURCE = "https://mcp.example.com/mcp";

function createTestAuth() {
  const tables: Record<string, Record<string, unknown>[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
    jwks: [],
    oauthClient: [],
    oauthClientResource: [],
    oauthResource: [],
    oauthAccessToken: [],
    oauthRefreshToken: [],
    oauthConsent: [],
    oauthClientAssertion: [],
  };

  const baseFactory = memoryAdapter(tables);

  return betterAuth({
    baseURL,
    secret: "local-test-secret-012345678901234567890123",
    database: withTokenDatabaseOutageAdapter((options) => {
      const adapter = baseFactory(options);
      return {
        ...adapter,
        async findOne(data) {
          if (adapterState.findOneError) throw adapterState.findOneError;
          return adapter.findOne(data);
        },
      };
    }),
    emailAndPassword: { enabled: true },
    plugins: [jwt({ jwks: { keyPairConfig: { alg: "EdDSA" } } }), ...mcpOAuthPlugins(RESOURCE)],
  });
}

const { mcpOAuthPlugins } = await import("@/lib/oauth/plugins");
const realAuth = createTestAuth();

vi.mock("@/lib/auth", async () => {
  return {
    get auth() {
      return realAuth;
    },
  };
});

const { POST } = await import("./route");

function tokenRequest(form: Record<string, string>) {
  return new NextRequest(`${baseURL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      origin: baseURL,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(form).toString(),
  });
}

describe("POST /api/auth/oauth2/token through real Better Auth handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adapterState.findOneError = null;
  });

  it("returns 503 temporarily_unavailable when adapter.findOne fails with a DB outage inside Better Auth", async () => {
    adapterState.findOneError = Object.assign(new Error("Can't reach database server"), {
      code: "P1001",
    });

    const response = await POST(
      tokenRequest({
        grant_type: "refresh_token",
        client_id: "client-1",
        refresh_token: "rt-123",
      }),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "temporarily_unavailable",
      error_description: "Database temporarily unavailable. Please retry.",
    });
    expect(captureMock).toHaveBeenCalledWith(
      "oauth-token-endpoint",
      "oauth_token_refused",
      expect.objectContaining({
        grant_type: "refresh_token",
        client_id: "client-1",
        status: 503,
        error: "temporarily_unavailable",
      }),
    );
  });

  it("returns 503 temporarily_unavailable when an ECONNREFUSED outage is wrapped in cause", async () => {
    adapterState.findOneError = new Error("query failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });

    const response = await POST(
      tokenRequest({
        grant_type: "authorization_code",
        client_id: "client-1",
        code: "code-123",
        code_verifier: "verifier-123",
      }),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "temporarily_unavailable",
      error_description: "Database temporarily unavailable. Please retry.",
    });
  });

  it("classifies DB outages inside adapter.transaction callbacks during /oauth2/token", async () => {
    const wrapped = withTokenDatabaseOutageAdapter(
      () =>
        ({
          id: "mock",
          async transaction(cb: (trx: DBAdapter) => Promise<unknown>) {
            return cb({
              id: "mock-tx",
              async findOne() {
                throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
              },
            } as unknown as DBAdapter);
          },
        }) as unknown as DBAdapter,
    )({} as never);

    await expect(
      runWithEndpointContext({ path: "/oauth2/token" } as never, () =>
        wrapped.transaction(async (trx) => trx.findOne({ model: "session", where: [] })),
      ),
    ).rejects.toMatchObject({
      name: "APIError",
      statusCode: 503,
      body: {
        error: "temporarily_unavailable",
        error_description: "Database temporarily unavailable. Please retry.",
      },
    });
  });

  it("does not mask non-outage DB errors on /oauth2/token as 503", async () => {
    adapterState.findOneError = Object.assign(new Error("Authentication failed"), {
      name: "PrismaClientInitializationError",
      errorCode: "P1000",
    });

    const response = await POST(
      tokenRequest({
        grant_type: "refresh_token",
        client_id: "client-1",
        refresh_token: "rt-123",
      }),
    );

    expect(response.status).toBe(500);
  });

  it("does not convert DB outages on non-token endpoints to /oauth2/token 503", async () => {
    adapterState.findOneError = Object.assign(new Error("Can't reach database server"), {
      code: "P1001",
    });

    const response = await POST(
      new NextRequest(`${baseURL}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "user@example.com",
          password: "password123",
        }),
      }),
    );

    expect(response.status).toBe(500);
  });
});
