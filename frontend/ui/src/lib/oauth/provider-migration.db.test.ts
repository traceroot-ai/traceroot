import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { jwt } from "better-auth/plugins";

// Write access on a database the provider already wrote to: the MCP resource row
// and the assistants' registrations hold the scopes of the config they were
// written under, and config changes never reach them (the provider seeds the
// resource insert-only, and a dynamic registration keeps its scopes). The migration
// 20261231000100_mcp_write_scope is what lets those assistants get write access;
// 20261225000000_mcp_write_scope_backfill repeats it for rows written after it.
//
// The migrations widen every matching row in the database they run on, so the
// suite runs them in a schema of its own: a copy of the database's tables, made
// before the tests and dropped after them. It needs TEST_DATABASE_URL to point
// at a migrated database, as in CI, and checks that rows outside its schema are
// left as they were.

const databaseUrl = process.env.TEST_DATABASE_URL;
const outsideSchema =
  new URL(databaseUrl ?? "postgresql://unused/unused").searchParams.get("schema") ?? "public";
const state = vi.hoisted(() => ({
  // Clients for the suite's own schema and for the database's, and the name of
  // the suite's.
  db: null as unknown as PrismaClient,
  outside: null as unknown as PrismaClient,
  schema: `mcp_write_migration_${crypto.randomUUID().replaceAll("-", "")}`,
}));

vi.mock("@traceroot/core", async (load) => {
  const actual = await load<typeof import("@traceroot/core")>();
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://unused/unused");
  state.outside = new actual.PrismaClient({ datasourceUrl: url.toString() });
  url.searchParams.set("schema", state.schema);
  state.db = new actual.PrismaClient({ datasourceUrl: url.toString() });
  return { ...actual, prisma: state.db };
});

// The project picker parks its choice in the database; here it is a fixed pick.
vi.mock("@/lib/oauth/project-selection", () => ({
  clearProjectSelection: vi.fn(),
  readProjectSelection: async () => "p1",
}));
vi.mock("@/lib/posthog-server", () => ({ captureServerEvent: vi.fn() }));

import { mcpOAuthPlugins } from "./plugins";
import { mcpOAuthProviderOptions } from "./provider-options";

const migrationFile = (name: string) =>
  fileURLToPath(
    new URL(`../../../../packages/core/prisma/migrations/${name}/migration.sql`, import.meta.url),
  );
const MIGRATION = migrationFile("20261231000100_mcp_write_scope");
const BACKFILL = migrationFile("20261225000000_mcp_write_scope_backfill");

// A migration's statements, without its transaction wrapper: Prisma runs one
// statement per call. `only` keeps those that mention it.
async function migrate(only?: string, file = MIGRATION) {
  const statements = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement && !/^(BEGIN|COMMIT|SET LOCAL)\b/i.test(statement));
  expect(statements.length).toBeGreaterThan(0);
  for (const statement of statements.filter((s) => !only || s.includes(only))) {
    await state.db.$executeRawUnsafe(statement);
  }
}

const baseURL = "http://localhost:3000";
const secret = "local-test-secret-012345678901234567890123";
const OLD_SCOPES = ["mcp:read", "offline_access"];
const WRITE_SCOPE = "mcp:read mcp:write offline_access";
const REDIRECT_URI = "http://127.0.0.1:7777/callback";

// All these tests use of a better-auth instance: its request handler.
type Auth = { handler: (request: Request) => Promise<Response> };

function authWith(plugins: BetterAuthPlugin[]): Auth {
  return betterAuth({
    baseURL,
    secret,
    database: prismaAdapter(state.db, { provider: "postgresql" }),
    emailAndPassword: { enabled: true },
    plugins: [jwt({ jwks: { keyPairConfig: { alg: "EdDSA" } } }), ...plugins],
  });
}

// The provider as it was configured before write access: what wrote the rows
// every deployed database has.
function oldAuth(resource: string): Auth {
  const options = mcpOAuthProviderOptions(resource);
  return authWith([
    oauthProvider({
      ...options,
      scopes: OLD_SCOPES,
      resources: [{ ...options.resources[0], allowedScopes: OLD_SCOPES }],
      clientRegistrationDefaultScopes: OLD_SCOPES,
      clientRegistrationAllowedScopes: OLD_SCOPES,
      advertisedMetadata: undefined,
    }),
  ]);
}

function call(
  auth: Auth,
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

function decodeJwt(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as Record<
    string,
    unknown
  >;
}

describe.skipIf(!databaseUrl)("mcp:write on a database seeded before it existed", () => {
  let resource: string;
  let emails: string[];
  let clientIds: string[];
  let jwksBefore: string[];

  beforeEach(async () => {
    resource = `https://mcp-${randomUUID()}.example.com/mcp`;
    emails = [];
    clientIds = [];
    jwksBefore = (await state.db.jwks.findMany({ select: { id: true } })).map((row) => row.id);
  });

  afterEach(async () => {
    await state.db.user.deleteMany({ where: { email: { in: emails } } });
    await state.db.oauthClient.deleteMany({ where: { clientId: { in: clientIds } } });
    await state.db.oauthResource.deleteMany({ where: { identifier: resource } });
    await state.db.jwks.deleteMany({ where: { id: { notIn: jwksBefore } } });
  });

  // Rows the suite must leave alone: an assistant and a resource with read
  // access only, in the database's own schema.
  const outsideClient = `outside-${randomUUID()}`;
  const outsideResource = `https://outside-${randomUUID()}.example.com/mcp`;

  beforeAll(async () => {
    const tables = await state.outside.$queryRaw<{ name: string }[]>`
      SELECT tablename AS name FROM pg_tables WHERE schemaname = ${outsideSchema}`;
    expect(tables.length).toBeGreaterThan(0);
    await state.outside.$executeRawUnsafe(`CREATE SCHEMA "${state.schema}"`);
    for (const { name } of tables) {
      await state.outside.$executeRawUnsafe(
        `CREATE TABLE "${state.schema}"."${name}" (LIKE "${outsideSchema}"."${name}" INCLUDING ALL)`,
      );
    }
    await state.outside.oauthClient.create({
      data: { id: outsideClient, clientId: outsideClient, scopes: OLD_SCOPES },
    });
    await state.outside.oauthResource.create({
      data: { identifier: outsideResource, name: "Outside", allowedScopes: OLD_SCOPES },
    });
  });

  afterAll(async () => {
    await state.outside.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${state.schema}" CASCADE`);
    await state.outside.oauthClient.deleteMany({ where: { clientId: outsideClient } });
    await state.outside.oauthResource.deleteMany({ where: { identifier: outsideResource } });
    await Promise.all([state.db.$disconnect(), state.outside.$disconnect()]);
  });

  async function signUp(auth: Auth): Promise<string> {
    const email = `mcp-write-${randomUUID()}@example.com`;
    emails.push(email);
    const response = await call(auth, "/sign-up/email", {
      body: { email, password: "password-12345", name: "Dev" },
    });
    expect(response.status).toBe(200);
    return response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
  }

  // An assistant that registered while only read access existed.
  async function registerUnderOldConfig(): Promise<string> {
    const response = await call(oldAuth(resource), "/oauth2/register", {
      body: {
        client_name: "Assistant from before",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: OLD_SCOPES.join(" "),
      },
    });
    expect(response.status).toBe(201);
    const { client_id: clientId } = (await response.json()) as { client_id: string };
    clientIds.push(clientId);
    return clientId;
  }

  async function storedScopes(clientId: string) {
    const [client, row] = await Promise.all([
      state.db.oauthClient.findUnique({ where: { clientId }, select: { scopes: true } }),
      state.db.oauthResource.findUnique({
        where: { identifier: resource },
        select: { allowedScopes: true },
      }),
    ]);
    return { client: client?.scopes, resource: row?.allowedScopes };
  }

  // Authorizes `clientId` through the current provider, asking for `requested`
  // (write access by default; null asks for no scope), and consents with
  // `consentScope` (what the consent page sends with Allow changes on or off).
  // Returns the scopes the consent page was offered and the token's, or the
  // redirect's error.
  async function connect(
    auth: Auth,
    cookie: string,
    clientId: string,
    consentScope: string,
    requested: string | null = WRITE_SCOPE,
  ): Promise<{ error?: string | null; offered?: string | null; tokenScopes?: string[] }> {
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      ...(requested === null ? {} : { scope: requested }),
      state: "s1",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const first = await call(auth, `/oauth2/authorize?${params}`, { cookie });
    const picker = new URL(first.headers.get("location") ?? "", baseURL);
    if (picker.pathname !== "/oauth/select-project") {
      return { error: picker.searchParams.get("error") };
    }
    const continued = await call(auth, "/oauth2/continue", {
      cookie,
      body: { postLogin: true, oauth_query: picker.search.slice(1) },
    });
    const page = new URL(((await continued.json()) as { url: string }).url, baseURL);
    expect(page.pathname).toBe("/oauth/consent");
    const consented = await call(auth, "/oauth2/consent", {
      cookie,
      body: { accept: true, scope: consentScope, oauth_query: page.search.slice(1) },
    });
    const callback = new URL(((await consented.json()) as { url: string }).url);
    const exchanged = await call(auth, "/oauth2/token", {
      form: {
        grant_type: "authorization_code",
        code: callback.searchParams.get("code") ?? "",
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
      },
    });
    expect(exchanged.status).toBe(200);
    const { access_token: accessToken } = (await exchanged.json()) as { access_token: string };
    return {
      offered: page.searchParams.get("scope"),
      tokenScopes: String(decodeJwt(accessToken).scope).split(" "),
    };
  }

  it("adds mcp:write wherever mcp:read is allowed, once, and nowhere else", async () => {
    const clientId = await registerUnderOldConfig();
    expect(await storedScopes(clientId)).toEqual({ client: OLD_SCOPES, resource: OLD_SCOPES });
    const other = `not-mcp-${randomUUID()}`;
    clientIds.push(other);
    await state.db.oauthClient.create({
      data: { id: other, clientId: other, scopes: ["openid", "profile"] },
    });

    await migrate();
    await migrate();

    const widened = [...OLD_SCOPES, "mcp:write"];
    expect(await storedScopes(clientId)).toEqual({ client: widened, resource: widened });
    expect(
      (
        await state.db.oauthClient.findUnique({
          where: { clientId: other },
          select: { scopes: true },
        })
      )?.scopes,
    ).toEqual(["openid", "profile"]);
  });

  it("leaves rows outside its own schema as they were", async () => {
    await migrate();

    expect(
      await state.outside.oauthClient.findUnique({
        where: { clientId: outsideClient },
        select: { scopes: true },
      }),
    ).toEqual({ scopes: OLD_SCOPES });
    expect(
      await state.outside.oauthResource.findUnique({
        where: { identifier: outsideResource },
        select: { allowedScopes: true },
      }),
    ).toEqual({ allowedScopes: OLD_SCOPES });
  });

  it("before it, refuses an earlier assistant's request for mcp:write", async () => {
    const clientId = await registerUnderOldConfig();
    const auth = authWith(mcpOAuthPlugins(resource));

    expect(await connect(auth, await signUp(auth), clientId, WRITE_SCOPE)).toEqual({
      error: "invalid_scope",
    });
  });

  it("with only the registrations widened, still gives a read-only token", async () => {
    const clientId = await registerUnderOldConfig();
    await migrate('"oauth_clients"');
    const auth = authWith(mcpOAuthPlugins(resource));

    const { offered, tokenScopes } = await connect(auth, await signUp(auth), clientId, WRITE_SCOPE);

    expect(offered).toBe(WRITE_SCOPE);
    expect(tokenScopes).not.toContain("mcp:write");
    expect(
      (await state.db.oauthConsent.findFirst({ where: { clientId }, select: { scopes: true } }))
        ?.scopes,
    ).toContain("mcp:write");
  });

  it("after it, lets an earlier assistant get write access only with Allow changes on", async () => {
    const clientId = await registerUnderOldConfig();
    await migrate();
    const auth = authWith(mcpOAuthPlugins(resource));
    const cookie = await signUp(auth);

    const off = await connect(auth, cookie, clientId, "mcp:read offline_access");
    expect(off).toMatchObject({
      offered: WRITE_SCOPE,
      tokenScopes: ["mcp:read", "offline_access"],
    });

    // The read-only consent doesn't cover mcp:write, so the consent page is shown again.
    const on = await connect(auth, cookie, clientId, WRITE_SCOPE);
    expect(on).toMatchObject({ offered: WRITE_SCOPE, tokenScopes: WRITE_SCOPE.split(" ") });
  });

  // The migration gives the registration mcp:write, which the provider would
  // offer to an authorization that names no scope.
  it("after it, keeps an earlier assistant that names no scope read-only", async () => {
    const clientId = await registerUnderOldConfig();
    await migrate();
    expect((await storedScopes(clientId)).client).toContain("mcp:write");
    const auth = authWith(mcpOAuthPlugins(resource));

    const { offered, tokenScopes } = await connect(
      auth,
      await signUp(auth),
      clientId,
      "mcp:read offline_access",
      null,
    );

    expect(offered).toBe("mcp:read offline_access");
    expect(tokenScopes).toEqual(["mcp:read", "offline_access"]);
  });

  // A pod still on the release before write access serves after the migration
  // while the rollout runs, and after a rollback: what it writes has read scopes
  // only. The MCP server's challenge asks every assistant for mcp:write.
  it("after the backfill, lets an assistant an earlier pod registered after it connect", async () => {
    await migrate();
    const clientId = await registerUnderOldConfig();
    expect(await storedScopes(clientId)).toEqual({ client: OLD_SCOPES, resource: OLD_SCOPES });
    const auth = authWith(mcpOAuthPlugins(resource));
    const cookie = await signUp(auth);
    expect(await connect(auth, cookie, clientId, WRITE_SCOPE)).toEqual({ error: "invalid_scope" });

    await migrate(undefined, BACKFILL);

    const widened = [...OLD_SCOPES, "mcp:write"];
    expect(await storedScopes(clientId)).toEqual({ client: widened, resource: widened });
    expect(await connect(auth, cookie, clientId, "mcp:read offline_access")).toMatchObject({
      offered: WRITE_SCOPE,
      tokenScopes: ["mcp:read", "offline_access"],
    });
  });
});
