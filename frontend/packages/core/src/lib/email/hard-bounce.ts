import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { normalizeEmail } from "./unsubscribe.ts";

type BounceClient = Pick<PrismaClient, "productEmailBounce">;

// Match the address used by the provider. Never strip a +tag or follow a user's address change.
export function addressHash(email: string): string {
  return createHash("sha256").update(normalizeEmail(email)).digest("hex");
}

export async function hasHardBounce(db: BounceClient, email: string): Promise<boolean> {
  const bounce = await db.productEmailBounce.findUnique({
    where: { addressHash: addressHash(email) },
    select: { addressHash: true },
  });
  return bounce !== null;
}

// Keep permanent failures out of the limited newsletter batch. Match the current address
// so correcting a typo restores eligibility. Removals have their own queue.
export async function bouncedUserIds(db: Pick<PrismaClient, "$queryRaw">) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM users u JOIN product_email_bounces b
      ON b.address_hash = encode(sha256(convert_to(lower(trim(u.email)), 'UTF8')), 'hex')
  `;
  return rows.map((row) => row.id);
}

export async function recordHardBounce(db: BounceClient, email: string, providerId: string) {
  // Both duplicate webhooks and a second bounce at the same address have the same effect.
  await db.productEmailBounce.createMany({
    data: [{ addressHash: addressHash(email), providerId }],
    skipDuplicates: true,
  });
}
