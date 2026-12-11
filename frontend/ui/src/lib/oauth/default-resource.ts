import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";

// Grants whose tokens are for the MCP server: the code exchange and its refresh.
const USER_GRANTS = new Set(["authorization_code", "refresh_token"]);

/** Whether a request names a resource (RFC 8707): one value or several. */
export const namesResource = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : typeof value === "string" && value !== "";

/** Whether a token request of this grant, naming `resource`, should be given the MCP server. */
export const needsDefaultResource = (grantType: string | undefined, resource: unknown): boolean =>
  grantType !== undefined && USER_GRANTS.has(grantType) && !namesResource(resource);

// The resource parameter (RFC 8707) is what makes the provider issue a JWT whose
// `aud` is the MCP server; without it the token is opaque and the API cannot
// verify it, so every tool call would fail. Not every assistant sends it, and the
// MCP server is the only resource there is, so a request that names none is
// taken to name that one. A request that names a different resource is left as
// it is, and the provider refuses it.
//
// The authorization request may arrive as a query (GET) or a form (POST). What it
// names is carried through sign-in, the project picker and consent in the signed
// query, and stored with the code, so the token request inherits it as well. The
// token request itself is handled with the other token endpoint work in
// plugins.ts, using needsDefaultResource.
export const oauthDefaultResource = (resource: string) =>
  ({
    id: "oauth-default-resource",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/oauth2/authorize",
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.method === "POST") {
              if (!namesResource(ctx.body?.resource)) {
                return { context: { body: { ...ctx.body, resource } } };
              }
            } else if (!namesResource(ctx.query?.resource)) {
              return { context: { query: { ...ctx.query, resource } } };
            }
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
