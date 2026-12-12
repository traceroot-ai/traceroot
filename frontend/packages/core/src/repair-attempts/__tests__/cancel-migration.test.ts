/**
 * The cancel-request migration runs during a rolling deploy, under services built
 * before it, so it may only add nullable columns to repair_attempts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS = join(import.meta.dirname, "../../../prisma/migrations");
const NAME = "20261212000000_repair_attempt_cancel";

function sql(): string {
  return readFileSync(join(MIGRATIONS, NAME, "migration.sql"), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
}

describe("repair attempt cancel migration", () => {
  it("only adds nullable columns to repair_attempts", () => {
    expect(sql()).toBe(
      'ALTER TABLE "repair_attempts" ADD COLUMN "cancel_requested_at" TIMESTAMP(6), ' +
        'ADD COLUMN "cancel_requested_by" VARCHAR;',
    );
  });
});
