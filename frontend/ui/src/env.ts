import { z } from "zod";
import { PUBLISHED_SECRET_PLACEHOLDERS } from "@traceroot/core/agent-service";
import { invalidTrustedProxyCidrs } from "@/lib/trusted-proxies";

// Deliberately no .trim() transform: this exact string is compared against the
// Python services' copy, so normalizing it here alone would break every internal
// request when an operator's value carries stray whitespace. Blankness is
// checked without changing the value.
export const authSecret = () =>
  z
    .string()
    .refine((value) => value.trim().length > 0, { message: "must not be blank" })
    .refine((value) => !PUBLISHED_SECRET_PLACEHOLDERS.has(value.trim().toLowerCase()), {
      message:
        "value is a placeholder published in this repository; generate one with `openssl rand -hex 32`",
    });

const serverSchema = z.object({
  BETTER_AUTH_SECRET: authSecret(),
  TRACEROOT_MAIL_ENV: z.string().optional(),
  TRACEROOT_STAGING_EMAIL_ALLOWLIST: z.string().optional(),
  SIGNUP_MAILBOX_SCREENING_ENABLED: z.string().optional(),
  SIGNUP_ZEROBOUNCE_API_KEY: z.string().optional(),
  TURNSTILE_SECRET_KEY: z.string().optional(),
  TURNSTILE_SITE_KEY: z.string().optional(),
  SIGNUP_GUARD_REDIS_URL: z.string().optional(),
  SIGNUP_TRUST_INGRESS: z.string().optional(),
  BETTER_AUTH_URL: z.string().default("http://localhost:3000"),
  TRACEROOT_CLOUD_ENV: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.enum(["production", "staging"]).optional(),
  ),
  INTERNAL_API_SECRET: authSecret(),
  // The MCP server's URL, as assistants address it (for example
  // https://mcp.example.com/mcp). Setting it turns on the OAuth provider that lets
  // an assistant connect to a project; unset leaves the provider off. It is the
  // audience of the tokens issued, so it must match what the MCP server serves.
  // A blank value (what compose passes when it is unset) means off, like unset.
  MCP_RESOURCE_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  // "true" registers the listed assistants' metadata documents as public clients
  // (PKCE, no signature) when the document declares private_key_jwt but also
  // lists "none"; see lib/oauth/client-metadata-documents.ts. Anything else,
  // blank included, keeps the method each document declares.
  MCP_OAUTH_UNSIGNED_CLIENTS: z.string().default("false"),
  // Comma-separated CIDRs of proxies in front of this app, used to resolve the
  // real client address from x-forwarded-for. Blank means no trusted proxies
  // (better-auth's own default): only a single-entry header is trusted. See
  // lib/trusted-proxies.ts for why a default is not safe to guess. Validated
  // here so a typo fails when the config is parsed, with the entries named.
  AUTH_TRUSTED_PROXY_CIDRS: z
    .string()
    .default("")
    .superRefine((value, ctx) => {
      const invalid = invalidTrustedProxyCidrs(value);
      if (invalid.length > 0) {
        ctx.addIssue({
          code: "custom",
          message: `AUTH_TRUSTED_PROXY_CIDRS contains invalid CIDRs: ${invalid.join(", ")}`,
        });
      }
    }),
  AUTH_GOOGLE_CLIENT_ID: z.string().default(""),
  AUTH_GOOGLE_CLIENT_SECRET: z.string().default(""),
  AUTH_AGENTID_CLIENT_ID: z.string().default(""),
  AUTH_AGENTID_CLIENT_SECRET: z.string().default(""),
  AUTH_GITHUB_CLIENT_ID: z.string().default(""),
  AUTH_GITHUB_CLIENT_SECRET: z.string().default(""),
  TRACEROOT_SMTP_URL: z.string().optional(),
  TRACEROOT_SMTP_MAIL_FROM: z.string().optional(),
  NEXT_PUBLIC_APP_URL: z.string().default("http://localhost:3000"),
  NEXT_PUBLIC_LOGO_URL: z.string().optional(),
  // Billing toggle — set to "false" for self-hosted deployments to unlock all features
  ENABLE_BILLING: z.string().default("true"),
  // Loops toggle — off unless "true" (see lib/loops-enabled.ts)
  LOOPS_ENABLED: z.string().default("false"),
  TRACEROOT_EE_LICENSE_KEY: z.string().optional(),
  // Stripe Billing
  STRIPE_SECRET_KEY: z.string().default(""),
  STRIPE_WEBHOOK_SIGNING_SECRET: z.string().default(""),
  STRIPE_PRICE_ID_STARTER: z.string().default(""),
  STRIPE_PRICE_ID_PRO: z.string().default(""),
  // Encryption (BYOK)
  ENCRYPTION_KEY: z.string().length(64).optional(), // 64 hex chars = 256 bits
  // GitHub App
  GITHUB_APP_ID: z.string().default(""),
  GITHUB_APP_NAME: z.string().default(""),
  GITHUB_APP_PRIVATE_KEY: z.string().default(""),
  GITHUB_APP_CLIENT_ID: z.string().default(""),
  GITHUB_APP_CLIENT_SECRET: z.string().default(""),
  GITHUB_OAUTH_REDIRECT_URI: z.string().default("http://localhost:3000/api/github/callback"),
  // Slack App
  SLACK_CLIENT_ID: z.string().default(""),
  SLACK_CLIENT_SECRET: z.string().default(""),
  SLACK_STATE_SECRET: z.string().default(""),
  SLACK_REDIRECT_URI: z.string().default("http://localhost:3000/api/slack/oauth/callback"),
  // The public demo workspace: every user joins it as a VIEWER. Unset means no
  // demo workspace (self-hosted). See lib/demo-workspace.ts.
  DEMO_WORKSPACE_ID: z.string().trim().optional(),
  // Slack incoming webhook for the "new user registered" notice; unset means no post.
  TRACEROOT_SIGNUP_SLACK_WEBHOOK_URL: z.string().optional(),
  // Not Slack: receives a signed JSON event per sign-up (lib/signup/signup-webhook.ts).
  // Nothing is sent unless the secret below is set too.
  TRACEROOT_SIGNUP_WEBHOOK_URL: z.string().optional(),
  // HMAC-SHA256 key for that event's X-TraceRoot-Signature, used exactly as set.
  TRACEROOT_SIGNUP_WEBHOOK_SECRET: z.string().optional(),
  // The lead service's one credential, for the internal endpoints it calls:
  // POST /api/internal/follow-ups/pause (pause or resume a person's follow-up
  // emails) and POST /api/internal/workspace-members/check (whether someone is
  // still a workspace member). Deliberately not INTERNAL_API_SECRET, which can
  // act as any user. Blank: those endpoints are off.
  LIFECYCLE_PAUSE_SECRET: z.string().default(""),
  // Server-side read of a new user's PostHog person (city, device, referrer) for the Slack post
  POSTHOG_PERSONAL_API_KEY: z.string().optional(),
  POSTHOG_PROJECT_ID: z.string().optional(),
  POSTHOG_API_HOST: z.string().default("https://us.posthog.com"),
});

export const env = serverSchema.parse(process.env);
if (
  env.TRACEROOT_CLOUD_ENV &&
  (env.TURNSTILE_SITE_KEY?.trim() ||
    env.TURNSTILE_SECRET_KEY?.trim() ||
    env.SIGNUP_ZEROBOUNCE_API_KEY?.trim())
) {
  if (
    !env.SIGNUP_GUARD_REDIS_URL?.trim() ||
    !env.TURNSTILE_SITE_KEY?.trim() ||
    !env.TURNSTILE_SECRET_KEY?.trim()
  ) {
    throw new Error("Cloud verification requires both Turnstile keys and SIGNUP_GUARD_REDIS_URL");
  }
}
