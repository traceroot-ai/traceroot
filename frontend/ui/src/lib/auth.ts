import { queueAfterTransactionHook } from "@better-auth/core/context";
import { verificationCaptcha } from "@/lib/signup/verification-captcha";
import { verificationLimiter } from "@/lib/signup/verification-limit";
import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { after } from "next/server";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { admin, deviceAuthorization, genericOAuth, jwt } from "better-auth/plugins";
import { prisma } from "@traceroot/core";
import { env } from "@/env";
import { DEVICE_CLIENT_IDS } from "@/lib/auth-clients";
import { generateUserCode } from "@/lib/device-user-code";
import { mcpOAuthPlugins } from "@/lib/oauth/plugins";
import { trustedProxyCidrs } from "@/lib/trusted-proxies";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements, adminAc } from "better-auth/plugins/admin/access";
import { supportPlugin } from "@/lib/support/auth-plugin";
import { captureServerEvent } from "@/lib/posthog-server";
import { onEmailVerified, onUserCreated } from "@/lib/signup/on-user-created";
import {
  isVerificationMailConfigured,
  sendVerificationEmail,
} from "@/lib/signup/verification-email";
import { sendPasswordResetEmail } from "@/lib/email/send-password-reset-email";
import { refuseResetWithUnprovenIdentities } from "@/lib/auth-recovery";
import { signupAttributionProperties } from "@/lib/signup/attribution";
import { signupEmailPolicyHook } from "@/lib/signup/email-policy-hook";
import { refuseUnverifiedGitHubSignUp } from "@/lib/signup/verified-social-email";
import { isCloud } from "@/lib/server/cloud";
import { ensureDemoMembership } from "@/lib/demo-workspace";
import { agentIdProvider } from "@/lib/agentid";
import {
  AGENTID_PROVIDER_ID,
  configuredSocialProviders,
  socialProviderOptions,
} from "@/lib/social-providers";
import {
  SESSION_EXPIRES_IN_SECONDS,
  SESSION_FRESH_AGE_SECONDS,
  SESSION_UPDATE_AGE_SECONDS,
} from "@/lib/session-config";

const ac = createAccessControl(defaultStatements);

const verification = verificationLimiter(env);
const emailPolicy = signupEmailPolicyHook(isCloud());

// Email/password accounts must prove the address before they can sign in, but
// only where a verification link can be delivered: without mail configured
// (typical for self-hosting) the requirement would lock every new account out.
const requireEmailVerification = isVerificationMailConfigured();
if (!requireEmailVerification) {
  console.warn(
    "[auth] email verification is off: set RESEND_API_KEY and TRACEROOT_SMTP_MAIL_FROM (or TRACEROOT_UPDATES_EMAIL_FROM) to require it",
  );
}

export const auth = betterAuth({
  database: prismaAdapter(prisma, {
    provider: "postgresql",
    transaction: true,
  }),

  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,

  // Failed OAuth callbacks land on the app's error page, not better-auth's.
  onAPIError: { errorURL: new URL("/auth/error", env.BETTER_AUTH_URL).toString() },

  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    requireEmailVerification,
    // better-auth gives known and unknown emails the same answer, but only known
    // ones reach this callback. Rendering or sending the email here would make
    // their responses slower and reveal which addresses have accounts, so all of
    // that work waits until the response has been sent.
    sendResetPassword: async ({ user, url }) => {
      after(() =>
        sendPasswordResetEmail({ to: user.email, resetUrl: url }).catch((error) =>
          console.error("[auth] password reset email failed:", error),
        ),
      );
    },
    revokeSessionsOnPasswordReset: true,
  },

  emailVerification: {
    // Sign-up runs inside a transaction. Register after() only once it commits,
    // so a rollback sends nothing and a slow mail provider cannot delay sign-up.
    // For resends outside a transaction the hook runs immediately.
    sendVerificationEmail: ({ user, url }) =>
      queueAfterTransactionHook(async () => {
        after(async () => {
          if (verification && !(await verification.allowDelivery(user.email))) return;
          await sendVerificationEmail({ user, url });
        });
      }),
    // With the shared limit enabled, resending is an explicit action.
    sendOnSignIn: !verification,
    autoSignInAfterVerification: true,
    expiresIn: 60 * 60 * 24,
    // The welcome and Slack notice held back at creation go out now. Not
    // awaited: better-auth awaits this inside the verify request.
    afterEmailVerification: async (user) => {
      onEmailVerified({
        id: user.id,
        email: user.email,
        name: user.name ?? null,
        createdAt: user.createdAt,
      }).catch((error) => console.error("[signup] verified follow-up failed:", error));
    },
  },

  // A reset link does not recover an account with a sign-in identity that
  // never proved the mailbox; see lib/auth-recovery.ts. Read-only.
  hooks: {
    after: verification?.after,
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/change-password") {
        // Revocation is server policy, even when the caller explicitly opts out.
        return { context: { body: { ...ctx.body, revokeOtherSessions: true } } };
      }
      await refuseResetWithUnprovenIdentities(ctx);
      return verification?.before(ctx);
    }),
  },

  databaseHooks: {
    user: {
      create: {
        before: async (user, context) => {
          await refuseUnverifiedGitHubSignUp(user, context ?? null);
          await emailPolicy?.(user, context ?? null);
        },
        // better-auth awaits after-hooks and a throw propagates into the sign-up
        // response, so this calls without awaiting and the callee never rejects.
        after: async (user, context) => {
          const attribution = signupAttributionProperties(context);
          captureServerEvent(user.id, "user_signed_up", attribution);
          onUserCreated(
            { id: user.id, email: user.email, name: user.name ?? null, createdAt: user.createdAt },
            context ? { path: context.path, provider: context.params?.id, attribution } : null,
            { awaitingVerification: requireEmailVerification && !user.emailVerified },
          ).catch((error) => console.error("[signup] follow-up failed:", error));
        },
      },
    },
    session: {
      create: {
        // Each login re-checks the demo workspace membership, so users that
        // the backfill missed (or that were removed) join at their next login.
        // Not awaited, and ensureDemoMembership never rejects, so it cannot
        // slow down or break sign-in.
        after: async (session) => {
          void ensureDemoMembership(session.userId);
        },
      },
    },
  },

  socialProviders: socialProviderOptions(env),

  account: {
    accountLinking: {
      enabled: true,
      // A trusted provider is one whose *unverified* email addresses may still
      // be used as proof of ownership when linking into an account that already
      // exists: better-auth skips the `emailVerified` check on the incoming
      // profile for these. GitHub is deliberately absent. It serves the
      // account's primary address whether or not that address has been
      // confirmed, so trusting it would let anyone who adds a victim's address
      // to their own GitHub account sign in as that victim. Leaving it out
      // costs nothing a real user notices: a GitHub identity whose address *is*
      // verified still links (to an account whose own address is verified, see
      // below), and a first-time GitHub sign-in still creates an account either
      // way. account-linking.test.ts pins these.
      // Never add "agentid" either: a trusted provider links on email alone.
      trustedProviders: ["google"],
      // And no provider, trusted or not, links into an account whose own email
      // was never verified: otherwise whoever registered someone's address
      // with a password first would get that person's later social sign-in.
      // This is better-auth's default; it is set so that cannot change quietly.
      requireLocalEmailVerified: true,
    },
  },

  session: {
    // Rolling idle-timeout window (see session-config.ts). updateAge is set
    // explicitly rather than left to better-auth's default so the CLI mint
    // route can track the exact same slide cadence. Applies to every session,
    // browser included — a session unused for expiresIn must re-authenticate.
    expiresIn: SESSION_EXPIRES_IN_SECONDS,
    updateAge: SESSION_UPDATE_AGE_SECONDS,
    // Off — otherwise /list-sessions 403s for any session older than freshAge
    // (default 24h) and the Active Sessions revocation UI can't load. See
    // session-config.ts.
    freshAge: SESSION_FRESH_AGE_SECONDS,
  },

  advanced: {
    ipAddress: {
      // Resolves the caller from x-forwarded-for. Empty means only a
      // single-entry header is trusted; ranges switch it to walking the chain
      // from the right. See lib/trusted-proxies.ts for why that matters and
      // what configuring it costs.
      trustedProxies: trustedProxyCidrs(env.AUTH_TRUSTED_PROXY_CIDRS),
    },
  },

  rateLimit: {
    // Enabled automatically in production. `/device/code` is unauthenticated and
    // inserts a device_codes row on every call, so a loop would grow the table
    // unbounded — cap creation. The cap is keyed on the resolved client
    // address, so it is only per-caller when that address resolves; see
    // advanced.ipAddress above.
    //
    // Storage is per-instance memory: N replicas means N budgets per client and
    // a restart clears them. A coarse bound, not a cross-replica guarantee, so
    // the unforgeable per-address bound lives at the edge WAF.
    customRules: {
      "/device/code": { window: 60, max: 10 },
      // Unauthenticated, and inserts an oauth_clients row on every call, so it
      // is capped like /device/code above, but higher: a hosted assistant
      // registers a new client on every fresh connection, and many users of one
      // assistant reach us from the same few egress addresses.
      "/oauth2/register": { window: 60, max: 60 },
      // Code exchanges and refreshes. The provider's own default is 20 a minute
      // per address, and an assistant's users all refresh from its few egress
      // addresses, so one busy assistant would be throttled as a whole. A first
      // value to tune from the logs.
      "/oauth2/token": { window: 60, max: 120 },
    },
  },

  plugins: [
    admin({
      ac,
      roles: {
        admin: adminAc,
        support: ac.newRole({ user: ["list", "get", "impersonate"], session: [] }),
      },
      adminRoles: ["admin", "support"],
      impersonationSessionDuration: SESSION_EXPIRES_IN_SECONDS,
    }),
    supportPlugin(),
    // The CLI credential is a session token, but bearer() is deliberately NOT
    // enabled: it would let that token authenticate every /api/auth/* endpoint
    // and would expose session tokens to page JS on sign-in. The backend
    // introspects the token by a direct session lookup instead (see
    // internal-session.ts), so it never needs to ride the better-auth header.
    deviceAuthorization({
      expiresIn: "30m", // a sign-up round trip (not just sign-in) needs to fit in the window
      interval: "5s",
      generateUserCode,
      validateClient: (clientId) => DEVICE_CLIENT_IDS.has(clientId),
      verificationUri: "/device",
    }),
    // Signs the short-lived CLI access tokens. The CLI stores the long-lived
    // session token as a refresh credential and exchanges it (via
    // /api/cli/token) for a 10-minute EdDSA JWT that is the actual request
    // bearer; the Python backend verifies that JWT offline against /api/auth/jwks
    // (no per-request introspection for the identity check). Keys live in the
    // `jwks` table. bearer() stays off — the exchange route validates the
    // session by a direct lookup, so the session token never rides /api/auth.
    jwt({
      // Browser get-session must never mint an exportable customer JWT.
      disableSettingJwtHeader: true,
      jwt: { expirationTime: "10m" },
      jwks: { keyPairConfig: { alg: "EdDSA" } },
    }),
    ...verificationCaptcha(env),
    ...(configuredSocialProviders(env).includes(AGENTID_PROVIDER_ID)
      ? [genericOAuth({ config: [agentIdProvider(env)] })]
      : []),
    // Lets an assistant connect to the MCP server with a sign-in instead of a
    // pasted key. Off unless MCP_RESOURCE_URL is set. Its tokens are signed with
    // the key set above, so the backend verifies them offline the same way.
    ...(env.MCP_RESOURCE_URL
      ? mcpOAuthPlugins(env.MCP_RESOURCE_URL, {
          unsignedClients: env.MCP_OAUTH_UNSIGNED_CLIENTS === "true",
        })
      : []),
  ],
});

export type Session = typeof auth.$Infer.Session;
