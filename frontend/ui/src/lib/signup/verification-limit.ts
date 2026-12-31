// Verification sends have a shared budget independent of Better Auth's
// per-route limits. The database that owns sessions stays unchanged.
import { createHmac, randomUUID } from "node:crypto";
import { getIPFromHeader, isValidIP } from "@better-auth/core/utils/ip";
import type { GenericEndpointContext } from "@better-auth/core";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import Redis from "ioredis";
import { z } from "zod";
import { limitsEnabled } from "./captcha";
import { signupEmailError } from "./email-policy";
import { screenMailbox } from "./mailbox-risk";

export const verificationPaths = ["/sign-up/email", "/send-verification-email"];

// Use the Redis clock and one atomic operation so parallel replicas cannot
// both reserve the last slot. A failed provider attempt still consumes it.
const reserve = `
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 3600)
if redis.call('ZCARD', KEYS[1]) >= 3 or
   redis.call('ZCOUNT', KEYS[1], '(' .. (now - 60), '+inf') > 0 then
  return 0
end
redis.call('ZADD', KEYS[1], now, ARGV[1])
redis.call('EXPIRE', KEYS[1], 3600)
return 1
`;

// Keep only the last hour of distinct recipients for an origin. Returning
// to the same address should not penalize a shared office network.
const originWindow = `
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 3600)
if redis.call('ZCARD', KEYS[1]) >= 10 and not redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  return -1
end
redis.call('ZADD', KEYS[1], now, ARGV[1])
redis.call('EXPIRE', KEYS[1], 3600)
return redis.call('ZCOUNT', KEYS[1], '(' .. (now - 600), '+inf')
`;

// A distributed burst can stay under every single IP limit. Bound the
// cardinality even during a surge. Emit at most one warning per ten minutes.
const siteWindow = `
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 600)
redis.call('ZADD', KEYS[1], now, ARGV[1])
redis.call('ZREMRANGEBYRANK', KEYS[1], 0, -32)
redis.call('EXPIRE', KEYS[1], 600)
return redis.call('ZCARD', KEYS[1])
`;

type Config = {
  SIGNUP_TRUST_INGRESS?: string;
  SIGNUP_GUARD_REDIS_URL?: string;
  TRACEROOT_MAIL_ENV?: string;
  TRACEROOT_STAGING_EMAIL_ALLOWLIST?: string;
  SIGNUP_ZEROBOUNCE_API_KEY?: string;
  TRACEROOT_CLOUD_ENV?: string;
  BETTER_AUTH_SECRET: string;
};

export function verificationLimiter(config: Config, existing?: Redis) {
  if (!limitsEnabled(config)) return null;
  const cloud = config.TRACEROOT_CLOUD_ENV;
  const mail = config.TRACEROOT_MAIL_ENV?.trim();
  const apiKey =
    (cloud === "production" || cloud === "staging") && (!mail || mail === cloud)
      ? config.SIGNUP_ZEROBOUNCE_API_KEY?.trim()
      : undefined;
  // Screening happens before the mail transport can enforce its recipient list.
  // Exercise the real provider on staging fixtures only, even on a quiet network.
  const staging = config.TRACEROOT_CLOUD_ENV === "staging";
  const testRecipients = new Set(
    config.TRACEROOT_STAGING_EMAIL_ALLOWLIST?.split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => /^[a-z0-9._+-]+@traceroot\.ai$/.test(entry)),
  );
  const prefix = "traceroot:" + config.TRACEROOT_CLOUD_ENV + ":verification:";
  const digest = (value: string) =>
    createHmac("sha256", config.BETTER_AUTH_SECRET)
      .update(prefix + value)
      .digest("hex");
  let connection = existing;
  const client = () => {
    if (!connection) {
      connection = new Redis(config.SIGNUP_GUARD_REDIS_URL!.trim(), {
        connectTimeout: 1500,
        commandTimeout: 2000,
        maxRetriesPerRequest: 1,
        autoResendUnfulfilledCommands: false,
      });
      // Surface one sanitized error from the failed operation, never a connection URL.
      connection.on("error", () => {});
    }
    return connection;
  };
  // Include the bounded vendor lookup and the auth library's 500 ms resend
  // floor in one deadline. Never serialize the library's real or synthetic user.
  const deadlines = new WeakMap<Request, number>();
  async function pending(ctx: GenericEndpointContext) {
    const deadline = ctx.request && deadlines.get(ctx.request);
    if (deadline)
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));
    return ctx.path === "/sign-up/email" ? { token: null } : { status: true };
  }
  const before = async (ctx: GenericEndpointContext) => {
    if (!verificationPaths.includes(ctx.path)) return;
    const parsed = z.email().safeParse(ctx.body?.email);
    if (!parsed.success) return; // the endpoint rejects malformed input
    const email = parsed.data.toLowerCase();
    const tracking = ctx.context.options.advanced?.ipAddress;
    const forwarded = ctx.request?.headers.get("x-forwarded-for");
    // A CIDR list describes hops, but cannot authenticate the peer of a Fetch request.
    const ip =
      config.SIGNUP_TRUST_INGRESS === "true" &&
      !tracking?.disableIpTracking &&
      forwarded &&
      forwarded.split(",").every((hop) => isValidIP(hop.trim()))
        ? getIPFromHeader(forwarded, tracking)
        : null;
    const signup = ctx.path === "/sign-up/email";
    const password = ctx.body?.password;
    const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
    // Leave invalid input to the endpoint's normal validation.
    const validSignup =
      !signup ||
      (typeof password === "string" &&
        password.length >= minPasswordLength &&
        password.length <= maxPasswordLength &&
        typeof ctx.body.name === "string");
    const screened =
      apiKey &&
      validSignup &&
      ctx.request &&
      ctx.context.options.emailAndPassword?.requireEmailVerification &&
      !signupEmailError(email) &&
      (!staging || testRecipients.has(email)) &&
      (signup || !(await getSessionFromCtx(ctx)));
    if (screened && ctx.request) deadlines.set(ctx.request, Date.now() + 1500);
    const recipient = digest("email:" + email);
    let originCount: number;
    let screening: Awaited<ReturnType<typeof screenMailbox>> | undefined;
    try {
      const db = client();
      // An unresolved origin still gets a shared limit. Never substitute
      // untrusted forwarding headers for the framework's resolved address.
      const originKey = prefix + "ip:" + digest("ip:" + (ip ?? "unresolved"));
      originCount = Number(await db.eval(originWindow, 1, originKey, recipient));
      const surge =
        originCount >= 0 && Number(await db.eval(siteWindow, 1, prefix + "site", recipient)) > 30;
      if (surge && (await db.set(prefix + "warn", "1", "EX", 600, "NX"))) {
        console.warn("[signup] verification request surge", {
          windowSeconds: 600,
          distinctRecipients: 31,
        });
      }
      if (apiKey && screened && originCount >= 0) {
        // Only a signal to check, never grounds to deny an address on its own.
        // A site-wide spike alone must neither disclose ordinary addresses
        // to the provider nor block them when the paid budget is exhausted.
        const highRisk = staging || !ip || originCount > 5 || /\d{10,}@gmail\.com$/.test(email);
        screening = await screenMailbox(db, prefix, recipient, email, apiKey, highRisk);
      }
    } catch {
      console.error("[signup] verification limits unavailable");
      throw new APIError("SERVICE_UNAVAILABLE", {
        message: "Email verification is temporarily unavailable. Please try again shortly.",
      });
    }
    if (screening === "missing" || screening === "pending") {
      if (signup) await ctx.context.password.hash(password);
      return pending(ctx);
    }
    if (screening === "busy")
      throw new APIError("TOO_MANY_REQUESTS", {
        message: "Too many verification requests. Please try again later.",
      });
    if (originCount < 0)
      throw new APIError("TOO_MANY_REQUESTS", {
        message: "Too many email requests from this network. Please try again later.",
      });
  };
  const after = createAuthMiddleware(async (ctx) => {
    if (!ctx.request || !deadlines.has(ctx.request)) return;
    const result = ctx.context.returned;
    if (
      result &&
      typeof result === "object" &&
      (ctx.path === "/sign-up/email"
        ? "token" in result && result.token === null
        : "status" in result && result.status === true)
    )
      return pending(ctx);
  });
  return {
    before,
    after,
    async allowDelivery(email: string) {
      try {
        return (
          (await client().eval(
            reserve,
            1,
            prefix + "to:" + digest("email:" + email.trim().toLowerCase()),
            randomUUID(),
          )) === 1
        );
      } catch {
        console.error("[signup] cannot reserve a verification email");
        return false;
      }
    },
  };
}
