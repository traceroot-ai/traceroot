import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isBillingEnabled } from "@traceroot/core";
import { redeem, OfferError } from "@traceroot/core/redeem";
import { getRequestSession } from "@/lib/request-session";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { checkMintRateLimit, rateLimitClientKey } from "@/lib/mint-rate-limit";

const workspaceId = z.string().min(1).max(128);
const schema = z.discriminatedUnion("action", [
  z.strictObject({ workspaceId, action: z.literal("check") }),
  z.strictObject({ workspaceId, action: z.literal("preview"), code: z.string().min(1).max(128) }),
  z.strictObject({
    workspaceId,
    action: z.literal("continue"),
    review: z.string().regex(/^[a-f0-9-]{36}\.[a-f0-9]{64}$/),
  }),
  z.strictObject({ workspaceId, action: z.literal("resume"), attempt: z.uuid() }),
  z.strictObject({ workspaceId, action: z.literal("release"), attempt: z.uuid() }),
]);

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function handlePOST(req: NextRequest) {
  if (!isBillingEnabled()) return reply({ error: "Billing disabled." }, 404);
  const session = await getRequestSession();
  if (!session?.user.id) return reply({ error: "Please sign in again." }, 401);
  const userId = session.user.id;
  const base = process.env.BETTER_AUTH_URL?.trim() || "http://localhost:3000";
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(base).origin;
  } catch {
    return reply({ error: "Invalid request." }, 403);
  }
  if (
    req.headers.get("origin") !== expectedOrigin ||
    req.nextUrl.search ||
    req.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    return reply({ error: "Invalid request." }, 403);
  const input = schema.safeParse(await req.json().catch(() => null));
  if (!input.success) return reply({ error: "Check your selection and code." }, 400);
  const action = input.data.action === "check" ? "check" : "offer";
  if (
    !checkMintRateLimit(
      "redeem:" + action + ":user:" + userId,
      action === "check" ? 100 : 20,
      60000,
    ) ||
    !checkMintRateLimit("redeem:" + action + ":ip:" + rateLimitClientKey(req.headers), 200, 60000)
  )
    return reply({ error: "Too many attempts. Wait a minute and retry." }, 429);
  try {
    return reply(await redeem({ workspaceId: input.data.workspaceId, userId }, input.data));
  } catch (error) {
    if (error instanceof OfferError) return reply({ error: error.message }, 409);
    return reply({ error: "Could not verify eligibility. Try again later." }, 503);
  }
}
export const POST = withImpersonationPolicy(handlePOST);
