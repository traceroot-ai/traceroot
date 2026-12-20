import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import type { SessionWithImpersonatedBy } from "better-auth/plugins";

// Connecting an assistant hands a project's data to another system, so it is not
// something a support employee can do while impersonating a customer.
export function assertNotImpersonating(
  session: Partial<SessionWithImpersonatedBy> | null | undefined,
): void {
  if (session?.impersonatedBy) {
    throw new APIError("FORBIDDEN", {
      message: "Exit impersonation before connecting an assistant",
    });
  }
}

export const isOAuthProviderPath = (path: string | undefined): boolean =>
  typeof path === "string" && path.startsWith("/oauth2/");

// Our own API routes are wrapped by the impersonation policy, but better-auth's
// OAuth endpoints (authorize, consent, continue, the consent list) are not. This
// refuses every one of them to an impersonated session. The provider can also
// start an authorization after a sign-in, outside /oauth2/; postLogin's
// shouldRedirect (provider-options.ts) refuses that one.
// Calls with no session (a client registering, or exchanging a code at the token
// endpoint) are not the user acting and pass through.
export const oauthImpersonationGuard = () =>
  ({
    id: "oauth-impersonation-guard",
    hooks: {
      before: [
        {
          matcher: (context) => isOAuthProviderPath(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            assertNotImpersonating((await getSessionFromCtx(ctx))?.session);
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
