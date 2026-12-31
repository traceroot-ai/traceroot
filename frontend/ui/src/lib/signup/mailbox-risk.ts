import type { GenericEndpointContext } from "@better-auth/core";
import { getSessionFromCtx } from "better-auth/api";
import { signupEmailError } from "./email-policy";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { z } from "zod";

// Preserve endpoint validation and authenticated resend behavior before
// any early return based on an external verdict.
export async function isScreenable(ctx: GenericEndpointContext, email: string) {
  if (
    !ctx.request ||
    !ctx.context.options.emailAndPassword?.requireEmailVerification ||
    signupEmailError(email)
  )
    return false;
  if (ctx.path !== "/sign-up/email") return !(await getSessionFromCtx(ctx));
  const password = ctx.body?.password;
  const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
  return (
    typeof password === "string" &&
    password.length >= minPasswordLength &&
    password.length <= maxPasswordLength &&
    typeof ctx.body.name === "string"
  );
}

const responseSchema = z.object({
  address: z.string(),
  status: z.string(),
  sub_status: z.string().optional(),
});

export async function checkMailbox(email: string, apiKey: string) {
  try {
    const response = await fetch("https://api-us.zerobounce.net/v2/validate", {
      method: "POST",
      body: new URLSearchParams({ api_key: apiKey, email }),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(750),
    });
    if (response.ok) {
      const parsed = responseSchema.safeParse(await response.json());
      if (parsed.success && parsed.data.address.toLowerCase() === email) {
        if (parsed.data.status === "invalid" && parsed.data.sub_status === "mailbox_not_found")
          return "missing";
        return "pass";
      }
    }
  } catch {
    // Do not log provider errors, which can include the address or credentials.
  }
  console.warn("[signup] mailbox check unavailable");
  return "unknown";
}

// A provider credit is independent of an email send. Cap aggregate spend
// across all replicas, even if every address is new.
// Keep the existing spend key during rollout. Its entire name is also the
// hash tag for the lease, so both keys share one Redis slot.
const reserveCheck = `
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 600)
if ARGV[2] == '1' and redis.call('ZCARD', KEYS[1]) >= 30 then return 'busy' end
local cached = redis.call('GET', KEYS[2])
if cached == 'missing' then return 'missing' end
if cached == 'pass' or cached == 'unknown' then return 'pass' end
if cached then return 'pending' end
if ARGV[2] == '0' then return 'pass' end
redis.call('ZADD', KEYS[1], now, ARGV[1])
redis.call('EXPIRE', KEYS[1], 600)
redis.call('SET', KEYS[2], ARGV[1], 'EX', 15)
return 'check'
`;

const finishCheck = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

export async function screenMailbox(
  db: Redis,
  prefix: string,
  recipient: string,
  email: string,
  apiKey: string,
  highRisk: boolean,
): Promise<"pass" | "busy" | "pending" | "missing" | "unknown"> {
  const budget = prefix + "checks";
  const key = "{" + budget + "}:screen:" + recipient;
  const owner = randomUUID();
  const admission = await db.eval(reserveCheck, 2, budget, key, owner, highRisk ? 1 : 0);
  if (
    admission === "busy" ||
    admission === "pending" ||
    admission === "missing" ||
    admission === "pass"
  )
    return admission;
  if (admission !== "check") throw new Error("Unexpected mailbox reservation");
  const status = await checkMailbox(email, apiKey);
  const published = await db.eval(
    finishCheck,
    1,
    key,
    owner,
    status,
    status === "unknown" ? 60 : 600,
  );
  return published === 1 ? status : "pending";
}
