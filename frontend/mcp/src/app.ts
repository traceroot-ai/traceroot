import { AsyncLocalStorage } from "node:async_hooks";
import { serve } from "@hono/node-server";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMcpHonoApp } from "@modelcontextprotocol/hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CredentialCheck, INVALID_DETAIL, type WriteGrant } from "./credential-check.js";
import { EXPOSED_WRITE_TOOLS, type ExposedWriteTool } from "./exposure.js";
import {
  challenge,
  issuerLookup,
  protectedResourceMetadata,
  resourceMetadataPath,
  type OAuthConfig,
} from "./oauth.js";
import { createServer, type ServerConfig } from "./server.js";

/** Largest request body `/mcp` accepts. */
export const MAX_REQUEST_BYTES = 64 * 1024;

export interface AppConfig extends ServerConfig {
  /** Hostnames the endpoint answers to (DNS-rebinding protection); unset allows any. */
  allowedHosts?: string[];
  /** When set, the endpoint advertises OAuth so assistants can sign in instead of using a key. */
  oauth?: OAuthConfig;
  /** How long the backend's verdict on a credential is reused. */
  credentialTtlMs?: number;
}

/** Bearer token of an `Authorization` header, if it carries one. */
function bearerOf(authorization: string): string | undefined {
  return /^Bearer (\S+)/i.exec(authorization)?.[1];
}

/**
 * How long an idle connection stays open. Longer than the load balancer in
 * front keeps its idle connections (an AWS ALB keeps them 60 s by default):
 * Node otherwise closes them after about 6 s, and a request the load balancer
 * sends on a connection the server has just closed comes back as a 502 from the
 * load balancer. Raise it with the load balancer's idle timeout.
 */
export const KEEP_ALIVE_TIMEOUT_MS = 65_000;

/** Serve `app` on `port`, keeping idle connections open past the load balancer's timeout. */
export function listen(
  app: { fetch: (request: Request) => Response | Promise<Response> },
  port: number,
) {
  return serve({
    fetch: app.fetch,
    port,
    serverOptions: { keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS },
  });
}

/**
 * The HTTP app: `POST /mcp` serves MCP over Streamable HTTP, `GET /health`
 * answers the container probe. Stateless, and the endpoint serves both the
 * 2026-07-28 and the earlier protocol (the handler's default).
 *
 * The credential check sits in an outer app so it runs before anything the
 * SDK's app does (Host validation, body parsing): a request without a working
 * credential is refused with 401 whatever else is wrong with it. The probe is
 * also outside Host validation, since a probe reaches the pod by its own address.
 */
export function createApp(config: AppConfig): Hono {
  const credentials = new CredentialCheck({
    backendUrl: config.backendUrl,
    fetchImpl: config.fetchImpl,
    ttlMs: config.credentialTtlMs,
  });
  // Per request: what its credential check granted, the write it calls on a
  // sign-in that cannot make changes, and whether the backend answered one of
  // its tool calls 401.
  const requestState = new AsyncLocalStorage<{
    refused: boolean;
    write?: WriteGrant;
    refuseWrite?: ExposedWriteTool;
  }>();
  const backendFetch = config.fetchImpl ?? fetch;
  const serverConfig: ServerConfig = {
    ...config,
    signIn: config.oauth !== undefined,
    fetchImpl: async (input, init) => {
      const response = await backendFetch(input, init);
      if (response.status === 401) {
        const seen = requestState.getStore();
        if (seen) seen.refused = true;
      }
      return response;
    },
  };
  const mcp = createMcpHonoApp({ host: "0.0.0.0", allowedHosts: config.allowedHosts });
  const handler = createMcpHandler((ctx) => {
    const headers = ctx.requestInfo?.headers;
    const seen = requestState.getStore();
    return createServer(
      headers?.get("authorization") ?? "",
      serverConfig,
      headers?.get("user-agent") ?? undefined,
      // Only this request's own check grants writes; without one, reads only.
      seen?.write,
      seen?.refuseWrite,
    );
  });
  mcp.all("/mcp", (c) => handler.fetch(c.req.raw));

  const app = new Hono();
  app.get("/health", (c) => c.json({ status: "ok" }));

  const { oauth } = config;
  if (oauth) {
    // Public metadata: assistants read it before they hold any credential, and a
    // browser-based client may read it cross-origin.
    const issuer = issuerLookup(oauth.webUrl, config.fetchImpl);
    app.get(resourceMetadataPath(oauth), async (c) => {
      const cors = { "Access-Control-Allow-Origin": "*" };
      const authorizationServer = await issuer();
      if (!authorizationServer) {
        return c.json({ error: "The authorization server is unavailable" }, 503, cors);
      }
      return c.json(protectedResourceMetadata(oauth, authorizationServer), 200, cors);
    });
  }

  /**
   * The one 401: a missing credential gets the challenge that points at sign-in,
   * a refused one `invalid_token`, which makes a client refresh or sign in again.
   */
  const unauthorized = (refusal?: string) =>
    Response.json(
      { error: refusal ?? "Missing bearer credential" },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": challenge(
            oauth,
            refusal ? { code: "invalid_token", description: refusal } : undefined,
          ),
        },
      },
    );

  // A tool call's arguments are a few kilobytes; nothing a client sends needs
  // more than this. Checked before the body is read, so an oversized request
  // costs no memory.
  app.use(
    "/mcp",
    bodyLimit({
      maxSize: MAX_REQUEST_BYTES,
      onError: (c) => c.json({ error: "Request body too large" }, 413),
    }),
  );
  app.all("/mcp", async (c) => {
    const bearer = bearerOf(c.req.header("authorization") ?? "");
    if (!bearer) return unauthorized();
    // When the backend gives no answer (an outage) the request goes on: the
    // backend still checks every tool call, and an outage is not a reason to
    // make the user sign in again.
    const verdict = await credentials.check(bearer);
    if (verdict.status === "invalid") return unauthorized(verdict.detail);

    // An unknown verdict grants no writes: the request is served read-only.
    const write = verdict.status === "accepted" ? verdict.write : undefined;
    // A sign-in that cannot make changes may still call a write from a tool
    // list it got when it could; that call is answered with how to allow changes.
    const readOnlySignIn = verdict.status === "accepted" && verdict.oauth && !write;
    const seen = {
      refused: false,
      write,
      refuseWrite: readOnlySignIn ? await writeCalled(c.req.raw) : undefined,
    };
    return requestState.run(seen, async () => {
      const response = await mcp.fetch(c.req.raw);
      if (c.req.method !== "POST" || response.status !== 200) return response;
      // A cached verdict can be stale: a credential revoked since its check
      // passes it, and the backend refuses the tool call instead. The SDK
      // reports that as a tool error in a 200, which a client does not read as
      // "sign in again", so the body is read to its end (a stateless POST's
      // stream closes after its one result) and a refusal becomes the 401.
      const body = await response.arrayBuffer();
      if (seen.refused) return unauthorized(INVALID_DETAIL);
      return new Response(body, response);
    });
  });
  return app;
}

type JsonRpcRequest = { method?: unknown; params?: { name?: unknown } | null } | null;

/**
 * The write a request calls, read from a copy of its body: a single JSON-RPC
 * `tools/call` naming one of the exposed writes. Anything else, including a
 * body that is not JSON, calls none.
 */
async function writeCalled(request: Request): Promise<ExposedWriteTool | undefined> {
  if (request.method !== "POST") return undefined;
  try {
    const message = (await request.clone().json()) as JsonRpcRequest;
    if (message?.method !== "tools/call") return undefined;
    return EXPOSED_WRITE_TOOLS.find((name) => name === message.params?.name);
  } catch {
    return undefined;
  }
}
