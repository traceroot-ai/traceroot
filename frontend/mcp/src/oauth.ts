/**
 * OAuth discovery for the MCP endpoint (RFC 9728 protected-resource metadata).
 *
 * An assistant that is not given a key calls the endpoint with no credential and
 * is answered 401 with a pointer to this server's metadata, which names the
 * authorization server to sign in with. The server does not verify OAuth tokens
 * itself: like an API key, a token is passed through to the backend, which
 * verifies it (see credential-check.ts for how its verdict becomes a 401).
 */

import { MCP_GRANTABLE_SCOPES } from "@traceroot/core/oauth-scopes";

export interface OAuthConfig {
  /** This endpoint's public URL, as an assistant addresses it (the token audience). */
  resourceUrl: string;
  /** Where the web app, the authorization server, answers from this server. */
  webUrl: string;
}

/** Both values set means OAuth is on; either missing leaves the server key-only. */
export function parseOAuthConfig(env: {
  MCP_RESOURCE_URL?: string;
  TRACEROOT_UI_URL?: string;
}): OAuthConfig | undefined {
  const resourceUrl = (env.MCP_RESOURCE_URL ?? "").trim();
  const webUrl = (env.TRACEROOT_UI_URL ?? "").trim();
  if (!resourceUrl || !webUrl) return undefined;
  // Fail at startup on a malformed value rather than serving broken metadata.
  const problem = resourceUrlProblem(resourceUrl);
  if (problem) throw new Error(`MCP_RESOURCE_URL ${JSON.stringify(resourceUrl)} ${problem}`);
  new URL(webUrl);
  return { resourceUrl, webUrl };
}

/** Where web serves RFC 8414 metadata for its issuer, `<web>/api/auth`. */
const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server/api/auth";

/**
 * The authorization server's issuer, read from web's own metadata so it is
 * never configured twice. Read on first use and kept; while web does not
 * answer, each call asks again and resolves undefined.
 */
export function issuerLookup(
  webUrl: string,
  fetchImpl: typeof fetch = fetch,
): () => Promise<string | undefined> {
  let pending: Promise<string | undefined> | undefined;
  return () => {
    pending ??= fetchIssuer(webUrl, fetchImpl).then((issuer) => {
      if (issuer === undefined) pending = undefined;
      return issuer;
    });
    return pending;
  };
}

async function fetchIssuer(webUrl: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  const url = new URL(AUTHORIZATION_SERVER_METADATA_PATH, webUrl).toString();
  let failure: string;
  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    const metadata = (await response.json().catch(() => null)) as { issuer?: unknown } | null;
    if (response.ok && typeof metadata?.issuer === "string") return metadata.issuer;
    failure = `HTTP ${response.status} without an issuer`;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  console.error(`OAuth issuer lookup at ${url} failed (${failure}); sign-in is unavailable`);
  return undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * What is wrong with a resource URL, or null. Assistants send it back as the
 * token's `resource` and compare it with the metadata's `resource` byte for
 * byte, so it must be the canonical form: https (plain http only on a loopback
 * host, for local runs), the /mcp path with no trailing slash, and no
 * credentials, query or fragment.
 */
export function resourceUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "is not a URL";
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  ) {
    return "must use https";
  }
  if (url.username || url.password) return "must not carry credentials";
  if (url.search || url.hash || value.includes("?") || value.includes("#")) {
    return "must not have a query or fragment";
  }
  if (!url.pathname.endsWith("/mcp")) return "must end in /mcp, with no trailing slash";
  if (url.toString() !== value) return `is not in canonical form; use ${url.toString()}`;
  return null;
}

/** Where the metadata lives: the well-known prefix goes between host and path (RFC 9728 §3). */
export function resourceMetadataPath(config: OAuthConfig): string {
  const path = new URL(config.resourceUrl).pathname.replace(/\/+$/, "");
  return `/.well-known/oauth-protected-resource${path}`;
}

export function resourceMetadataUrl(config: OAuthConfig): string {
  return new URL(resourceMetadataPath(config), config.resourceUrl).toString();
}

// Lists write access too, like the authorization server's metadata and the
// challenge below: some assistants take the scopes they ask for from metadata
// alone, and without mcp:write their sign-in would never show "Allow changes".
// The switch is off by default, so asking for it grants read access only.
export function protectedResourceMetadata(config: OAuthConfig, issuer: string) {
  return {
    resource: config.resourceUrl,
    authorization_servers: [issuer],
    scopes_supported: MCP_GRANTABLE_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "TraceRoot MCP",
  };
}

/**
 * The `WWW-Authenticate` value for a 401. It points at the metadata and names
 * the scopes to ask for; a refused credential also says why with
 * `invalid_token`, which is what makes a client refresh or sign in again. The
 * scopes come with a refusal too: a client signing in again after one asks for
 * what the challenge names, and an assistant reconnected after Disconnect
 * should be offered "Allow changes" like a new one. With OAuth off there is no
 * metadata to point at.
 *
 * The scopes include mcp:write, so the sign-in offers "Allow changes"; it is off
 * by default, and the token then carries read access only.
 */
export function challenge(
  config: OAuthConfig | undefined,
  error?: { code: "invalid_token"; description: string },
): string {
  const params: string[] = [];
  if (error) {
    params.push(`error="${error.code}"`, `error_description="${quotable(error.description)}"`);
  }
  if (config) {
    params.push(`resource_metadata="${resourceMetadataUrl(config)}"`);
    // offline_access too: a client that asks for exactly these scopes still gets
    // a refresh token, so it can keep the connection past the first hour.
    params.push(`scope="${MCP_GRANTABLE_SCOPES.join(" ")}"`);
  }
  return params.length > 0 ? `Bearer ${params.join(", ")}` : "Bearer";
}

/** Keep only the characters RFC 6750 allows in a quoted challenge parameter. */
function quotable(text: string): string {
  return text.replace(/[^\x20-\x21\x23-\x5b\x5d-\x7e]/g, "");
}
