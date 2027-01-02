import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";

export const UPDATE_CONSENT_PATH = "/oauth2/update-consent";

// The provider's update-consent endpoint sets a consent's scopes to any the
// assistant registered with. Registrations hold mcp:write (provider-options.ts),
// so it would let a connection make changes without the consent page, where the
// user turns on "Allow changes" for one project. It is refused: what a
// connection may do changes only when the user connects it again. Nothing in
// the app calls it; Connected assistants disconnects through its own route.
export const oauthConsentUpdateGuard = () =>
  ({
    id: "oauth-consent-update-guard",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === UPDATE_CONSENT_PATH,
          handler: createAuthMiddleware(async () => {
            throw new APIError("FORBIDDEN", {
              message: "Connect the assistant again to change what it may do",
            });
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
