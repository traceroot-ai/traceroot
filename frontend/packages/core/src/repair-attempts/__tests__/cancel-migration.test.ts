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
    const text = sql();
    expect(text).toMatch(/^ALTER TABLE "repair_attempts" ADD COLUMN/);
    const columns = [...text.matchAll(/ADD COLUMN "([a-z_]+)" ([A-Z]+(?:\(\d+\))?)([^,;]*)/g)];
    expect(columns.map((c) => c[1])).toEqual(["cancel_requested_at", "cancel_requested_by"]);
    for (const column of columns) expect(column[3]).not.toMatch(/NOT NULL|DEFAULT/i);
    expect(text).not.toMatch(/\bDROP\b|\bRENAME\b|ALTER COLUMN|ALTER TYPE|CREATE /i);
  });
});
