import { MCP_OAUTH_SCOPES } from "@traceroot/core/oauth-scopes";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";

/**
 * Whether an authorization request names no scope: none at all, or text with no
 * scope in it. A value of another type is left for the provider to judge.
 */
export const namesNoScope = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "");

// An authorization that names no scope is given read access. The provider would
// give it every scope the assistant registered with, and once registrations
// hold mcp:write (provider-options.ts) the consent page would offer "Allow
// changes" to an assistant that never asked for it; with an empty scope it would
// grant nothing. This hook ships a release before registrations can hold
// mcp:write, so a server still running the older release keeps the read-only
// default while it serves registrations the newer one widened, during a rolling
// deploy or after a rollback. An assistant asks for write access by naming
// mcp:write, as the MCP server's challenge says to, and a scope the request
// names is left as it is.
//
// The authorization request may arrive as a query (GET) or a form (POST); what
// it names is signed into the query that sign-in, the project picker and consent
// carry, as with oauthDefaultResource. Both hooks return the whole query and the
// later one's values win, so this one runs after it: otherwise the empty scope
// the resource hook copies would replace the one filled in here.
export const oauthDefaultScope = () => {
  const scope = MCP_OAUTH_SCOPES.join(" ");
  return {
    id: "oauth-default-scope",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/oauth2/authorize",
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.method === "POST") {
              if (namesNoScope(ctx.body?.scope)) {
                return { context: { body: { ...ctx.body, scope } } };
              }
            } else if (namesNoScope(ctx.query?.scope)) {
              return { context: { query: { ...ctx.query, scope } } };
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
};
