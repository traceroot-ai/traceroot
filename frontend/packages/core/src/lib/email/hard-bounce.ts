import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { normalizeEmail } from "./unsubscribe.ts";

type BounceClient = Pick<PrismaClient, "productEmailBounce">;

// Match the address used by the provider. Never strip a +tag or follow a user's address change.
function addressHash(email: string): string {
  return createHash("sha256").update(normalizeEmail(email)).digest("hex");
}

export function hardBounce(db: BounceClient, email: string) {
  return db.productEmailBounce.findUnique({
    where: { addressHash: addressHash(email) },
    select: { removalPending: true },
  });
}

export async function hasHardBounce(db: BounceClient, email: string): Promise<boolean> {
  return (await hardBounce(db, email)) !== null;
}

export async function markRemovalPending(db: BounceClient, email: string, removalPending: boolean) {
  await db.productEmailBounce.update({
    where: { addressHash: addressHash(email) },
    data: { removalPending },
  });
}

// Keep permanent failures out of the limited newsletter batch. Match the current address
// so correcting a typo restores eligibility. Pending removals still need a turn.
export async function bouncedUserIds(db: Pick<PrismaClient, "$queryRaw">) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM users u JOIN product_email_bounces b
      ON b.address_hash = encode(sha256(convert_to(lower(trim(u.email)), 'UTF8')), 'hex')
    WHERE NOT b.removal_pending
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
