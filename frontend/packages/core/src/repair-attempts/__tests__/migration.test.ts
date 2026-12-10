/**
 * The repair attempts migration must be additive: services built before it run
 * against the migrated database during a rolling deploy, so it may only create its
 * own two tables and their indexes and constraints, never touch an existing table.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS = join(import.meta.dirname, "../../../prisma/migrations");
const NAME = "20261211000000_repair_attempts";
const OWN_TABLES = new Set(["repair_attempts", "repair_receipts"]);

function statements(): string[] {
  return readFileSync(join(MIGRATIONS, NAME, "migration.sql"), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

describe("repair attempts migration", () => {
  it("only creates its own tables, indexes and constraints", () => {
    const list = statements();
    expect(list.length).toBeGreaterThan(0);
    for (const sql of list) {
      const create = sql.match(/^CREATE TABLE "([a-z_]+)"/);
      const index = sql.match(/^CREATE (?:UNIQUE )?INDEX "[a-z_]+" ON "([a-z_]+)"/);
      const alter = sql.match(/^ALTER TABLE "([a-z_]+)" ADD CONSTRAINT "[a-z_]+" FOREIGN KEY/);
      const table = (create ?? index ?? alter)?.[1];
      expect(table, sql).toBeDefined();
      expect(OWN_TABLES.has(table!), sql).toBe(true);
    }
  });

  it("never drops, renames or alters a column", () => {
    const sql = statements().join("\n");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bRENAME\b/i);
    expect(sql).not.toMatch(/ALTER COLUMN|ADD COLUMN/i);
    expect(sql).not.toMatch(/ALTER TYPE/i);
  });
});
