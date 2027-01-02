import { createHmac, hkdfSync } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { normalizeEmail, unsubscribeSecrets } from "./unsubscribe.ts";

type BounceClient = Pick<PrismaClient, "productEmailBounce">;

export function isBounceCheckConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return unsubscribeSecrets(env).length > 0;
}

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

// Probe the address_hash primary key for this candidate page only. No signing
// key goes to Postgres and no unrelated recipients are loaded.
export async function bouncedUserIds(
  db: BounceClient,
  page: { id: string; email: string }[],
  env: NodeJS.ProcessEnv,
) {
  const keys = bounceKeys(env);
  const candidates = page.map(({ id, email }) => ({
    id,
    hashes: keys.map((key) => identifier(email, key)),
  }));
  const matches = await db.productEmailBounce.findMany({
    where: { addressHash: { in: candidates.flatMap(({ hashes }) => hashes) } },
    select: { addressHash: true },
  });
  const blocked = new Set(matches.map(({ addressHash }) => addressHash));
  return new Set(
    candidates.filter(({ hashes }) => hashes.some((hash) => blocked.has(hash))).map(({ id }) => id),
  );
}

export async function recordHardBounce(db: BounceClient, email: string, providerId: string) {
  // Retain the first provider ID for diagnostics, even on duplicate events.
  const production =
    process.env.TRACEROOT_CLOUD_ENV === "production" &&
    process.env.TRACEROOT_MAIL_ENV !== "staging";
  const segment = process.env.RESEND_NEWSLETTER_SEGMENT_ID?.trim();
  // Never infer a historical target from later deployment configuration.
  const intent = production
    ? {
        pendingRemovalEmail: normalizeEmail(email),
        pendingSegmentId: segment || null,
        nextRemovalAt: segment ? new Date() : null,
      }
    : {};
  await db.productEmailBounce.createMany({
    data: [{ addressHash: await bounceRecordKey(db, email), providerId, ...intent }],
    skipDuplicates: true,
  });
}
