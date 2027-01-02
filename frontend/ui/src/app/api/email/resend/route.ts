import { Webhook } from "svix";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { readBodyLimited } from "@/lib/read-json-limited";
import {
  isNewsletterBroadcast,
  addressHashes,
  recordHardBounce,
  removeBouncedMember,
} from "@traceroot/core/email";

const bounce = z.object({
  email_id: z.string().uuid(),
  // Resend reports one recipient per event. Never suppress a whole envelope.
  to: z.tuple([z.string().trim().email()]),
  bounce: z.object({ type: z.string() }),
  broadcast_id: z.string().uuid().nullish(),
  tags: z.record(z.string(), z.string()).nullish(),
});

// Webhooks are account-wide. A matching email address alone cannot establish the environment.
async function belongsHere(data: z.infer<typeof bounce>, environment: string): Promise<boolean> {
  if (data.broadcast_id) return isNewsletterBroadcast(data.broadcast_id);
  // Verification emails bypass the product send ledger and carry an explicit deployment tag.
  if (data.tags?.template === "verify-email") {
    return data.tags.category === "transactional" && data.tags.traceroot_env === environment;
  }
  const email = data.to[0].toLowerCase();
  // The provider can deliver the webhook while sendOnce is still stamping its ID.
  // Read both cases together so the stamp cannot slip between the two lookups.
  const sends = await prisma.emailSend.findMany({
    where: {
      kind: "product",
      OR: [
        { providerId: data.email_id, sentAt: { not: null } },
        { sentAt: null, user: { email: { equals: email, mode: "insensitive" } } },
      ],
    },
    select: { sentAt: true, recipientHash: true },
    orderBy: { sentAt: { sort: "desc", nulls: "last" } },
    take: 2,
  });
  if (!sends.length) return false;
  if (!sends[0].sentAt) throw new Error("Delivery still in flight");
  if (sends[1]?.sentAt) return false;
  // Pre-migration sends have no snapshot. The signed, single-recipient event
  // and unique local provider ID identify the original address even after an edit.
  return sends[0].recipientHash === null || addressHashes(email).includes(sends[0].recipientHash);
}

export async function POST(request: Request) {
  const secret = process.env.RESEND_WEBHOOK_SECRET?.trim();
  const environment = process.env.TRACEROOT_CLOUD_ENV;
  if (
    !secret ||
    (environment !== "production" && environment !== "staging") ||
    (environment === "production" && process.env.TRACEROOT_MAIL_ENV === "staging")
  ) {
    return new Response(null, { status: 404 });
  }
  const id = request.headers.get("svix-id");
  const timestamp = request.headers.get("svix-timestamp");
  const signature = request.headers.get("svix-signature");
  if (!id || !timestamp || !signature) return new Response(null, { status: 400 });
  let event: { type?: unknown; data?: unknown };
  try {
    const body = await readBodyLimited(request, 256 * 1024);
    if (!body.ok) return new Response(null, { status: body.status });
    const raw = Buffer.from(body.bytes);
    new Webhook(secret).verify(raw, {
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": signature,
    });
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (event?.type !== "email.bounced") return new Response(null, { status: 204 });
  const parsed = bounce.safeParse(event.data);
  if (!parsed.success) return new Response(null, { status: 400 });
  const data = parsed.data;
  try {
    if (data.bounce.type === "Permanent" && (await belongsHere(data, environment))) {
      // Commit the local block first. A failed segment removal can then safely be retried.
      await recordHardBounce(prisma, data.to[0], data.email_id);
      if (!(await removeBouncedMember(prisma, data.to[0])))
        return new Response(null, { status: 503 });
    }
  } catch {
    // Resend retries non-2xx responses. Never log the payload, credentials or Prisma arguments.
    return new Response(null, { status: 503 });
  }
  return new Response(null, { status: 204 });
}
