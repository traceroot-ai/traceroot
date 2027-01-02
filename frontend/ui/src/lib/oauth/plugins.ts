import { cimd } from "@better-auth/cimd";
import { oauthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { z } from "zod";
import { mcpCimdOptions } from "@/lib/oauth/client-metadata-documents";
import { oauthConsentUpdateGuard } from "@/lib/oauth/consent-update-guard";
import { needsDefaultResource, oauthDefaultResource } from "@/lib/oauth/default-resource";
import { oauthDefaultScope } from "@/lib/oauth/default-scope";
import { oauthImpersonationGuard } from "@/lib/oauth/impersonation-guard";
import { mcpOAuthProviderOptions } from "@/lib/oauth/provider-options";
import { logRefreshTokenReuse } from "@/lib/oauth/refresh-reuse-log";
import { logTokenRequest, logTokenResult } from "@/lib/oauth/token-log";

// The token request fields read here (RFC 6749 §4.1.3 and §6, RFC 8707). A field
// of the wrong type reads as absent; the provider validates the request itself.
const tokenRequestSchema = z
  .object({
    grant_type: z.string().optional().catch(undefined),
    refresh_token: z.string().optional().catch(undefined),
    resource: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .catch(undefined),
  })
  .catch({});

// Our work on a token request, before the provider handles it: log it, log a
// reused refresh token while its row still exists, and name the MCP server as
// the resource when the client named none (see default-resource.ts). After it:
// log the answer (token-log.ts).
export const oauthTokenRequest = (resource: string) =>
  ({
    id: "oauth-token-request",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/oauth2/token",
          handler: createAuthMiddleware(async (ctx) => {
            logTokenRequest(ctx.body, ctx.headers);
            const request = tokenRequestSchema.parse(ctx.body);
            if (request.grant_type === "refresh_token" && request.refresh_token) {
              await logRefreshTokenReuse(request.refresh_token).catch((error) =>
                console.error("[oauth] refresh token reuse check failed:", error),
              );
            }
            if (needsDefaultResource(request.grant_type, request.resource)) {
              return { context: { body: { ...ctx.body, resource } } };
            }
          }),
        },
      ],
      after: [
        {
          matcher: (context) => context.path === "/oauth2/token",
          handler: createAuthMiddleware(async (ctx) => {
            logTokenResult(ctx.context.returned, ctx.body, ctx.headers);
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

/**
 * The better-auth plugins that let an assistant connect to the MCP server at
 * `resource` with a sign-in, in the order they run. Our hooks come before the
 * provider: the impersonation guard first, so an impersonated session is
 * refused before anything else happens, and the refusal of consent updates
 * (consent-update-guard.ts), then the hooks that complete or watch
 * the requests the provider is about to handle (the default scope after the
 * default resource; see default-scope.ts). The cimd plugin extends the provider,
 * so it comes after it.
 */
export function mcpOAuthPlugins(resource: string, options: { unsignedClients?: boolean } = {}) {
  return [
    oauthImpersonationGuard(),
    oauthConsentUpdateGuard(),
    oauthDefaultResource(resource),
    oauthDefaultScope(),
    oauthTokenRequest(resource),
    oauthProvider(mcpOAuthProviderOptions(resource)),
    // Accepts a client_id that is the URL of the assistant's metadata
    // document, so it can connect without registering first.
    cimd(mcpCimdOptions(undefined, options)),
  ];
}
