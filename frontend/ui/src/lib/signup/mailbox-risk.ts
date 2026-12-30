import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { z } from "zod";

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
      signal: AbortSignal.timeout(5000),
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
const spend = `
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 600)
if redis.call('ZCARD', KEYS[1]) >= 30 then return 0 end
redis.call('ZADD', KEYS[1], now, ARGV[1])
redis.call('EXPIRE', KEYS[1], 600)
return 1
`;

export async function screenMailbox(
  db: Redis,
  prefix: string,
  recipient: string,
  email: string,
  apiKey: string,
  highRisk: boolean,
) {
  // A missing result still applies if a retry comes from a different network.
  const key = prefix + "screen:" + recipient;
  const cached = await db.get(key);
  if (cached === "missing") return "missing";
  if (cached === "pending") return "busy";
  if (cached || !highRisk) return "pass";
  if (!(await db.set(key, "pending", "EX", 15, "NX"))) return "busy";
  if (!(await db.eval(spend, 1, prefix + "checks", randomUUID()))) return "busy";
  const status = await checkMailbox(email, apiKey);
  await db.set(key, status, "EX", status === "unknown" ? 60 : 600);
  return status;
}
