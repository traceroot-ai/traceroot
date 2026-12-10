import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepairExecutor } from "../../executors/interface.js";
import { DEFAULT_SOURCE_LIMITS } from "../source.js";
import { prepareRepairRuntime, withRepairRuntime, type RepairRuntimeDeps } from "../runtime.js";
import { fixtureFiles, githubArchive, HEALTHY_MARKER, RECIPE, TOP } from "./fixture-repo.js";
import { LocalTestExecutor } from "./local-executor.js";
import {
  fakeToolchain,
  GITHUB_TOKEN,
  hostNpmMajor,
  mockGithub,
  recipeArchive,
  request,
  timeoutShim,
  TOOLCHAIN,
} from "./runtime-fixtures.js";

let root: string;
let executor: LocalTestExecutor;
let created: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-runtime-"));
  executor = new LocalTestExecutor({
    workspace: join(root, "sandbox"),
    pathPrefix: timeoutShim(root),
  });
  created = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function deps(
  overrides: Partial<RepairRuntimeDeps> = {},
): RepairRuntimeDeps & { source: ReturnType<typeof mockGithub> } {
  return {
    source: mockGithub(),
    env: { SANDBOX_PROVIDER: "docker" },
    toolchainDir: fakeToolchain(root),
    scratchDir: join(root, "scratch"),
    profile: { nodeVersion: process.versions.node, npmMajor: hostNpmMajor },
    createExecutor: () => {
      created += 1;
      return executor;
    },
    ...overrides,
  } as RepairRuntimeDeps & { source: ReturnType<typeof mockGithub> };
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

describe("preparing an attempt runtime", () => {
  it("fetches on the host, strips the recipe files, installs, and leaves no credential in the sandbox", async () => {
    for (const [name, value] of Object.entries({
      GITHUB_TOKEN: "ghp_session_token_from_chat",
      GH_TOKEN: "ghp_another",
      TRACEROOT_API_KEY: "tr-live-key",
      DAYTONA_API_KEY: "dtn_key",
      OPENAI_API_KEY: "sk-provider",
      INTERNAL_API_SECRET: "internal-secret",
    })) {
      vi.stubEnv(name, value);
    }
    const d = deps();
    const outcome = await prepareRepairRuntime(request(), d);
    if (outcome.status !== "ready") throw new Error(`blocked: ${outcome.reason} ${outcome.detail}`);

    const repo = join(root, "sandbox", "repo");
    expect(readFileSync(join(repo, "src/router.mjs"), "utf8")).toContain("refunds.create");
    expect(readFileSync(join(repo, "src/binary.dat")).equals(Buffer.from([0, 1, 0, 0xff, 0]))).toBe(
      true,
    );
    for (const gone of [
      RECIPE.healthyDataset,
      RECIPE.harness,
      RECIPE.baseline.run,
      ".traceroot/repair.json",
    ]) {
      expect(existsSync(join(repo, gone))).toBe(false);
    }
    // A candidate searching the sandbox for the healthy expected values finds none.
    for (const file of filesUnder(join(root, "sandbox"))) {
      expect(readFileSync(file).includes(Buffer.from(HEALTHY_MARKER)), file).toBe(false);
    }

    const { receipts } = outcome;
    expect(receipts.stripped).toEqual(
      expect.arrayContaining([RECIPE.healthyDataset, RECIPE.baseline.cases]),
    );
    expect(receipts.network).toBe("docker-open");
    expect(receipts.networkTier).toBe("not-applicable");
    expect(receipts.install.args).toEqual(["ci", "--ignore-scripts"]);
    expect(receipts.install.lockfileSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipts.harness.version).toBe("1");
    expect(receipts.toolchain.versions["traceroot-cli"]).toBe("0.10.0");

    // Nothing from the host environment, and no GitHub token, reached any sandbox command.
    const secrets = [
      "ghp_",
      "tr-live-key",
      "dtn_key",
      "sk-provider",
      "internal-secret",
      GITHUB_TOKEN,
    ];
    const allowed = /^(TR_[A-Z_]+|HOME|CI|npm_config_[a-z_]+)$/;
    for (const env of executor.envs) {
      for (const [key, value] of Object.entries(env)) {
        expect(key).toMatch(allowed);
        for (const secret of secrets) expect(value).not.toContain(secret);
      }
    }
    for (const command of executor.commands) {
      for (const secret of secrets) expect(command).not.toContain(secret);
    }
    for (const file of filesUnder(join(root, "sandbox"))) {
      expect(readFileSync(file).includes(Buffer.from(GITHUB_TOKEN))).toBe(false);
    }
    expect(d.source.calls).toHaveLength(1);

    const answer = await outcome.runtime.runCase({ intent: "refund", orderId: "o9" });
    expect(answer).toEqual({
      ok: true,
      output: { tool: "refunds.create", args: { orderId: "o9" } },
      outputSha256: expect.any(String),
    });
    await outcome.runtime.destroy();
    await outcome.runtime.destroy();
    expect(executor.destroyCalls).toBe(1);
    expect(() => outcome.runtime.runCase({})).toThrow(/destroyed/);
  });

  it("records Daytona's organisation tier from configuration, unknown by default", async () => {
    const unknown = await prepareRepairRuntime(
      request(),
      deps({ env: { SANDBOX_PROVIDER: "daytona" } }),
    );
    expect(unknown.status === "ready" && unknown.receipts.networkTier).toBe("unknown");
    const tiered = await prepareRepairRuntime(
      request(),
      deps({ env: { SANDBOX_PROVIDER: "daytona", DAYTONA_ORGANIZATION_TIER: "3" } }),
    );
    expect(tiered.status === "ready" && tiered.receipts).toMatchObject({
      networkTier: "3",
      network: "provider-enforced",
    });
  });

  it.each([
    ["another project", { projectId: "proj_2" }],
    ["another repository", { repository: { owner: "acme", name: "other" } }],
    ["another base", { baseSha: "f".repeat(40) }],
  ])(
    "blocks a request for %s than the attempt pinned, before any fetch or sandbox",
    async (_label, change) => {
      const d = deps();
      const outcome = await prepareRepairRuntime(request(change), d);
      expect(outcome).toMatchObject({ status: "blocked", reason: "pin_mismatch" });
      expect(d.source.calls).toHaveLength(0);
      expect(created).toBe(0);
    },
  );

  it("blocks an unsupported provider without fetching anything", async () => {
    const d = deps({ createExecutor: undefined, env: { SANDBOX_PROVIDER: "smol" } });
    expect(await prepareRepairRuntime(request(), d)).toMatchObject({
      status: "blocked",
      reason: "unsupported",
    });
    expect(d.source.calls).toHaveLength(0);
  });

  it("blocks when the host toolchain's harness is not the allowlisted one", async () => {
    const d = deps();
    writeFileSync(join(d.toolchainDir!, "harness/repair-harness-v1.eval.ts"), "// tampered\n");
    expect(await prepareRepairRuntime(request(), d)).toMatchObject({
      status: "blocked",
      reason: "toolchain_unavailable",
    });
    expect(d.source.calls).toHaveLength(0);
  });

  it("blocks a base archive of the wrong commit before starting a sandbox", async () => {
    const init = vi.spyOn(executor, "init");
    // GitHub answers the pinned URL with an archive of another commit.
    const d = deps({ source: mockGithub(githubArchive(fixtureFiles(), "f".repeat(40))) });
    expect(await prepareRepairRuntime(request(), d)).toMatchObject({
      status: "blocked",
      reason: "wrong_base",
    });
    expect(init).not.toHaveBeenCalled();
  });

  it("blocks when GitHub cannot serve the base", async () => {
    const d = deps({
      source: { ...mockGithub(), fetch: (async () => new Response("", { status: 404 })) as never },
    });
    expect(await prepareRepairRuntime(request(), d)).toMatchObject({
      status: "blocked",
      reason: "fetch_failed",
    });
  });

  it("blocks a private dependency before starting a sandbox", async () => {
    const init = vi.spyOn(executor, "init");
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "agent-app" },
        "node_modules/@acme/secret": {
          resolved: "https://npm.pkg.github.com/@acme/secret/-/secret-1.0.0.tgz",
          integrity: "sha512-x",
        },
      },
    });
    const d = deps({
      source: mockGithub(recipeArchive(hostNpmMajor, { "package-lock.json": lock })),
    });
    expect(await prepareRepairRuntime(request(), d)).toMatchObject({
      status: "blocked",
      reason: "private_dependency",
    });
    expect(init).not.toHaveBeenCalled();
  });

  it("blocks and cleans up when the image cannot start", async () => {
    vi.spyOn(executor, "init").mockRejectedValue(
      new Error("pull access denied for node@sha256:dead"),
    );
    expect(await prepareRepairRuntime(request(), deps())).toMatchObject({
      status: "blocked",
      reason: "image_unavailable",
      detail: expect.stringContaining("pull access denied"),
    });
    expect(executor.destroyCalls).toBe(1);
  });

  it("blocks and cleans up when the image's Node is not the pinned version", async () => {
    const outcome = await prepareRepairRuntime(
      request(),
      deps({ profile: { nodeVersion: "1.2.3", npmMajor: hostNpmMajor } }),
    );
    expect(outcome).toMatchObject({ status: "blocked", reason: "preflight_failed" });
    expect((outcome as { detail: string }).detail).toContain("1.2.3");
    expect(executor.destroyCalls).toBe(1);
  });

  it("blocks and cleans up when the image has no Node at all", async () => {
    const noNode = new LocalTestExecutor({ workspace: join(root, "sandbox") });
    const exec = noNode.exec.bind(noNode);
    // A shell and coreutils, but no node or npm on the PATH.
    noNode.exec = (command, options) =>
      exec(command, { ...options, env: { ...options?.env, PATH: "/usr/bin:/bin" } });
    const outcome = await prepareRepairRuntime(request(), deps({ createExecutor: () => noNode }));
    expect(outcome).toMatchObject({ status: "blocked", reason: "preflight_failed" });
    expect(noNode.destroyCalls).toBe(1);
  });

  it("blocks and cleans up when a required tool is missing from the image", async () => {
    const bare = new LocalTestExecutor({ workspace: join(root, "sandbox") });
    const outcome = await prepareRepairRuntime(request(), deps({ createExecutor: () => bare }));
    // The host has no GNU `timeout`; the image must.
    expect(outcome).toMatchObject({ status: "blocked", reason: "preflight_failed" });
    expect((outcome as { detail: string }).detail).toContain("timeout");
    expect(bare.destroyCalls).toBe(1);
  });

  it("blocks and cleans up when npm ci fails", async () => {
    const manifest = JSON.stringify({
      name: "agent-app",
      version: "1.0.0",
      dependencies: { missing: "1.0.0" },
    });
    const d = deps({
      source: mockGithub(recipeArchive(hostNpmMajor, { "package.json": manifest })),
    });
    expect(await prepareRepairRuntime(request(), d)).toMatchObject({
      status: "blocked",
      reason: "install_failed",
    });
    expect(executor.destroyCalls).toBe(1);
  });

  it.each([
    [
      "wrong_repository",
      "an archive of another repository",
      () =>
        githubArchive(
          fixtureFiles().map((e) => ({
            ...e,
            path: e.path.replace(TOP, "evil-agent-app-0123456"),
          })),
        ),
    ],
    [
      "unsafe_entry",
      "an archive with a traversal entry",
      () =>
        githubArchive([
          ...fixtureFiles(),
          { path: `${TOP}/src/../../escape`, type: "file" as const, data: Buffer.from("x") },
        ]),
    ],
    [
      "recipe_invalid",
      "a base without a recipe config",
      () => recipeArchive(hostNpmMajor, { ".traceroot/repair.json": null }),
    ],
    [
      "lockfile_unsupported",
      "a base with a yarn lockfile",
      () => recipeArchive(hostNpmMajor, { "yarn.lock": "# yarn lockfile v1\n" }),
    ],
  ])("blocks with %s for %s, before starting a sandbox", async (reason, _label, archive) => {
    const init = vi.spyOn(executor, "init");
    const outcome = await prepareRepairRuntime(request(), deps({ source: mockGithub(archive()) }));
    expect(outcome).toMatchObject({ status: "blocked", reason });
    expect(init).not.toHaveBeenCalled();
  });

  it("blocks with too_large for an archive over the size limit, before starting a sandbox", async () => {
    const init = vi.spyOn(executor, "init");
    const outcome = await prepareRepairRuntime(
      request(),
      deps({ sourceLimits: { ...DEFAULT_SOURCE_LIMITS, maxArchiveBytes: 1024 } }),
    );
    expect(outcome).toMatchObject({ status: "blocked", reason: "too_large" });
    expect(init).not.toHaveBeenCalled();
  });

  it("blocks with transfer_failed and cleans up when the uploaded tree does not read back intact", async () => {
    executor.corruptReads = true;
    expect(await prepareRepairRuntime(request(), deps())).toMatchObject({
      status: "blocked",
      reason: "transfer_failed",
    });
    expect(executor.destroyCalls).toBe(1);
  });

  it("blocks with digest_failed and cleans up when the installed packages cannot be digested", async () => {
    const exec = executor.exec.bind(executor);
    // The install digest is the only command given an npm cache path.
    executor.exec = (command, options) =>
      options?.env?.TR_CACHE
        ? Promise.resolve({ stdout: "", stderr: "out of memory", code: 1 })
        : exec(command, options);
    expect(await prepareRepairRuntime(request(), deps())).toMatchObject({
      status: "blocked",
      reason: "digest_failed",
    });
    expect(executor.destroyCalls).toBe(1);
  });

  it("blocks when the recipe's npm major is not the image's", async () => {
    const d = deps({ source: mockGithub(recipeArchive(hostNpmMajor + 1)) });
    expect(await prepareRepairRuntime(request(), d)).toMatchObject({
      status: "blocked",
      reason: "npm_mismatch",
    });
    expect(executor.destroyCalls).toBe(1);
  });
});

describe("attempt deadline and teardown", () => {
  it("returns the work's value and destroys the sandbox", async () => {
    const outcome = await withRepairRuntime(request(), deps(), async (runtime) =>
      runtime.runCase({ intent: "faq" }),
    );
    expect(outcome).toMatchObject({
      status: "done",
      value: { ok: true, output: { tool: "faq.search" } },
    });
    expect(executor.destroyCalls).toBe(1);
  });

  it("destroys the sandbox when the work throws", async () => {
    await expect(
      withRepairRuntime(request(), deps(), async () => {
        throw new Error("controller bug");
      }),
    ).rejects.toThrow(/controller bug/);
    expect(executor.destroyCalls).toBe(1);
  });

  it("blocks at the deadline and destroys the sandbox without waiting for the work", async () => {
    const started = Date.now();
    const outcome = await withRepairRuntime(
      request({ deadlineMs: 4_000 }),
      deps(),
      () => new Promise(() => {}),
    );
    expect(outcome).toMatchObject({ status: "blocked", reason: "deadline" });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(executor.destroyCalls).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it("blocks when cancelled and destroys the sandbox", async () => {
    const controller = new AbortController();
    const outcome = await withRepairRuntime(
      request(),
      deps(),
      async (_runtime, _receipts, signal) => {
        setTimeout(() => controller.abort(), 50);
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        return "never";
      },
      controller.signal,
    );
    expect(outcome).toMatchObject({ status: "blocked", reason: "cancelled" });
    expect(executor.destroyCalls).toBe(1);
  });

  it("blocks a preparation cancelled before it starts, creating no sandbox", async () => {
    const controller = new AbortController();
    controller.abort();
    const init = vi.spyOn(executor, "init");
    const work = vi.fn();
    const outcome = await withRepairRuntime(request(), deps(), work, controller.signal);
    expect(outcome).toMatchObject({ status: "blocked", reason: "cancelled" });
    expect(init).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  /**
   * Hold the command matching `pattern` until the sandbox is destroyed, as a
   * long install would; destroying the sandbox ends it as a killed process.
   */
  function stallUntilDestroyed(pattern: RegExp) {
    const state = { stalled: false, endedByDestroy: false };
    let end: (() => void) | null = null;
    const exec = executor.exec.bind(executor);
    executor.exec = (command, options) => {
      if (!pattern.test(command)) return exec(command, options);
      state.stalled = true;
      return new Promise((resolve) => {
        end = () => resolve({ stdout: "", stderr: "killed", code: 137 });
      });
    };
    const destroy = executor.destroy.bind(executor);
    executor.destroy = async () => {
      if (end) {
        state.endedByDestroy = true;
        end();
        end = null;
      }
      await destroy();
    };
    return state;
  }

  it("destroys the sandbox at once when cancelled during preparation", async () => {
    const install = stallUntilDestroyed(/npm ci/);
    const controller = new AbortController();
    const work = vi.fn();
    const outcome = withRepairRuntime(request(), deps(), work, controller.signal);
    await vi.waitFor(() => expect(install.stalled).toBe(true), { timeout: 10_000 });
    controller.abort();
    expect(await outcome).toMatchObject({ status: "blocked", reason: "cancelled" });
    expect(install.endedByDestroy).toBe(true);
    expect(executor.destroyCalls).toBeGreaterThanOrEqual(1);
    expect(work).not.toHaveBeenCalled();
  });

  it("destroys the sandbox at once when the deadline passes during preparation", async () => {
    const install = stallUntilDestroyed(/npm ci/);
    const work = vi.fn();
    const outcome = await withRepairRuntime(request({ deadlineMs: 5_000 }), deps(), work);
    expect(install.stalled).toBe(true);
    expect(outcome).toMatchObject({ status: "blocked", reason: "deadline" });
    expect(install.endedByDestroy).toBe(true);
    expect(work).not.toHaveBeenCalled();
  }, 20_000);
});

const toolchainInstalled = existsSync(
  join(TOOLCHAIN, "node_modules/traceroot-cli/bin/traceroot.mjs"),
);

describe.skipIf(!toolchainInstalled)(
  "the harness against a prepared runtime (host shell stand-in)",
  () => {
    it("runs the original case through the real CLI and the adapter, false before a fix", async () => {
      const outcome = await withRepairRuntime(
        request(),
        deps({ toolchainDir: TOOLCHAIN }),
        async (runtime) =>
          runtime.runHarness({
            // The supplied failing assertion: a refund should route to refunds.create with the order id.
            casesJsonl: Buffer.from(
              '{"id":"orig","input":{"intent":"refund","orderId":"o1"},"expected":{"tool":"refunds.create","args":{"orderId":"o1","notify":true}}}\n',
            ),
            timeoutMs: 60_000,
          }),
      );
      if (outcome.status !== "done") throw new Error(outcome.detail);
      const line = JSON.parse(outcome.value.casesJsonl!.toString("utf8").trim());
      expect(line).toMatchObject({ case_id: "orig", task_error: null });
      expect(line.scores[0]).toMatchObject({ scorer_name: "repair_subset_match", value: false });
      expect(statSync(join(root, "sandbox", "repo", "src")).isDirectory()).toBe(true);
      expect(executor.destroyCalls).toBe(1);
    });
  },
);

/** Executors created by the factory for a repair profile are never the session registry's. */
describe("repair executors stay out of the session registry", () => {
  it("prepare never asks a registry for an executor", async () => {
    const acquire = vi.fn();
    const d = deps({ createExecutor: (): RepairExecutor => executor });
    (d as unknown as { registry: unknown }).registry = { acquire };
    await prepareRepairRuntime(request(), d);
    expect(acquire).not.toHaveBeenCalled();
  });
});
