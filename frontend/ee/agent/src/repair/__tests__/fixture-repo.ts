/**
 * Test fixtures: a small repository that follows the repair recipe, packed the
 * way GitHub serves a commit archive (pax global header with the commit id,
 * one `<owner>-<repo>-<sha7>/` folder).
 */
import { gzipSync } from "node:zlib";
import { packTar, TarReader, type PackEntry, type ParsedTar, type TarLimits } from "../tar.js";

export const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
export const OWNER = "acme";
export const REPO = "agent-app";
export const TOP = `${OWNER}-${REPO}-${BASE_SHA.slice(0, 7)}`;
/** A value that only the healthy dataset and baseline pair contain. */
export const HEALTHY_MARKER = "healthy-expected-route-7f3a9c";

export const RECIPE = {
  version: 1,
  entry: "repair/adapter.mjs",
  sourceRoots: ["src"],
  harness: "evals/repair-harness-v1.eval.ts",
  healthyDataset: "evals/healthy.jsonl",
  baseline: { run: "evals/baseline/run.json", cases: "evals/baseline/run.cases.jsonl" },
  workflow: ".github/workflows/repair-gate.yml",
  requiredCheck: "repair-gate",
  install: { npmMajor: 11, flags: [], lifecycleScripts: "ignore" },
};

const ADAPTER = `import { readFileSync } from "node:fs";
import { route } from "../src/router.mjs";
const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
process.stdout.write(JSON.stringify(route(input)));
`;

const ROUTER = `export function route(input) {
  if (input.intent === "refund") return { tool: "refunds.create", args: { orderId: input.orderId } };
  return { tool: "faq.search", args: { query: input.text ?? "" } };
}
`;

export function fixtureFiles(overrides: Record<string, string | Buffer | null> = {}): PackEntry[] {
  const files: Record<string, string | Buffer | null> = {
    ".traceroot/repair.json": JSON.stringify(RECIPE, null, 2),
    "package.json": JSON.stringify({ name: "agent-app", version: "1.0.0", type: "module" }),
    "package-lock.json": JSON.stringify({
      name: "agent-app",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "agent-app", version: "1.0.0" } },
    }),
    "repair/adapter.mjs": ADAPTER,
    "src/router.mjs": ROUTER,
    "src/binary.dat": Buffer.from([0, 1, 0, 0xff, 0x00]),
    "evals/repair-harness-v1.eval.ts": "// harness copy\n",
    "evals/healthy.jsonl": `{"id":"h1","input":{"intent":"faq","text":"hi"},"expected":{"tool":"${HEALTHY_MARKER}"}}\n`,
    "evals/baseline/run.json": `{"marker":"${HEALTHY_MARKER}"}`,
    "evals/baseline/run.cases.jsonl": `{"expected":"${HEALTHY_MARKER}"}\n`,
    ".github/workflows/repair-gate.yml": "name: repair-gate\n",
    ".traceroot/eval/runs/old.json": `{"expected":"${HEALTHY_MARKER}"}`,
    ...overrides,
  };
  const entries: PackEntry[] = [{ path: TOP, type: "directory" }];
  const dirs = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join("/");
      if (!dirs.has(dir)) {
        dirs.add(dir);
        entries.push({ path: `${TOP}/${dir}`, type: "directory" });
      }
    }
    entries.push({
      path: `${TOP}/${path}`,
      type: "file",
      data: Buffer.isBuffer(content) ? content : Buffer.from(content),
      executable: path.endsWith(".sh"),
    });
  }
  return entries;
}

/** Read a whole archive, given to the reader `chunkBytes` at a time. */
export function parseTar(
  archive: Buffer,
  limits: Partial<TarLimits> = {},
  chunkBytes = archive.length,
): ParsedTar {
  const reader = new TarReader({ maxEntries: 1000, maxBytes: 1 << 30, ...limits });
  for (let at = 0; at < archive.length; at += chunkBytes) {
    reader.push(archive.subarray(at, at + chunkBytes));
  }
  return reader.end();
}

export function githubArchive(
  entries: PackEntry[] = fixtureFiles(),
  comment: string = BASE_SHA,
): Buffer {
  return gzipSync(packTar(entries, { comment }));
}
