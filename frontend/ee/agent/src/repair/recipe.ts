/**
 * The repair recipe config a repository checks in, as far as the attempt
 * runtime needs it.
 *
 * This is deliberately minimal: the runtime reads it to know which files to
 * keep out of the sandbox and how to install dependencies. Starting an attempt
 * validates the rest (harness digest, toolchain pins in the lockfile, the CI
 * workflow) before anything runs.
 */

import { isRepoPath } from "@traceroot/core/repair-attempts";
import { describeJson } from "./blocked.js";

/** Where the recipe config lives in the repository. */
export const RECIPE_CONFIG_PATH = ".traceroot/repair.json";
export const RECIPE_CONFIG_VERSION = 1;
const MAX_RECIPE_BYTES = 64 * 1024;

export interface RepairInstallRecipe {
  /** The npm major the sandbox image must carry; never upgraded at install time. */
  npmMajor: number;
  /** Extra `npm ci` flags, exactly as the CI job passes them. */
  flags: string[];
  /** Whether `npm ci` runs lifecycle scripts (`ignore` adds `--ignore-scripts`). */
  lifecycleScripts: "run" | "ignore";
}

export interface RepairRecipeConfig {
  version: 1;
  /** The adapter entry, run as `node <entry> <input-file>` from the repository root. */
  entry: string;
  /** Folders the candidate may change. Never the repository root, the gate's files or the adapter. */
  sourceRoots: string[];
  /** The committed copy of the TraceRoot harness. */
  harness: string;
  /** The healthy dataset JSONL the gate runs. */
  healthyDataset: string;
  /** The reviewed baseline pair. */
  baseline: { run: string; cases: string };
  /** The workflow running the harness gate, under `.github/workflows/`. */
  workflow: string;
  /** The literal name of the gate job's check. */
  requiredCheck: string;
  install: RepairInstallRecipe;
}

export class RecipeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeConfigError";
  }
}

/**
 * `npm ci` flags that change only what is installed from the lockfile, never
 * where it comes from or which config is read. Anything else (a registry, a
 * userconfig, a cache path, `--ignore-scripts` outside `lifecycleScripts`) is
 * refused.
 */
export const ALLOWED_NPM_CI_FLAGS: readonly string[] = [
  "--legacy-peer-deps",
  "--strict-peer-deps",
  "--omit=dev",
  "--omit=optional",
  "--omit=peer",
  "--include=dev",
  "--include=optional",
  "--include=peer",
  "--no-audit",
  "--no-fund",
  "--foreground-scripts",
];

/** The exact `npm` arguments for the recipe's install. */
export function npmCiArgs(install: RepairInstallRecipe): string[] {
  return [
    "ci",
    ...(install.lifecycleScripts === "ignore" ? ["--ignore-scripts"] : []),
    ...install.flags,
  ];
}

/**
 * A path the recipe may name: a repository path (no leading `/`, no empty,
 * `.` or `..` segment, at most 512 characters) made only of letters, digits
 * and `. _ - / @ +`, and not starting with `-`. The paths reach the gate's
 * command line in CI, so no character there can be shell syntax or a flag.
 * Exported so the start check applies the same rule.
 */
export function isRecipePath(path: string): boolean {
  return isRepoPath(path) && /^[A-Za-z0-9._@+/-]+$/.test(path) && !path.startsWith("-");
}

/** `path` when it is a recipe path; RecipeConfigError otherwise. */
export function checkRepoPath(path: unknown, field: string): string {
  if (typeof path !== "string" || !isRecipePath(path)) {
    throw new RecipeConfigError(
      `${field} must be a relative path inside the repository, made of letters, digits and . _ - / @ +`,
    );
  }
  return path;
}

/**
 * The cases file the gate reads beside a baseline run: `<run without .json>.cases.jsonl`,
 * or null when `run` is not a `.json` run file. Exported so the start check
 * applies the same rule.
 */
export function baselineCasesPath(run: string): string | null {
  if (!run.endsWith(".json") || run.endsWith(".cases.json") || run.length <= 5) return null;
  return `${run.slice(0, -5)}.cases.jsonl`;
}

/**
 * Why a source root would let a candidate change what checks it, or null: the
 * workflows and the files the gate reads (CI takes them from the pull request's
 * own tree), the adapter, and the files `npm ci` installs from. A root may not
 * be, contain or lie inside any of them. Nor may it be in a `node_modules`: Node
 * looks for the SDK in one beside the harness before the installed one.
 */
function sourceRootProblem(
  root: string,
  recipe: Pick<RepairRecipeConfig, "entry" | "harness" | "healthyDataset" | "baseline">,
): string | null {
  // A macOS or Windows runner finds the folder whatever its case.
  if (root.toLowerCase().split("/").includes("node_modules")) {
    return `${root} is in node_modules, which a repair must not change`;
  }
  const fixed = [
    ".github",
    ".traceroot",
    recipe.entry,
    recipe.harness,
    recipe.healthyDataset,
    recipe.baseline.run,
    recipe.baseline.cases,
    "package.json",
    "package-lock.json",
  ];
  const clash = fixed.find(
    (path) => `${path}/`.startsWith(`${root}/`) || root.startsWith(`${path}/`),
  );
  return clash ? `${root} overlaps ${clash}, which a repair must not change` : null;
}

const TOP_LEVEL = new Set([
  "version",
  "entry",
  "sourceRoots",
  "harness",
  "healthyDataset",
  "baseline",
  "workflow",
  "requiredCheck",
  "install",
]);

function exactKeys(value: unknown, allowed: Set<string>, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RecipeConfigError(`${field} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new RecipeConfigError(`Unknown field ${field}.${key}`);
  }
  for (const key of allowed) {
    if (!(key in value)) throw new RecipeConfigError(`Missing field ${field}.${key}`);
  }
  return value as Record<string, unknown>;
}

/** Parse and check the recipe config's bytes. Unknown fields and versions fail. */
export function parseRecipeConfig(bytes: Buffer): RepairRecipeConfig {
  if (bytes.length > MAX_RECIPE_BYTES) {
    throw new RecipeConfigError(`${RECIPE_CONFIG_PATH} is larger than ${MAX_RECIPE_BYTES} bytes`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new RecipeConfigError(`${RECIPE_CONFIG_PATH} is not valid UTF-8 JSON`);
  }
  const config = exactKeys(raw, TOP_LEVEL, "recipe");
  if (config.version !== RECIPE_CONFIG_VERSION) {
    throw new RecipeConfigError(`Unsupported recipe version ${describeJson(config.version)}`);
  }
  if (!Array.isArray(config.sourceRoots) || config.sourceRoots.length === 0) {
    throw new RecipeConfigError("recipe.sourceRoots must list at least one folder");
  }
  const sourceRoots = config.sourceRoots.map((root, i) =>
    checkRepoPath(root, `recipe.sourceRoots[${i}]`),
  );
  const baseline = exactKeys(config.baseline, new Set(["run", "cases"]), "recipe.baseline");
  const install = exactKeys(
    config.install,
    new Set(["npmMajor", "flags", "lifecycleScripts"]),
    "recipe.install",
  );
  if (!Number.isInteger(install.npmMajor) || (install.npmMajor as number) < 1) {
    throw new RecipeConfigError("recipe.install.npmMajor must be a positive integer");
  }
  if (!Array.isArray(install.flags) || install.flags.some((f) => typeof f !== "string")) {
    throw new RecipeConfigError("recipe.install.flags must be a list of strings");
  }
  for (const flag of install.flags as string[]) {
    if (!ALLOWED_NPM_CI_FLAGS.includes(flag)) {
      throw new RecipeConfigError(`npm ci flag ${JSON.stringify(flag)} is not supported`);
    }
  }
  if (install.lifecycleScripts !== "run" && install.lifecycleScripts !== "ignore") {
    throw new RecipeConfigError('recipe.install.lifecycleScripts must be "run" or "ignore"');
  }
  const workflow = checkRepoPath(config.workflow, "recipe.workflow");
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(workflow)) {
    throw new RecipeConfigError("recipe.workflow must be a file in .github/workflows/");
  }
  if (
    typeof config.requiredCheck !== "string" ||
    config.requiredCheck.trim() === "" ||
    config.requiredCheck.length > 200
  ) {
    throw new RecipeConfigError("recipe.requiredCheck must be a non-empty name");
  }
  const run = checkRepoPath(baseline.run, "recipe.baseline.run");
  const cases = checkRepoPath(baseline.cases, "recipe.baseline.cases");
  const expectedCases = baselineCasesPath(run);
  if (!expectedCases) {
    throw new RecipeConfigError("recipe.baseline.run must be a .json run file");
  }
  if (cases !== expectedCases) {
    throw new RecipeConfigError(
      `recipe.baseline.cases must be ${expectedCases}, the file the gate reads beside the run`,
    );
  }
  const files = {
    entry: checkRepoPath(config.entry, "recipe.entry"),
    harness: checkRepoPath(config.harness, "recipe.harness"),
    healthyDataset: checkRepoPath(config.healthyDataset, "recipe.healthyDataset"),
    baseline: { run, cases },
  };
  for (const root of sourceRoots) {
    const problem = sourceRootProblem(root, files);
    if (problem) throw new RecipeConfigError(`recipe.sourceRoots: ${problem}`);
  }
  return {
    version: RECIPE_CONFIG_VERSION,
    sourceRoots,
    ...files,
    workflow,
    requiredCheck: config.requiredCheck,
    install: {
      npmMajor: install.npmMajor as number,
      flags: [...(install.flags as string[])],
      lifecycleScripts: install.lifecycleScripts,
    },
  };
}
