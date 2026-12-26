import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins";

// The project picker parks its choice in the database; here it is a fixed pick.
const readMock = vi.fn();
vi.mock("@/lib/oauth/project-selection", () => ({
  clearProjectSelection: vi.fn(),
  readProjectSelection: (...args: unknown[]) => readMock(...args),
}));

// The reuse log reads the refresh token rows the provider wrote.
vi.mock("@traceroot/core", () => ({
  prisma: {
    oauthRefreshToken: {
      findUnique: async ({ where }: { where: { token: string } }) =>
        tables.oauthRefreshToken.find((row) => row.token === where.token) ?? null,
    },
  },
}));

// The token log records each answer as an analytics event.
const captureMock = vi.fn();
vi.mock("@/lib/posthog-server", () => ({
  captureServerEvent: (...args: unknown[]) => captureMock(...args),
}));

import { mcpOAuthPlugins } from "./plugins";

// Real better-auth handlers with the plugins auth.ts installs, on an
// in-memory database: registration, authorization, token and refresh behave as
// they do in production, without a server or a network.

const baseURL = "http://localhost:3000";
const RESOURCE = "https://mcp.example.com/mcp";
const SCOPE = "mcp:read offline_access";

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;

function testAuth() {
  tables = {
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
  return betterAuth({
    baseURL,
    secret: "local-test-secret-012345678901234567890123",
    database: memoryAdapter(tables),
    emailAndPassword: { enabled: true },
    plugins: [jwt({ jwks: { keyPairConfig: { alg: "EdDSA" } } }), ...mcpOAuthPlugins(RESOURCE)],
  });
}

// The claims of a JWT access token; an opaque token has none and fails here.
function decodeJwt(token: string): Record<string, unknown> {
  const parts = token.split(".");
  expect(parts).toHaveLength(3);
  return JSON.parse(Buffer.from(parts[1], "base64url").toString()) as Record<string, unknown>;
}

type Auth = ReturnType<typeof testAuth>;
let auth: Auth;

function call(
  path: string,
  init: { body?: unknown; form?: Record<string, string>; cookie?: string },
) {
  const headers: Record<string, string> = { origin: baseURL };
  if (init.cookie) headers.cookie = init.cookie;
  let body: string | undefined;
  if (init.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(init.form).toString();
  } else if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  return auth.handler(
    new Request(`${baseURL}/api/auth${path}`, { method: body ? "POST" : "GET", headers, body }),
  );
}

function register(body: Record<string, unknown>) {
  return call("/oauth2/register", { body });
}

async function signUp(): Promise<string> {
  const response = await call("/sign-up/email", {
    body: { email: "dev@example.com", password: "password-12345", name: "Dev" },
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

const REDIRECT_URI = "http://127.0.0.1:7777/callback";

async function registerClient(): Promise<string> {
  const response = await register({
    client_name: "Test assistant",
    redirect_uris: [REDIRECT_URI],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: SCOPE,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

// Runs an authorization through the picker and returns the consent page it
// lands on. A parameter given as undefined is left out of the request.
async function toConsentPage(
  clientId: string,
  cookie: string,
  challenge: string,
  extra: Record<string, string | undefined> = {},
) {
  const params = new URLSearchParams(
    Object.entries({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: SCOPE,
      state: "s1",
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...extra,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const first = await call(`/oauth2/authorize?${params}`, { cookie });
  const picker = new URL(first.headers.get("location") ?? "", baseURL);
  expect(picker.pathname).toBe("/oauth/select-project");

  readMock.mockResolvedValue("p1");
  const continued = await call("/oauth2/continue", {
    cookie,
    body: { postLogin: true, oauth_query: picker.search.slice(1) },
  });
  const consentPage = new URL(((await continued.json()) as { url: string }).url, baseURL);
  expect(consentPage.pathname).toBe("/oauth/consent");
  return consentPage;
}

// Runs an authorization through the picker and consent and returns the code.
// `consent.scope` is what the consent page sends with Allow.
async function authorize(
  clientId: string,
  cookie: string,
  challenge: string,
  extra: Record<string, string | undefined> = {},
  consent: { scope?: string } = {},
) {
  const consentPage = await toConsentPage(clientId, cookie, challenge, extra);
  // The consent page always names what Allow grants; by default, what it shows.
  const scope = consent.scope ?? consentPage.searchParams.get("scope") ?? "";
  const consented = await call("/oauth2/consent", {
    cookie,
    body: { accept: true, scope, oauth_query: consentPage.search.slice(1) },
  });
  const callback = new URL(((await consented.json()) as { url: string }).url);
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();
  return code as string;
}

type TokenResponse = { access_token: string; refresh_token: string; expires_in: number };

async function token(form: Record<string, string>) {
  const response = await call("/oauth2/token", { form });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function connect(
  extra: {
    authorize?: Record<string, string | undefined>;
    consent?: { scope?: string };
    token?: Record<string, string>;
  } = {},
) {
  const cookie = await signUp();
  const clientId = await registerClient();
  const { verifier, challenge } = pkce();
  const code = await authorize(clientId, cookie, challenge, extra.authorize, extra.consent);
  const exchanged = await token({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    ...extra.token,
  });
  return { clientId, exchanged, cookie };
}

/** Connects `clientId` again for the same user and returns the new access token. */
async function reconnect(clientId: string, cookie: string) {
  const { verifier, challenge } = pkce();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: "s2",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const first = await call(`/oauth2/authorize?${params}`, { cookie });
  const picker = new URL(first.headers.get("location") ?? "", baseURL);
  readMock.mockResolvedValue("p1");
  const continued = await call("/oauth2/continue", {
    cookie,
    body: { postLogin: true, oauth_query: picker.search.slice(1) },
  });
  let next = new URL(((await continued.json()) as { url: string }).url, baseURL);
  // With a live consent for this project the provider skips the consent screen.
  if (next.pathname === "/oauth/consent") {
    const consented = await call("/oauth2/consent", {
      cookie,
      body: { accept: true, oauth_query: next.search.slice(1) },
    });
    next = new URL(((await consented.json()) as { url: string }).url);
  }
  const code = next.searchParams.get("code") as string;
  expect(code).toBeTruthy();
  const exchanged = await token({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
  });
  expect(exchanged.status).toBe(200);
  return (exchanged.body as TokenResponse).access_token;
}

/**
 * The grant check's rule (oauth-grant-access): a consent created by the second
 * after the token's `iat` and, when the consent includes refresh tokens, a
 * refresh row of the same age or older.
 */
function grantAccepts(accessToken: string, clientId: string): boolean {
  const iat = decodeJwt(accessToken).iat as number;
  const asOld = (row: Row) =>
    row.clientId === clientId && (row.createdAt as Date).getTime() <= (iat + 1) * 1000;
  const consent = tables.oauthConsent.find(asOld);
  if (!consent) return false;
  return (
    !(consent.scopes as string[]).includes("offline_access") || tables.oauthRefreshToken.some(asOld)
  );
}

beforeEach(() => {
  // Only Date is faked, so the refresh reuse window can be stepped over.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
  readMock.mockReset();
  auth = testAuth();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("dynamic client registration", () => {
  const base = {
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };

  it("registers the Gemini CLI, which sends a localhost callback and no application_type", async () => {
    const response = await register({
      client_name: "Gemini CLI MCP Client",
      redirect_uris: ["http://localhost:7777/oauth/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ application_type: "native" });
  });

  it.each([
    ["Cursor (custom scheme)", ["cursor://anysphere.cursor-mcp/oauth/callback"]],
    ["Cursor (web)", ["https://www.cursor.com/agents/mcp/oauth/callback"]],
    ["VS Code", ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"]],
    ["IPv6 loopback", ["http://[::1]:5000/callback"]],
    ["Claude", ["https://claude.ai/api/mcp/auth_callback"]],
    ["ChatGPT", ["https://chatgpt.com/connector_platform_oauth_redirect"]],
  ])("registers %s", async (_name, redirect_uris) => {
    const response = await register({ ...base, client_name: _name, redirect_uris });
    expect(response.status).toBe(201);
  });

  it.each([
    ["plain http off loopback", ["http://evil.example/cb"]],
    [
      "plain http off loopback next to a loopback one",
      ["http://localhost:1/cb", "http://evil.example/cb"],
    ],
    ["javascript:", ["javascript:alert(1)"]],
  ])("refuses %s", async (_name, redirect_uris) => {
    const response = await register({ ...base, client_name: _name, redirect_uris });
    expect(response.status).toBe(400);
  });
});

describe("tokens for a request that names no resource", () => {
  it("are JWTs for the MCP server from the code exchange and the refresh", async () => {
    const { clientId, exchanged } = await connect();
    expect(exchanged.status).toBe(200);
    const issued = exchanged.body as TokenResponse;
    expect(decodeJwt(issued.access_token)).toMatchObject({ aud: RESOURCE, project_id: "p1" });

    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    expect(decodeJwt((refreshed.body as TokenResponse).access_token)).toMatchObject({
      aud: RESOURCE,
      project_id: "p1",
    });
  });

  it.each(["GET", "POST"])(
    "carry the MCP server through an authorization sent by %s",
    async (method) => {
      const cookie = await signUp();
      const clientId = await registerClient();
      const form = {
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        scope: SCOPE,
        state: "s1",
        code_challenge: pkce().challenge,
        code_challenge_method: "S256",
      };
      const response =
        method === "GET"
          ? await call(`/oauth2/authorize?${new URLSearchParams(form)}`, { cookie })
          : await call("/oauth2/authorize", { cookie, form });
      const picker = new URL(response.headers.get("location") ?? "", baseURL);
      expect(picker.pathname).toBe("/oauth/select-project");
      expect(picker.searchParams.getAll("resource")).toEqual([RESOURCE]);
    },
  );

  it("are JWTs for the MCP server when only the token request names it", async () => {
    const { exchanged } = await connect({ token: { resource: RESOURCE } });
    expect(exchanged.status).toBe(200);
    expect(decodeJwt((exchanged.body as TokenResponse).access_token).aud).toBe(RESOURCE);
  });

  it("still refuses a token request for a different resource", async () => {
    const { exchanged } = await connect({ token: { resource: "https://other.example.com/mcp" } });
    expect(exchanged.status).toBe(400);
  });

  it("still refuses an authorization for a different resource", async () => {
    const cookie = await signUp();
    const clientId = await registerClient();
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: SCOPE,
      state: "s1",
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      resource: "https://other.example.com/mcp",
    });
    const response = await call(`/oauth2/authorize?${params}`, { cookie });
    const location = new URL(response.headers.get("location") ?? "", baseURL);
    expect(location.pathname).not.toBe("/oauth/select-project");
    expect(location.searchParams.get("error")).toBe("invalid_target");
  });
});

describe("a rotated refresh token", () => {
  async function rotateOnce() {
    const { clientId, exchanged } = await connect();
    const first = (exchanged.body as TokenResponse).refresh_token;
    const form = { grant_type: "refresh_token", refresh_token: first, client_id: clientId };
    const rotated = await token(form);
    expect(rotated.status).toBe(200);
    return { form, rotated: rotated.body as TokenResponse, clientId };
  }

  it("replays the same response when reused within the hour", async () => {
    const { form, rotated, clientId } = await rotateOnce();
    vi.advanceTimersByTime(3_599_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const replayed = await token(form);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/age_s=3599 within_reuse_window=true$/),
    );
    warn.mockRestore();
    expect(replayed.status).toBe(200);
    expect(grantAccepts(rotated.access_token, clientId)).toBe(true);
    expect(replayed.body).toMatchObject({
      access_token: rotated.access_token,
      refresh_token: rotated.refresh_token,
    });
  });

  it("is treated as stolen when reused after the hour, revoking the newer token too", async () => {
    const { form, rotated, clientId } = await rotateOnce();
    vi.advanceTimersByTime(3_601_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reused = await token(form);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        new RegExp(`client_id=${clientId} age_s=3601 within_reuse_window=false$`),
      ),
    );
    warn.mockRestore();
    expect(reused.status).toBe(400);
    expect(reused.body.error).toBe("invalid_grant");
    // The provider deletes the refresh family and leaves the consent; the grant
    // check then refuses the access token already issued, a JWT nothing revokes.
    expect(tables.oauthRefreshToken.filter((row) => row.clientId === clientId)).toEqual([]);
    expect(tables.oauthConsent.filter((row) => row.clientId === clientId)).toHaveLength(1);
    expect(grantAccepts(rotated.access_token, clientId)).toBe(false);

    const successor = await token({
      grant_type: "refresh_token",
      refresh_token: rotated.refresh_token,
      client_id: clientId,
    });
    expect(successor.status).toBe(400);
  });
});

describe("the consent an access token is checked against", () => {
  it("survives connecting the same assistant again, so tokens issued before stay valid", async () => {
    const { clientId, exchanged, cookie } = await connect();
    const first = (exchanged.body as TokenResponse).access_token;
    vi.advanceTimersByTime(60_000);
    await reconnect(clientId, cookie);
    // Connecting again reuses the row (skipping the consent screen, or updating
    // the row if it is shown) and keeps its createdAt.
    expect(tables.oauthConsent.filter((row) => row.clientId === clientId)).toHaveLength(1);
    expect(grantAccepts(first, clientId)).toBe(true);
  });

  it("is younger than a token issued before a revocation, so that token stays dead", async () => {
    const { clientId, exchanged, cookie } = await connect();
    const before = (exchanged.body as TokenResponse).access_token;
    // Disconnect deletes the consent.
    tables.oauthConsent.splice(0, tables.oauthConsent.length);
    vi.advanceTimersByTime(5_000);
    const after = await reconnect(clientId, cookie);
    expect(grantAccepts(before, clientId)).toBe(false);
    expect(grantAccepts(after, clientId)).toBe(true);
  });

  it("needs no refresh family when the user granted no refresh tokens", async () => {
    const { clientId, exchanged } = await connect({ authorize: { scope: "mcp:read" } });
    const body = exchanged.body as Partial<TokenResponse>;
    expect(body.refresh_token).toBeUndefined();
    expect(tables.oauthRefreshToken).toEqual([]);
    expect(grantAccepts(body.access_token as string, clientId)).toBe(true);
  });
});

// The consent page sends the scopes the user allows with every Allow; these pin
// what the provider does with them.
describe("the scopes a consent grants", () => {
  it("are offered to the consent page as the assistant asked for them", async () => {
    const cookie = await signUp();
    const clientId = await registerClient();
    const page = await toConsentPage(clientId, cookie, pkce().challenge);
    expect(page.searchParams.get("scope")).toBe(SCOPE);
  });

  // The registration holds mcp:write, which the provider would offer to a request
  // that names no scope; such a request is given read access instead, so the
  // consent page has no "Allow changes" to show. The request names no resource
  // either, so this also covers the two defaults together.
  it.each([
    ["names none", undefined],
    ["is empty", ""],
    ["is blank", " "],
  ])("are read access when the request %s", async (_, scope) => {
    const cookie = await signUp();
    const clientId = await registerClient();
    expect(tables.oauthClient.find((row) => row.clientId === clientId)?.scopes).toContain(
      "mcp:write",
    );
    const page = await toConsentPage(clientId, cookie, pkce().challenge, { scope });
    expect(page.searchParams.get("scope")).toBe(SCOPE);
  });

  it.each(["GET", "POST"])(
    "are read access for an authorization sent by %s that names none",
    async (method) => {
      const cookie = await signUp();
      const clientId = await registerClient();
      const form = {
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        state: "s1",
        code_challenge: pkce().challenge,
        code_challenge_method: "S256",
      };
      const response =
        method === "GET"
          ? await call(`/oauth2/authorize?${new URLSearchParams(form)}`, { cookie })
          : await call("/oauth2/authorize", { cookie, form });
      const picker = new URL(response.headers.get("location") ?? "", baseURL);
      expect(picker.pathname).toBe("/oauth/select-project");
      expect(picker.searchParams.get("scope")).toBe(SCOPE);
    },
  );

  // An Allow that names no scope grants all the request asked for.
  it("give a read-only token when the request names none", async () => {
    const { clientId, exchanged } = await connect({ authorize: { scope: undefined } });
    expect(exchanged.status).toBe(200);
    expect(decodeJwt((exchanged.body as TokenResponse).access_token).scope).toBe(SCOPE);
    expect(tables.oauthConsent.filter((row) => row.clientId === clientId)).toMatchObject([
      { scopes: SCOPE.split(" ") },
    ]);
  });

  it("are only those the consent names, in the stored consent and the token", async () => {
    const { clientId, exchanged } = await connect({ consent: { scope: "mcp:read" } });
    expect(exchanged.status).toBe(200);
    const body = exchanged.body as Partial<TokenResponse> & { scope?: string };
    expect(body.scope).toBe("mcp:read");
    expect(decodeJwt(body.access_token as string).scope).toBe("mcp:read");
    expect(body.refresh_token).toBeUndefined();
    expect(tables.oauthConsent.filter((row) => row.clientId === clientId)).toMatchObject([
      { scopes: ["mcp:read"] },
    ]);
  });

  it("can never include one the assistant did not ask for", async () => {
    const cookie = await signUp();
    const clientId = await registerClient();
    const page = await toConsentPage(clientId, cookie, pkce().challenge, { scope: "mcp:read" });
    const consented = await call("/oauth2/consent", {
      cookie,
      body: { accept: true, scope: SCOPE, oauth_query: page.search.slice(1) },
    });
    expect(consented.status).toBe(400);
    expect(await consented.json()).toMatchObject({
      error_description: "Scope not originally requested",
    });
    expect(tables.oauthConsent).toEqual([]);
  });
});

describe("write access", () => {
  const WRITE_SCOPE = "mcp:read mcp:write offline_access";

  it("is not advertised in the authorization server's metadata", async () => {
    const response = await call("/.well-known/oauth-authorization-server", {});
    expect(response.status).toBe(200);
    expect(((await response.json()) as { scopes_supported: string[] }).scopes_supported).toEqual([
      "mcp:read",
      "offline_access",
    ]);
  });

  it("can be asked for by any registered assistant, and is offered to the consent page", async () => {
    const cookie = await signUp();
    const clientId = await registerClient();
    expect(tables.oauthClient.find((row) => row.clientId === clientId)?.scopes).toEqual(
      WRITE_SCOPE.split(" "),
    );
    const page = await toConsentPage(clientId, cookie, pkce().challenge, { scope: WRITE_SCOPE });
    expect(page.searchParams.get("scope")).toBe(WRITE_SCOPE);
  });

  // What the consent page sends with Allow changes on or off is what the token carries.
  it.each([
    ["on", WRITE_SCOPE],
    ["off", "mcp:read offline_access"],
  ])("with Allow changes %s, gives a token scoped %s", async (_, scope) => {
    const { exchanged } = await connect({ authorize: { scope: WRITE_SCOPE }, consent: { scope } });
    expect(exchanged.status).toBe(200);
    expect(decodeJwt((exchanged.body as TokenResponse).access_token).scope).toBe(scope);
  });
});

describe("the token request log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    captureMock.mockReset();
  });

  it("logs the request and the issued token, and records the token", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { clientId, exchanged } = await connect();
    expect(exchanged.status).toBe(200);
    const who = `grant_type="authorization_code" client_id=${JSON.stringify(clientId)}`;
    expect(info).toHaveBeenCalledWith(`[oauth] token request: ${who}`);
    expect(info).toHaveBeenCalledWith(
      `[oauth] token issued: ${who} scope=${JSON.stringify(SCOPE)} refresh_token=yes`,
    );
    expect(captureMock).toHaveBeenCalledWith("oauth-token-endpoint", "oauth_token_issued", {
      grant_type: "authorization_code",
      client_id: clientId,
      scope: SCOPE,
      refresh_token: true,
      $process_person_profile: false,
    });
  });

  it.each([
    ["the code exchange", { resource: "https://other.example.com/mcp" }],
    ["client authentication", { client_id: "unknown-client" }],
  ])("gives the reason when %s refuses the request", async (_, tokenParams) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { clientId, exchanged } = await connect({ token: tokenParams });
    expect(exchanged.status).toBeGreaterThanOrEqual(400);
    const { error, error_description } = exchanged.body as Record<string, string>;
    expect(error_description).toBeTruthy();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `[oauth] token request refused: status=${exchanged.status} error=${JSON.stringify(error)} ` +
          `error_description=${JSON.stringify(error_description)}`,
      ),
    );
    const sentClient = "client_id" in tokenParams ? tokenParams.client_id : clientId;
    expect(captureMock).toHaveBeenCalledWith("oauth-token-endpoint", "oauth_token_refused", {
      grant_type: "authorization_code",
      client_id: sentClient,
      status: exchanged.status,
      error,
      error_description,
      $process_person_profile: false,
    });
  });
});
