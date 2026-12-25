import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@traceroot/core";
import { writeAudit, type AuditEntry } from "./audit";

/**
 * The audit row's provenance columns against a real, migrated Postgres: an mcp
 * write keeps the assistant's OAuth client, every other row leaves the column
 * null. writeAudit swallows a failed insert, so a missing column shows up here
 * as a missing row. Runs only when TEST_DATABASE_URL points at a throwaway,
 * migrated database:
 *
 *   cd frontend/packages/core && DATABASE_URL=<url> pnpm exec prisma migrate deploy
 *   cd frontend/ui && TEST_DATABASE_URL=<url> pnpm exec vitest run src/lib/write-services/audit.db.test.ts
 */
const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("audit rows on PostgreSQL", () => {
  let db: PrismaClient;
  const resourceIds: string[] = [];

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: databaseUrl });
  });

  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { resourceId: { in: resourceIds } } });
    await db.$disconnect();
  });

  async function write(provenance: Pick<AuditEntry, "transport" | "oauthClientId">) {
    const resourceId = `audit-db-${crypto.randomUUID()}`;
    resourceIds.push(resourceId);
    await writeAudit(db, {
      actorUserId: "audit-db-user",
      operation: "create_widget",
      resourceType: "widget",
      resourceId,
      projectId: "audit-db-project",
      summary: {},
      ...provenance,
    });
    return db.auditLog.findFirst({
      where: { resourceId },
      select: { transport: true, oauthClientId: true, agentSessionId: true },
    });
  }

  it("stores the OAuth client of an mcp write", async () => {
    expect(await write({ transport: "mcp", oauthClientId: "client-1" })).toEqual({
      transport: "mcp",
      oauthClientId: "client-1",
      agentSessionId: null,
    });
  });

  it("leaves the client null on a public-api row", async () => {
    expect(await write({ transport: "public-api" })).toEqual({
      transport: "public-api",
      oauthClientId: null,
      agentSessionId: null,
    });
  });
});
