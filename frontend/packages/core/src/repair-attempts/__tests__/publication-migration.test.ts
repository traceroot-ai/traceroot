/**
 * The approval and publication migration runs during a rolling deploy, under
 * services built before it, so it may only add nullable columns to repair_attempts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS = join(import.meta.dirname, "../../../prisma/migrations");
const NAME = "20261227000000_repair_attempt_publication";

function sql(): string {
  return readFileSync(join(MIGRATIONS, NAME, "migration.sql"), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
}

describe("repair attempt approval and publication migration", () => {
  it("only adds nullable columns to repair_attempts", () => {
    expect(sql()).toBe(
      'ALTER TABLE "repair_attempts" ADD COLUMN "approved_by" VARCHAR, ' +
        'ADD COLUMN "approved_at" TIMESTAMP(6), ADD COLUMN "approval" JSONB, ' +
        'ADD COLUMN "publication" JSONB;',
    );
  });
});
