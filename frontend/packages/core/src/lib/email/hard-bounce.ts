import { createHmac, hkdfSync } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { normalizeEmail, unsubscribeSecrets } from "./unsubscribe.ts";

type BounceClient = Pick<PrismaClient, "productEmailBounce">;

// Derive distinct keys from the product mail keyring. A stored identifier must
// never be usable as an unsubscribe signature. Keep +tags intact.
function bounceKeys(env: NodeJS.ProcessEnv) {
  const secrets = unsubscribeSecrets(env);
  if (!secrets.length) throw new Error("Missing product email signing secret");
  return secrets.map((secret) =>
    Buffer.from(hkdfSync("sha256", secret, "", "traceroot-email-bounce", 32)),
  );
}

function identifier(email: string, key: Buffer): string {
  return createHmac("sha256", key).update(normalizeEmail(email)).digest("hex");
}

// Stamp with the current key, but accept existing snapshots during rotation.
export function addressHashes(email: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return bounceKeys(env).map((key) => identifier(email, key));
}

async function storedHash(db: BounceClient, hashes: string[]) {
  for (const addressHash of hashes) {
    const row = await db.productEmailBounce.findUnique({
      where: { addressHash },
      select: { addressHash: true },
    });
    if (row) return addressHash;
  }
  return null;
}

export async function hasHardBounce(db: BounceClient, email: string, env?: NodeJS.ProcessEnv) {
  return (await storedHash(db, addressHashes(email, env))) !== null;
}

// Replays and pending removals must keep targeting the same row during rotation.
export async function bounceRecordKey(db: BounceClient, email: string, env?: NodeJS.ProcessEnv) {
  const [current, ...previous] = addressHashes(email, env);
  return (await storedHash(db, previous)) ?? current;
}

// Keep blocked users out of the limited batch. Compare only pending addresses
// in the application so the signing keys never enter SQL or query logs.
export async function bouncedUserIds(
  db: Pick<PrismaClient, "productEmailBounce" | "user">,
  pending: Prisma.UserWhereInput,
  env: NodeJS.ProcessEnv,
) {
  const rows = await db.productEmailBounce.findMany({ select: { addressHash: true } });
  const blocked = new Set(rows.map((row) => row.addressHash));
  const ids: string[] = [];
  if (!blocked.size) return ids;
  const keys = bounceKeys(env);
  const pageSize = 500;
  let after: string | undefined;
  for (;;) {
    const page: { id: string; email: string }[] = await db.user.findMany({
      where: after ? { AND: [pending, { id: { gt: after } }] } : pending,
      select: { id: true, email: true },
      orderBy: { id: "asc" },
      take: pageSize,
    });
    for (const { id, email } of page) {
      if (keys.some((key) => blocked.has(identifier(email, key)))) ids.push(id);
    }
    if (page.length < pageSize) return ids;
    after = page[page.length - 1].id;
  }
}

export async function recordHardBounce(db: BounceClient, email: string, providerId: string) {
  // Retain the first provider ID for diagnostics, even on duplicate events.
  await db.productEmailBounce.createMany({
    data: [{ addressHash: await bounceRecordKey(db, email), providerId }],
    skipDuplicates: true,
  });
}
