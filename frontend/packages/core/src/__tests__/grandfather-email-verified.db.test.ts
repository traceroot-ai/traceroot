import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { expect, it } from "vitest";

const url = process.env.TEST_DATABASE_URL;

it.skipIf(!url)("keeps unverified provider-only addresses out of the email backfill", async () => {
  const migration = readFileSync(
    new URL(
      "../../prisma/migrations/20261103000000_grandfather_email_verified/migration.sql",
      import.meta.url,
    ),
    "utf8",
  );
  // Prisma runs the transaction. Exercise the migration's UPDATE against temporary tables only.
  const update = migration.match(/^UPDATE\b[^;]+;/m)?.[0];
  if (!update) throw new Error("Missing email verification backfill");
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL search_path = pg_temp`;
      await tx.$executeRaw`CREATE TEMP TABLE users (
        id text PRIMARY KEY, email text, email_verified boolean
      ) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE accounts (user_id text, provider_id text) ON COMMIT DROP`;
      await tx.$executeRaw`INSERT INTO users VALUES
        ('legacy', 'legacy@example.org', false),
        ('password', 'password@example.org', false),
        ('staff', 'staff@TraceRoot.AI', false),
        ('agent', 'agent@example.org', false),
        ('social', 'social@example.org', false),
        ('linked', 'linked@example.org', false),
        ('verified', 'verified@example.org', true)`;
      await tx.$executeRaw`INSERT INTO accounts VALUES
        ('password', 'credential'), ('staff', 'credential'), ('agent', 'agentid'),
        ('social', 'github'), ('linked', 'google'), ('linked', 'credential'), ('verified', 'google')`;

      await tx.$executeRawUnsafe(update);
      const verified = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE email_verified ORDER BY id`;
      expect(verified.map((row) => row.id)).toEqual(["legacy", "linked", "password", "verified"]);
    });
  } finally {
    await db.$disconnect();
  }
});
