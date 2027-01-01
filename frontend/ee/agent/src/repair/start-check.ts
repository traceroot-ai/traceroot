/**
 * The repair start check: everything an attempt pins, read on the host at one base
 * commit, or the specific reason the start is blocked.
 *
 * It runs when a member prepares a start, again when they confirm it, and again
 * when the reproduction begins, so an attempt never runs on pins the host no
 * longer accepts. A commit cannot change, so the same base gives the same pins
 * unless the host's allowlist, toolchain pins or sandbox image changed.
 *
 * Checked, each failure blocking the start:
 *   - the installation and repository are the pinned ones, and the base commit is
 *     on the named branch;
 *   - the recipe config (`.traceroot/repair.json`) is present, valid, and declares
 *     no environment of its own (no provider key can be configured through it);
 *   - the root lockfile is npm's `package-lock.json`, with `traceroot-cli`,
 *     `@traceroot-ai/traceroot` and `tsx` resolved to exactly the host's pins, and
 *     no other package manager's lockfile beside it;
 *   - the committed harness copy's git-blob SHA-256 is an allowlisted version;
 *   - the recipe's npm major is the repair sandbox image's;
 *   - the entry, source roots, healthy dataset and baseline pair exist;
 *   - the gate workflow passes the static check (see workflow-check.ts) and the
 *     check name is unique across workflows; its numeric id is read from GitHub.
 * The baseline pair's digests and the commit that last changed it are recorded.
 * There is no host-side check of the baseline itself: the released gate preflights
 * the pair when it first runs.
 */
import { createHash } from "node:crypto";
import {
  RepairStartCheckSchema,
  type RepairStartCheck,
  type RepairStartCheckReady,
  type RepairStartCheckRequest,
} from "@traceroot/core/repair-attempts";
import { REPAIR_NODE_VERSION } from "../executors/repair-profile.js";
import { GithubReadError, RepoReader, type InstallationTokenSource } from "./github-reader.js";
import { harnessVersionForDigest, TOOLCHAIN_PINS } from "./harness-allowlist.js";
import { OTHER_LOCKFILES } from "./install.js";
import {
  parseRecipeConfig,
  RECIPE_CONFIG_PATH,
  RecipeConfigError,
  type RepairRecipeConfig,
} from "./recipe.js";
import { REPAIR_NPM_MAJOR } from "./runtime.js";
import { checkGateWorkflow, type WorkflowFile } from "./workflow-check.js";

export interface StartCheckDeps {
  tokens: InstallationTokenSource;
  fetch: typeof fetch;
  apiBaseUrl?: string;
  /** The repair sandbox image's exact Node; the gate workflow must pin the same. */
  sandboxNode?: string;
  /** The repair sandbox image's npm major; the recipe must name the same. */
  npmMajor?: number;
}

/** The baseline pair's committed bytes, for the reproduction to retain. Never sent to a client. */
export interface BaselineFiles {
  run: Buffer;
  cases: Buffer;
}

export type HostStartCheck =
  | (RepairStartCheckReady & { baselineFiles: BaselineFiles })
  | Extract<RepairStartCheck, { status: "blocked" }>;

const LIMITS = {
  harness: 1024 * 1024,
  recipe: 64 * 1024,
  lockfile: 64 * 1024 * 1024,
  dataset: 64 * 1024 * 1024,
  baseline: 32 * 1024 * 1024,
  workflow: 1024 * 1024,
  workflows: 100,
};

/** Recipe config keys that would configure an environment, refused by name. */
const ENV_KEYS = ["env", "environment", "secrets", "providers", "provider"];

class Blocked extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

function block(reason: string, detail: string): never {
  throw new Blocked(reason, detail);
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function requireFile(
  reader: RepoReader,
  path: string,
  commit: string,
  maxBytes: number,
  missingReason: string,
): Promise<Buffer> {
  const file = await reader.file(path, commit, maxBytes);
  if ("missing" in file) {
    block(
      missingReason,
      file.missing === "missing"
        ? `${path} does not exist at the base commit`
        : `${path} is not a regular file at the base commit`,
    );
  }
  return file.bytes;
}

function parseRecipe(bytes: Buffer): RepairRecipeConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    raw = null;
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const declared = Object.keys(raw).find((key) => ENV_KEYS.includes(key.toLowerCase()));
    if (declared) {
      block(
        "recipe_declares_env",
        `${RECIPE_CONFIG_PATH} declares "${declared}"; the recipe runs with no environment or provider key`,
      );
    }
  }
  try {
    return parseRecipeConfig(bytes);
  } catch (error) {
    if (error instanceof RecipeConfigError) block("recipe_invalid", error.message);
    throw error;
  }
}

/** The toolchain versions the lockfile resolves at top level; each must equal the host pin. */
function checkLockfilePins(bytes: Buffer): Record<string, string> {
  let lock: { lockfileVersion?: unknown; packages?: Record<string, { version?: unknown }> };
  try {
    lock = JSON.parse(bytes.toString("utf8"));
  } catch {
    return block("lockfile_unsupported", "package-lock.json is not valid JSON");
  }
  if (
    (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) ||
    typeof lock.packages !== "object"
  ) {
    block("lockfile_unsupported", "package-lock.json must be lockfile version 2 or 3");
  }
  const resolved: Record<string, string> = {};
  for (const [name, pinned] of Object.entries(TOOLCHAIN_PINS)) {
    const version = lock.packages?.[`node_modules/${name}`]?.version;
    if (version !== pinned) {
      block(
        "toolchain_pin_mismatch",
        `package-lock.json resolves ${name} to ${typeof version === "string" ? version : "nothing"}; TraceRoot runs ${pinned}`,
      );
    }
    resolved[name] = pinned;
  }
  return resolved;
}

async function readWorkflows(
  reader: RepoReader,
  commit: string,
  gatePath: string,
): Promise<{ gate: WorkflowFile; others: WorkflowFile[] }> {
  const listing = (await reader.listDir(".github/workflows", commit)).filter((e) =>
    /\.ya?ml$/.test(e.name),
  );
  if (listing.length > LIMITS.workflows) {
    block("other_workflow_unreadable", "The repository has too many workflow files to check");
  }
  let gate: WorkflowFile | null = null;
  const others: WorkflowFile[] = [];
  for (const entry of listing) {
    if (entry.type !== "file") {
      block("other_workflow_unreadable", `${entry.path} is not a regular file`);
    }
    const bytes = await requireFile(
      reader,
      entry.path,
      commit,
      LIMITS.workflow,
      "other_workflow_unreadable",
    );
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      block("other_workflow_unreadable", `${entry.path} is not UTF-8`);
    }
    if (entry.path === gatePath) gate = { path: entry.path, text };
    else others.push({ path: entry.path, text });
  }
  if (!gate) block("workflow_missing", `${gatePath} does not exist at the base commit`);
  return { gate, others };
}

/** Check a start at a base commit (or its branch's head) and return every pin, or why it is blocked. */
export async function checkRepairStart(
  request: RepairStartCheckRequest,
  deps: StartCheckDeps,
): Promise<HostStartCheck> {
  try {
    return await runCheck(request, deps);
  } catch (error) {
    if (error instanceof Blocked)
      return { status: "blocked", reason: error.reason, detail: error.message };
    if (error instanceof GithubReadError) {
      return { status: "blocked", reason: error.reason, detail: error.message };
    }
    throw error;
  }
}

async function runCheck(
  request: RepairStartCheckRequest,
  deps: StartCheckDeps,
): Promise<HostStartCheck> {
  const sandboxNode = deps.sandboxNode ?? REPAIR_NODE_VERSION;
  const npmMajor = deps.npmMajor ?? REPAIR_NPM_MAJOR;
  const { owner, name, baseRef } = request.repository;

  const { token, installationId } = await deps.tokens({ owner, name });
  if (request.expect && installationId !== request.expect.installationId) {
    block(
      "wrong_installation",
      "The repository is now reached through a different GitHub App installation",
    );
  }
  const reader = new RepoReader({ owner, name }, token, deps.fetch, deps.apiBaseUrl);
  const repositoryId = await reader.repositoryId();
  if (request.expect && repositoryId !== request.expect.repositoryId) {
    block("wrong_repository", `${owner}/${name} is no longer the pinned repository`);
  }
  const head = await reader.branchHead(baseRef);
  const baseSha = request.baseSha ?? head;
  if (!(await reader.isAncestor(baseSha, head))) {
    block("base_not_on_branch", `The base commit is not on ${baseRef}`);
  }

  const recipeBytes = await requireFile(
    reader,
    RECIPE_CONFIG_PATH,
    baseSha,
    LIMITS.recipe,
    "recipe_missing",
  );
  const recipe = parseRecipe(recipeBytes);
  if (recipe.install.npmMajor !== npmMajor) {
    block(
      "npm_major_mismatch",
      `The recipe installs with npm ${recipe.install.npmMajor}; the repair sandbox has npm ${npmMajor}`,
    );
  }

  const root = await reader.listDir("", baseSha);
  const otherLockfile = root.find((e) => OTHER_LOCKFILES.includes(e.name));
  if (otherLockfile) {
    block(
      "lockfile_unsupported",
      `${otherLockfile.name} is not supported; only npm's package-lock.json is`,
    );
  }
  const lockfile = await requireFile(
    reader,
    "package-lock.json",
    baseSha,
    LIMITS.lockfile,
    "lockfile_unsupported",
  );
  const toolchain = checkLockfilePins(lockfile);

  const harnessBytes = await requireFile(
    reader,
    recipe.harness,
    baseSha,
    LIMITS.harness,
    "harness_missing",
  );
  const harnessSha256 = sha256(harnessBytes);
  const harnessVersion = harnessVersionForDigest(harnessSha256);
  if (harnessVersion === null) {
    block(
      "harness_not_allowlisted",
      `${recipe.harness} (SHA-256 ${harnessSha256}) is not a released TraceRoot repair harness`,
    );
  }

  const entry = await reader.entry(recipe.entry, baseSha);
  if (entry.type !== "file")
    block("recipe_entry_missing", `${recipe.entry} is not a file at the base commit`);
  for (const sourceRoot of recipe.sourceRoots) {
    if ((await reader.entry(sourceRoot, baseSha)).type !== "dir") {
      block(
        "recipe_source_root_missing",
        `Source root ${sourceRoot} is not a folder at the base commit`,
      );
    }
  }
  const dataset = await requireFile(
    reader,
    recipe.healthyDataset,
    baseSha,
    LIMITS.dataset,
    "dataset_missing",
  );
  const baselineRun = await requireFile(
    reader,
    recipe.baseline.run,
    baseSha,
    LIMITS.baseline,
    "baseline_missing",
  );
  const baselineCases = await requireFile(
    reader,
    recipe.baseline.cases,
    baseSha,
    LIMITS.baseline,
    "baseline_missing",
  );
  const [runCommit, casesCommit] = await Promise.all([
    reader.lastCommit(recipe.baseline.run, baseSha),
    reader.lastCommit(recipe.baseline.cases, baseSha),
  ]);
  if (runCommit === null || casesCommit === null) {
    block(
      "baseline_history_missing",
      "The commit that last changed the baseline pair was not found",
    );
  }
  if (runCommit !== casesCommit) {
    block(
      "baseline_pair_split",
      "The baseline run and cases files were last changed by different commits; commit the reviewed pair together",
    );
  }

  const workflows = await readWorkflows(reader, baseSha, recipe.workflow);
  const workflowCheck = checkGateWorkflow({ ...workflows, recipe, sandboxNode });
  if (!workflowCheck.ok) block(workflowCheck.reason, workflowCheck.detail);
  const workflow = await reader.workflow(recipe.workflow);
  if (workflow.path !== recipe.workflow) {
    block(
      "workflow_id_unavailable",
      `GitHub's workflow ${workflow.id} is ${workflow.path}, not ${recipe.workflow}`,
    );
  }
  if (workflow.state !== "active") {
    block(
      "workflow_disabled",
      `${recipe.workflow} is ${workflow.state} on GitHub; the gate would never run`,
    );
  }

  const answer = {
    status: "ready" as const,
    repository: {
      provider: "github" as const,
      installationId,
      repositoryId,
      owner,
      name,
      baseRef,
      baseSha,
    },
    recipe: {
      configPath: RECIPE_CONFIG_PATH,
      configSha256: sha256(recipeBytes),
      harness: { version: harnessVersion, path: recipe.harness, sha256: harnessSha256 },
      entry: recipe.entry,
      sourceRoots: recipe.sourceRoots,
      healthyDataset: { path: recipe.healthyDataset, sha256: sha256(dataset) },
      lockfile: { path: "package-lock.json", sha256: sha256(lockfile) },
      toolchain: {
        cli: toolchain["traceroot-cli"],
        sdk: toolchain["@traceroot-ai/traceroot"],
        tsx: toolchain.tsx,
      },
      workflow: {
        path: recipe.workflow,
        workflowId: workflow.id,
        jobName: workflowCheck.jobName,
        events: workflowCheck.events,
        nodeVersion: workflowCheck.nodeVersion,
        npmCiFlags: workflowCheck.npmCiFlags,
      },
    },
    reviewedBaseline: {
      runPath: recipe.baseline.run,
      runSha256: sha256(baselineRun),
      casesPath: recipe.baseline.cases,
      casesSha256: sha256(baselineCases),
      lastChangedCommit: runCommit,
    },
  };
  // The pins must also be a valid attempt input (path rules, list bounds).
  const parsed = RepairStartCheckSchema.safeParse(answer);
  if (!parsed.success || parsed.data.status !== "ready") {
    const issue = parsed.success ? null : parsed.error.issues[0];
    block(
      "recipe_invalid",
      issue
        ? `${issue.path.join(".")}: ${issue.message}`
        : "The recipe's pins are not a valid start",
    );
  }
  return { ...parsed.data, baselineFiles: { run: baselineRun, cases: baselineCases } };
}

/** The check answer as it may leave the host: without the baseline bytes. */
export function publicStartCheck(check: HostStartCheck): RepairStartCheck {
  if (check.status === "blocked") return check;
  const { baselineFiles: _files, ...rest } = check;
  return rest;
}
