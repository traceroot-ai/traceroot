/**
 * Shared setup for runtime tests: a mocked GitHub serving the fixture
 * repository, a toolchain folder, and request builders.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_ALLOWLIST, TOOLCHAIN_PINS } from "../harness-allowlist.js";
import type { RepairRuntimeRequest } from "../runtime.js";
import type { SourceDeps } from "../source.js";
import { BASE_SHA, fixtureFiles, githubArchive, OWNER, RECIPE, REPO } from "./fixture-repo.js";

export const TOOLCHAIN = join(dirname(fileURLToPath(import.meta.url)), "../../../repair-toolchain");
export const GITHUB_TOKEN = "ghs_hostonly0000000000000000000000000000";

export const hostNpmMajor = Number(
  execFileSync("npm", ["--version"]).toString().trim().split(".")[0],
);

export function request(overrides: Partial<RepairRuntimeRequest> = {}): RepairRuntimeRequest {
  const repository = { owner: OWNER, name: REPO };
  return {
    projectId: "proj_1",
    attemptId: "att_1",
    kind: "reproduction",
    repository,
    baseSha: BASE_SHA,
    deadlineMs: 120_000,
    ...overrides,
  };
}

/** This deployment's id in the runtime tests' environment. */
export const DEPLOYMENT_ID = "dep-test";

/** A mocked GitHub that serves `archive` for the pinned commit, and records every call. */
export function mockGithub(archive: Buffer = recipeArchive()): SourceDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    token: async () => GITHUB_TOKEN,
    fetch: (async (url: string) => {
      calls.push(url);
      if (url === `https://api.github.com/repos/${OWNER}/${REPO}/tarball/${BASE_SHA}`) {
        return new Response(new Uint8Array(archive));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch,
  };
}

/** The fixture archive, with the recipe's npm major set and extra files. */
export function recipeArchive(
  npmMajor = hostNpmMajor,
  overrides: Record<string, string | Buffer | null> = {},
): Buffer {
  return githubArchive(
    fixtureFiles({
      ".traceroot/repair.json": JSON.stringify({
        ...RECIPE,
        install: { ...RECIPE.install, npmMajor },
      }),
      ...overrides,
    }),
  );
}

/** A toolchain folder with the real harness bytes and package manifests at the pinned versions. */
export function fakeToolchain(root: string): string {
  const dir = join(root, "toolchain");
  mkdirSync(join(dir, "harness"), { recursive: true });
  copyFileSync(
    join(TOOLCHAIN, HARNESS_ALLOWLIST["1"].file),
    join(dir, HARNESS_ALLOWLIST["1"].file),
  );
  copyFileSync(join(TOOLCHAIN, "package-lock.json"), join(dir, "package-lock.json"));
  for (const [name, version] of Object.entries(TOOLCHAIN_PINS)) {
    mkdirSync(join(dir, "node_modules", name), { recursive: true });
    writeFileSync(
      join(dir, "node_modules", name, "package.json"),
      JSON.stringify({ name, version }),
    );
  }
  return dir;
}

/** A folder holding a `timeout` stand-in, for hosts without GNU coreutils. */
export function timeoutShim(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  // `timeout -v -s KILL <seconds> cmd...`: at the limit, says "sending signal" on
  // stderr, sends SIGKILL and exits 137, as coreutils does.
  writeFileSync(join(bin, "timeout"), TIMEOUT_SHIM);
  chmodSync(join(bin, "timeout"), 0o755);
  return bin;
}

const TIMEOUT_SHIM = `#!${process.execPath}
const { spawn } = require("node:child_process");
const [, , , , , seconds, command, ...args] = process.argv;
const child = spawn(command, args, { stdio: "inherit" });
let killed = false;
const timer = setTimeout(() => {
  killed = true;
  process.stderr.write("timeout: sending signal KILL to command 'sh'\\n");
  child.kill("SIGKILL");
}, Number(seconds) * 1000);
child.on("exit", (code, signal) => {
  clearTimeout(timer);
  if (killed) process.exit(137);
  process.exit(signal ? 128 + (require("node:os").constants.signals[signal] || 0) : code);
});
`;
