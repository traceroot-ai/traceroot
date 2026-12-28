/**
 * The repair pages run in the browser, and `@traceroot/core/repair-attempts`
 * reaches server-only modules (node:crypto, the database client). Browser code
 * may take only its types.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const BROWSER_FILES = [
  ...sources(path.join(SRC, "features/repairs")),
  ...sources(path.join(SRC, "app/projects/[projectId]/repairs")),
  path.join(SRC, "lib/repairs/candidate-review.ts"),
];

describe("repair code that runs in the browser", () => {
  it("covers the repair feature, its page and the review types", () => {
    expect(BROWSER_FILES.length).toBeGreaterThan(5);
  });

  it.each(BROWSER_FILES.map((f) => [path.relative(SRC, f), f]))(
    "%s imports only types from the repair module",
    (_name, file) => {
      const source = readFileSync(file, "utf8");
      const imports =
        source.match(/import\s[^;]*?from\s+"@traceroot\/core\/repair-attempts"/g) ?? [];
      for (const statement of imports) expect(statement).toMatch(/^import type\s/);
      expect(source).not.toMatch(/import\(\s*"@traceroot\/core\/repair-attempts"\s*\)/);
    },
  );
});
