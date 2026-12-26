import type { OAuthOptions, Scope } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { assertNotImpersonating } from "@/lib/oauth/impersonation-guard";
import { MCP_GRANTABLE_SCOPES } from "@traceroot/core/oauth-scopes";
import { clearProjectSelection, readProjectSelection } from "@/lib/oauth/project-selection";
import { CONTINUE_PATH as OAUTH_CONTINUE_PAGE } from "@/lib/oauth/client-display";

export const OAUTH_SELECT_PROJECT_PAGE = "/oauth/select-project";
export const OAUTH_CONSENT_PAGE = "/oauth/consent";

// Options for better-auth's oauthProvider, for the MCP server at `resource`.
//
// Order of the flow: the assistant registers itself (dynamic registration), sends
// the user to /api/auth/oauth2/authorize, the user signs in (OAUTH_CONTINUE_PAGE
// sends them through the normal sign-in page and back), picks a project, consents,
// and the assistant exchanges the code (PKCE) for a token whose `aud` is the MCP
// server and whose `project_id` is the project picked. The picker runs on every
// authorization, so a user never grants a project they did not just choose.
export function mcpOAuthProviderOptions(resource: string) {
  return {
    loginPage: OAUTH_CONTINUE_PAGE,
    consentPage: OAUTH_CONSENT_PAGE,
    // An assistant may ask for write access (mcp:write); the consent page grants
    // it only when the user turns on "Allow changes". The resource's scopes cap
    // what a token can carry. Both are also stored in the database: the resource
    // row is seeded once and never updated from here, and a dynamic registration
    // keeps the scopes it registered with, so widening them needs a migration as
    // well (20261222000100_mcp_write_scope).
    scopes: MCP_GRANTABLE_SCOPES,
    resources: [
      { identifier: resource, name: "TraceRoot MCP", allowedScopes: MCP_GRANTABLE_SCOPES },
    ],
    // Metadata lists write access too, as the MCP server's does: some assistants
    // ask only for the scopes listed here. A sign-in that names no scope is
    // still given read access (default-scope.ts).
    advertisedMetadata: { scopes_supported: MCP_GRANTABLE_SCOPES },
    // Assistants cannot be pre-registered one by one: each registers itself the
    // first time a user adds the server. Registered clients are public (PKCE, no
    // secret) and can only ask for the scopes and resource above. Registration is
    // rate limited in auth.ts.
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    clientRegistrationDefaultScopes: MCP_GRANTABLE_SCOPES,
    clientRegistrationAllowedScopes: MCP_GRANTABLE_SCOPES,
    clientRegistrationDefaultResources: [resource],
    // Command-line and desktop assistants register a loopback (http://localhost,
    // http://127.0.0.1, http://[::1]) or custom-scheme callback and often leave
    // out application_type. Such a client is registered as native, which is what
    // those callbacks mean; any other plain-http callback is still refused.
    clientRegistrationDefaultApplicationType: "infer",
    // Refresh tokens rotate on every use, as the MCP authorization spec requires
    // for public clients. An assistant that lost the response to a refresh (a
    // dropped connection, a retry, a second session refreshing later) gets the
    // same response again for this many seconds. Two refreshes in the same
    // instant are not covered: the slower one is refused. Reusing a rotated token
    // after the window is treated as theft: the provider deletes every refresh
    // token the assistant holds for the user, and the grant check
    // (oauth-grant-access) then refuses the access tokens already issued. An
    // hour, the access token's lifetime, so a client that missed one rotation
    // keeps working until its next refresh. Every reuse is logged with its age
    // (refresh-reuse-log.ts) to check this against real clients.
    refreshTokenReuseInterval: 3600,
    postLogin: {
      page: OAUTH_SELECT_PROJECT_PAGE,
      // The first pass of every authorization asks the user to choose again. A
      // return from the picker is only trusted once the choice is on record: the
      // continue request is the client's to send, so it proves nothing by itself.
      // The impersonation check is here as well as in impersonation-guard.ts
      // because the provider also starts an authorization after any sign-in that
      // carries one (including starting an impersonation), on a path that guard
      // does not see; this is the first callback every such authorization runs.
      shouldRedirect: async ({ session, isContinuation }) => {
        assertNotImpersonating(session);
        if (!isContinuation) {
          await clearProjectSelection(session.id);
          return true;
        }
        return (await readProjectSelection(session.id)) === null;
      },
      // Runs on an /oauth2 endpoint or after shouldRedirect let the user through,
      // so an impersonated session has already been refused.
      consentReferenceId: async ({ session }) => {
        const projectId = await readProjectSelection(session.id);
        if (!projectId) {
          throw new APIError("BAD_REQUEST", { message: "Choose a project first" });
        }
        return projectId;
      },
    },
    // The project the user chose is the consent's reference. It is carried in the
    // token so the API can serve that project and no other.
    customAccessTokenClaims: ({ referenceId }) => (referenceId ? { project_id: referenceId } : {}),
  } satisfies OAuthOptions<Scope[]>;
}
