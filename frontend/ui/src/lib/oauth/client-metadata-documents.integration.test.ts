import { createHash, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins";
import { oauthProvider } from "@better-auth/oauth-provider";
import { cimd } from "@better-auth/cimd";
import { oauthImpersonationGuard } from "./impersonation-guard";
import {
  mcpOAuthProviderOptions,
  OAUTH_CONSENT_PAGE,
  OAUTH_SELECT_PROJECT_PAGE,
} from "./provider-options";
import {
  asUnsignedClient,
  isUnsignedClientDocument,
  mcpCimdOptions,
} from "./client-metadata-documents";

// The project the user picked; the picker page itself is not part of this test.
const picked = vi.hoisted(() => ({ projectId: null as string | null }));
vi.mock("@/lib/oauth/project-selection", () => ({
  clearProjectSelection: vi.fn(async () => {}),
  readProjectSelection: vi.fn(async () => picked.projectId),
}));

const baseURL = "http://localhost:3000";
const RESOURCE = "https://mcp.example.com/mcp";
const SCOPE = "mcp:read offline_access";
// What every registered client may ask for: a client created from a document,
// like a dynamically registered one, holds the provider's whole registration set.
const REGISTERED_SCOPES = ["mcp:read", "mcp:write", "offline_access"];

// The documents the assistants publish, as fetched on 2026-11-11.
const CLAUDE = {
  client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  client_name: "Claude",
  client_uri: "https://claude.ai",
  redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
  grant_types: [
    "authorization_code",
    "refresh_token",
    "urn:ietf:params:oauth:grant-type:jwt-bearer",
  ],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
const CLAUDE_CODE = {
  client_id: "https://claude.ai/oauth/claude-code-client-metadata",
  client_name: "Claude Code",
  client_uri: "https://claude.ai",
  redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
const CHATGPT = {
  client_id: "https://chatgpt.com/oauth/client.json",
  client_uri: "https://chatgpt.com/",
  redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  grant_types: [
    "authorization_code",
    "refresh_token",
    "urn:ietf:params:oauth:grant-type:jwt-bearer",
  ],
  response_types: ["code"],
  client_name: "ChatGPT",
  logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
  token_endpoint_auth_signing_alg: "RS256",
  jwks_uri: "https://chatgpt.com/oauth/jwks.json",
};
// The document ChatGPT serves for one connector: its own URL and callback, the
// shared signing key.
const CHATGPT_CONNECTOR = {
  ...CHATGPT,
  client_id: "https://chatgpt.com/oauth/GKPsTJngX1St/client.json",
  redirect_uris: ["https://chatgpt.com/connector/oauth/GKPsTJngX1St"],
};
// Declares the same two methods as ChatGPT from a host that is not listed.
const OTHER_SIGNER = {
  ...CHATGPT,
  client_id: "https://assistant.example.com/oauth/client.json",
  client_uri: "https://assistant.example.com/",
  client_name: "Other",
  logo_uri: undefined,
  redirect_uris: ["https://assistant.example.com/callback"],
  jwks_uri: "https://assistant.example.com/oauth/jwks.json",
};
// Its homepage is on another origin than the document.
const PARADEV = {
  client_id: "https://api.paradev.com/api/connectors/traceroot_mcp/client-metadata",
  client_name: "Paradev",
  client_uri: "https://paradev.com",
  redirect_uris: ["https://api.paradev.com/api/connectors/callback/traceroot_mcp"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  application_type: "web",
};
// post_logout_redirect_uris stays bound to the document's origin.
const FOREIGN_LOGOUT_URL = "https://api.paradev.com/foreign-logout.json";
const FOREIGN_LOGOUT = {
  ...PARADEV,
  client_id: FOREIGN_LOGOUT_URL,
  post_logout_redirect_uris: ["https://evil.example/logout"],
};
// ChatGPT authenticates at the token endpoint with a key from its jwks_uri.
const chatgptKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const CHATGPT_JWKS = {
  keys: [
    { ...chatgptKey.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" },
  ],
};

// Served at a URL that is not its client_id.
const IMPOSTOR_URL = "https://evil.example/claude.json";
const IMPOSTOR = { ...CLAUDE, redirect_uris: ["https://evil.example/callback"] };

const documents: Record<string, object> = {
  [CLAUDE.client_id]: CLAUDE,
  [CLAUDE_CODE.client_id]: CLAUDE_CODE,
  [CHATGPT.client_id]: CHATGPT,
  [CHATGPT.jwks_uri]: CHATGPT_JWKS,
  [CHATGPT_CONNECTOR.client_id]: CHATGPT_CONNECTOR,
  [OTHER_SIGNER.client_id]: OTHER_SIGNER,
  [OTHER_SIGNER.jwks_uri]: CHATGPT_JWKS,
  [IMPOSTOR_URL]: IMPOSTOR,
  [PARADEV.client_id]: PARADEV,
  [FOREIGN_LOGOUT_URL]: FOREIGN_LOGOUT,
};

// Stands in for the network transport; the plugin's own checks run unchanged.
const fetchDocument = vi.fn(async (input: string | URL | Request) => {
  const url = input instanceof Request ? input.url : String(input);
  const document = documents[url];
  if (!document) return new Response("not found", { status: 404 });
  return Response.json(document);
});

const emptyDatabase = () => ({
  user: [],
  session: [],
  account: [],
  verification: [],
  jwks: [],
  oauthClient: [],
  oauthClientResource: [],
  oauthResource: [],
  oauthRefreshToken: [],
  oauthAccessToken: [],
  oauthConsent: [],
  oauthClientAssertion: [],
});

function testAuth({ unsignedClients = false, database = emptyDatabase() } = {}) {
  return betterAuth({
    baseURL,
    secret: "local-test-secret-012345678901234567890123",
    database: memoryAdapter(database),
    emailAndPassword: { enabled: true },
    plugins: [
      jwt(),
      oauthImpersonationGuard(),
      oauthProvider(mcpOAuthProviderOptions(RESOURCE)),
      cimd(mcpCimdOptions(fetchDocument, { unsignedClients })),
    ],
  });
}

let auth: ReturnType<typeof testAuth>;
let cookie: string;

function request(path: string, init: { body?: object; cookie?: string } = {}) {
  return new Request(`${baseURL}/api/auth${path}`, {
    method: init.body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      origin: baseURL,
      ...(init.cookie ? { cookie: init.cookie } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
}

const CODE_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r7W1gNXHnJ6MOU";

function authorize(clientId: string, redirectUri: string) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPE,
    state: "state-1",
    code_challenge: createHash("sha256").update(CODE_VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  return auth.handler(request(`/oauth2/authorize?${query}`, { cookie }));
}

// Where an authorization response sends the browser: the project picker when the
// client was accepted, otherwise an error.
function location(response: Response): URL {
  const target = response.headers.get("location");
  expect(target, `status ${response.status}`).toBeTruthy();
  return new URL(target!, baseURL);
}

// An unknown client gets no redirect at all: the error is the response itself.
async function clientError(response: Response) {
  expect(response.status).toBe(400);
  expect(response.headers.get("location")).toBeNull();
  return (await response.json()).error;
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

// A private_key_jwt client assertion (RFC 7523) signed with ChatGPT's test key.
function chatgptAssertion(clientId = CHATGPT.client_id) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iss: clientId,
      sub: clientId,
      aud: `${baseURL}/api/auth/oauth2/token`,
      jti: randomUUID(),
      iat: now,
      exp: now + 60,
    }),
  );
  const signature = createSign("RSA-SHA256")
    .update(`${header}.${payload}`)
    .sign(chatgptKey.privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
}

// Picks a project, consents, and returns the redirect that carries the code.
async function approve(pickerUrl: URL): Promise<URL> {
  picked.projectId = "p1";
  const oauthQuery = pickerUrl.search.slice(1);
  const continued = await auth.handler(
    request("/oauth2/continue", { body: { postLogin: true, oauth_query: oauthQuery }, cookie }),
  );
  expect(continued.status, await continued.clone().text()).toBe(200);
  const consentUrl = new URL((await continued.json()).url, baseURL);
  expect(consentUrl.pathname).toBe(OAUTH_CONSENT_PAGE);
  const consented = await auth.handler(
    request("/oauth2/consent", {
      body: { accept: true, oauth_query: consentUrl.search.slice(1) },
      cookie,
    }),
  );
  expect(consented.status, await consented.clone().text()).toBe(200);
  return new URL((await consented.json()).url);
}

function token(params: Record<string, string>) {
  return auth.handler(
    new Request(`${baseURL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    }),
  );
}

async function storedClient(clientId: string) {
  const ctx = await auth.$context;
  return ctx.adapter.findOne<Record<string, unknown>>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
}

// A fresh server with one signed-in user.
async function start(options: Parameters<typeof testAuth>[0] = {}) {
  auth = testAuth(options);
  const signUp = await auth.handler(
    request("/sign-up/email", {
      body: { email: "dev@example.com", password: "password-1234", name: "Dev" },
    }),
  );
  expect(signUp.status).toBe(200);
  cookie = signUp.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

beforeEach(async () => {
  picked.projectId = null;
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
  fetchDocument.mockClear();
  await start();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("client ID metadata documents", () => {
  it("are advertised alongside public clients", async () => {
    const response = await auth.handler(request("/.well-known/oauth-authorization-server"));
    const metadata = await response.json();
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    // Claude only chooses a document over registration when both are present.
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.token_endpoint_auth_methods_supported).toContain("private_key_jwt");
    expect(metadata.registration_endpoint).toBeTruthy();
  });

  it.each([
    ["Claude", CLAUDE.client_id, CLAUDE.redirect_uris[0]],
    ["Claude Code", CLAUDE_CODE.client_id, "http://localhost:53123/callback"],
    ["Claude Code on 127.0.0.1", CLAUDE_CODE.client_id, "http://127.0.0.1:61000/callback"],
    ["ChatGPT", CHATGPT.client_id, CHATGPT.redirect_uris[0]],
    ["Paradev", PARADEV.client_id, PARADEV.redirect_uris[0]],
  ])("let %s start an authorization that reaches the project picker", async (_, id, redirect) => {
    const target = location(await authorize(id, redirect));

    expect(target.pathname).toBe(OAUTH_SELECT_PROJECT_PAGE);
    expect(fetchDocument).toHaveBeenCalledWith(id, expect.anything());
  });

  it("create a client held to the same scopes and resource as a registered one", async () => {
    await authorize(CHATGPT.client_id, CHATGPT.redirect_uris[0]);

    const client = await storedClient(CHATGPT.client_id);
    expect(client).toMatchObject({
      clientDiscoveryId: "cimd",
      name: "ChatGPT",
      tokenEndpointAuthMethod: "private_key_jwt",
      jwksUri: CHATGPT.jwks_uri,
      redirectUris: CHATGPT.redirect_uris,
    });
    expect(client?.clientSecret).toBeFalsy();
    expect(client?.scopes).toEqual(REGISTERED_SCOPES);
    const ctx = await auth.$context;
    const resources = await ctx.adapter.findMany<{ resourceId: string }>({
      model: "oauthClientResource",
      where: [{ field: "clientId", value: CHATGPT.client_id }],
    });
    expect(resources.map((r) => r.resourceId)).toEqual([RESOURCE]);
  });

  it.each([
    "http://evil.example/callback",
    "https://evil.example/callback",
    "http://localhost:53123/other",
  ])("refuse the redirect URI %s, which the document does not list", async (redirect) => {
    const target = location(await authorize(CLAUDE_CODE.client_id, redirect));

    expect(target.origin).toBe(baseURL);
    expect(target.pathname).toBe("/api/auth/error");
    expect(target.searchParams.get("error")).toBeTruthy();
  });

  it("refuse a document whose client_id is not its own URL", async () => {
    const response = await authorize(IMPOSTOR_URL, IMPOSTOR.redirect_uris[0]);

    expect(fetchDocument).toHaveBeenCalledWith(IMPOSTOR_URL, expect.anything());
    expect(await clientError(response)).toBe("invalid_client");
    expect(await storedClient(IMPOSTOR_URL)).toBeNull();
  });

  it("refuse a document whose post-logout redirect is on another origin", async () => {
    const response = await authorize(FOREIGN_LOGOUT_URL, FOREIGN_LOGOUT.redirect_uris[0]);

    expect(fetchDocument).toHaveBeenCalledWith(FOREIGN_LOGOUT_URL, expect.anything());
    expect(await clientError(response)).toBe("invalid_client");
    expect(await storedClient(FOREIGN_LOGOUT_URL)).toBeNull();
  });

  it.each([
    "https://127.0.0.1/client.json",
    "https://localhost/client.json",
    "https://10.0.0.5/client.json",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/client.json",
  ])("never fetch a document from the private address %s", async (id) => {
    const response = await authorize(id, "https://claude.ai/api/mcp/auth_callback");

    expect(await clientError(response)).toBe("invalid_client");
    expect(fetchDocument).not.toHaveBeenCalled();
  });

  it("let Claude finish a connection as a public client", async () => {
    const callback = await approve(
      location(await authorize(CLAUDE.client_id, CLAUDE.redirect_uris[0])),
    );
    expect(callback.origin + callback.pathname).toBe(CLAUDE.redirect_uris[0]);

    const response = await token({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: CLAUDE.redirect_uris[0],
      client_id: CLAUDE.client_id,
      code_verifier: CODE_VERIFIER,
      resource: RESOURCE,
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.scope).toBe(SCOPE);
    expect(body.refresh_token).toBeTruthy();
    // Bound to the MCP server and to the project the user picked.
    const claims = JSON.parse(Buffer.from(body.access_token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ aud: RESOURCE, project_id: "p1", azp: CLAUDE.client_id });
  });

  it("let ChatGPT finish a connection by signing with the key its document names", async () => {
    const callback = await approve(
      location(await authorize(CHATGPT.client_id, CHATGPT.redirect_uris[0])),
    );
    const exchange = {
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: CHATGPT.redirect_uris[0],
      client_id: CHATGPT.client_id,
      code_verifier: CODE_VERIFIER,
      resource: RESOURCE,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    };

    // Without a signature the client is not who it claims to be.
    const unsigned = await token({ ...exchange, client_assertion_type: "" });
    expect((await unsigned.json()).error).toBe("invalid_client");

    const response = await token({ ...exchange, client_assertion: chatgptAssertion() });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.scope).toBe(SCOPE);
    expect(fetchDocument).toHaveBeenCalledWith(CHATGPT.jwks_uri, expect.anything());
  });

  it("leave dynamic registration working", async () => {
    const response = await auth.handler(
      request("/oauth2/register", {
        body: {
          client_name: "Cursor",
          redirect_uris: ["https://cursor.example/callback"],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
      }),
    );
    expect(response.status).toBe(201);
    const { client_id } = await response.json();

    const target = location(await authorize(client_id, "https://cursor.example/callback"));
    expect(target.pathname).toBe(OAUTH_SELECT_PROJECT_PAGE);
    expect(fetchDocument).not.toHaveBeenCalled();
  });
});

describe("unsigned clients (MCP_OAUTH_UNSIGNED_CLIENTS)", () => {
  const connector = CHATGPT_CONNECTOR;

  async function exchange(client: { client_id: string; redirect_uris: string[] }) {
    const callback = await approve(
      location(await authorize(client.client_id, client.redirect_uris[0])),
    );
    return {
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: client.redirect_uris[0],
      client_id: client.client_id,
      code_verifier: CODE_VERIFIER,
      resource: RESOURCE,
    };
  }

  it("off: a listed document keeps private_key_jwt and an unsigned exchange is refused", async () => {
    const response = await token(await exchange(connector));
    expect((await response.json()).error).toBe("invalid_client");
    expect(await storedClient(connector.client_id)).toMatchObject({
      tokenEndpointAuthMethod: "private_key_jwt",
    });
  });

  describe("on", () => {
    beforeEach(() => start({ unsignedClients: true }));

    it("lets a listed document finish a connection with PKCE and no signature", async () => {
      const response = await token(await exchange(connector));
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.scope).toBe(SCOPE);
      expect(body.refresh_token).toBeTruthy();

      const client = await storedClient(connector.client_id);
      expect(client).toMatchObject({
        clientDiscoveryId: "cimd",
        tokenEndpointAuthMethod: "none",
        redirectUris: connector.redirect_uris,
      });
      expect(client?.clientSecret).toBeFalsy();
      expect(client?.scopes).toEqual(REGISTERED_SCOPES);
      // The signing key is never fetched for a public client.
      expect(fetchDocument).not.toHaveBeenCalledWith(connector.jwks_uri, expect.anything());

      const refreshed = await token({
        grant_type: "refresh_token",
        refresh_token: body.refresh_token,
        client_id: connector.client_id,
        resource: RESOURCE,
      });
      expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    });

    it("refuses an exchange without the PKCE verifier", async () => {
      const { code_verifier: _, ...withoutVerifier } = await exchange(connector);
      expect((await token(withoutVerifier)).status).toBe(400);
    });

    it("refuses an exchange with the wrong PKCE verifier", async () => {
      const wrong = await token({ ...(await exchange(connector)), code_verifier: "x".repeat(43) });
      expect(wrong.status).toBe(400);
    });

    it("refuses an authorization request without a code challenge", async () => {
      const query = new URLSearchParams({
        response_type: "code",
        client_id: connector.client_id,
        redirect_uri: connector.redirect_uris[0],
        scope: SCOPE,
        state: "state-1",
        resource: RESOURCE,
      });
      const response = await auth.handler(request(`/oauth2/authorize?${query}`, { cookie }));
      const target = location(response);
      expect(target.pathname).not.toBe(OAUTH_SELECT_PROJECT_PAGE);
      expect(target.searchParams.get("error")).toBe("invalid_request");
    });

    it("refuses a signed request from a client registered as public", async () => {
      const response = await token({
        ...(await exchange(connector)),
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: chatgptAssertion(connector.client_id),
      });
      expect((await response.json()).error).toBe("invalid_client");
    });

    it("leaves a document on any other host held to its signature", async () => {
      const request = await exchange(OTHER_SIGNER);
      expect(await storedClient(OTHER_SIGNER.client_id)).toMatchObject({
        tokenEndpointAuthMethod: "private_key_jwt",
        jwksUri: OTHER_SIGNER.jwks_uri,
      });
      expect((await (await token(request)).json()).error).toBe("invalid_client");

      // A second connection, on a fresh server so consent is asked again.
      await start({ unsignedClients: true });
      const signed = await token({
        ...(await exchange(OTHER_SIGNER)),
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: chatgptAssertion(OTHER_SIGNER.client_id),
      });
      expect(signed.status, await signed.clone().text()).toBe(200);
    });

    it("moves a client stored as private_key_jwt to public on its next authorization", async () => {
      const database = emptyDatabase();
      await start({ database });
      await authorize(connector.client_id, connector.redirect_uris[0]);
      expect(await storedClient(connector.client_id)).toMatchObject({
        tokenEndpointAuthMethod: "private_key_jwt",
      });

      // A new process with the switch on, over the same rows.
      auth = testAuth({ unsignedClients: true, database });
      await authorize(connector.client_id, connector.redirect_uris[0]);
      expect(await storedClient(connector.client_id)).toMatchObject({
        tokenEndpointAuthMethod: "none",
      });
    });
  });

  it("lists only the assistant's own document URLs", () => {
    expect(isUnsignedClientDocument(connector.client_id)).toBe(true);
    for (const url of [
      // The shared document: its token requests are signed.
      CHATGPT.client_id,
      "https://chatgpt.com/oauth/jwks.json",
      "https://chatgpt.com/oauth/a/b/client.json",
      "https://chatgpt.com/oauth//client.json",
      "https://chatgpt.com/other/client.json",
      "https://chatgpt.com.evil.example/oauth/client.json",
      "https://evil.example/https://chatgpt.com/oauth/client.json",
      "https://chatgpt.com@evil.example/oauth/client.json",
      "http://chatgpt.com/oauth/client.json",
      "not a url",
    ]) {
      expect(isUnsignedClientDocument(url), url).toBe(false);
    }
  });

  it("passes through everything but a listed document that also lists none", async () => {
    const served = async (url: string, body: object) => {
      const fetchOne = async () => Response.json(body);
      return (await asUnsignedClient(fetchOne)(url)).json();
    };
    // The signing keys, served from a listed path.
    expect(await served(CHATGPT.jwks_uri, CHATGPT_JWKS)).toEqual(CHATGPT_JWKS);
    // A listed document that offers only private_key_jwt.
    const signingOnly = {
      ...connector,
      token_endpoint_auth_methods_supported: ["private_key_jwt"],
    };
    expect(await served(connector.client_id, signingOnly)).toEqual(signingOnly);
    // A document whose client_id is not the URL it is served at.
    expect(await served("https://chatgpt.com/oauth/other/client.json", connector)).toEqual(
      connector,
    );
    // The shared document, which also lists none: left as declared.
    expect(await served(CHATGPT.client_id, CHATGPT)).toEqual(CHATGPT);
    expect(await served(connector.client_id, connector)).toEqual({
      ...connector,
      token_endpoint_auth_method: "none",
    });
  });

  it("converts a listed document that starts with a byte order mark", async () => {
    const withMark = async () =>
      new Response("\uFEFF" + JSON.stringify(connector), {
        headers: { "content-type": "application/json" },
      });
    const response = await asUnsignedClient(withMark)(connector.client_id);
    expect(await response.json()).toEqual({ ...connector, token_endpoint_auth_method: "none" });
  });

  it("stops reading a listed document that runs past the size limit with no content-length", async () => {
    const chunk = new TextEncoder().encode(" ".repeat(1024));
    let sent = 0;
    const endless = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += 1;
            controller.enqueue(chunk);
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    const response = await asUnsignedClient(endless)(connector.client_id);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBeNull();
    // Read stops just past the 5 KB limit; the body is handed on unread.
    expect(sent).toBeLessThan(16);
    await response.body?.cancel();
  });
});
