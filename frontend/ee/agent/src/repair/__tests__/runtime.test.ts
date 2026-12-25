import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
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
  DEPLOYMENT_ID,
  fakeToolchain,
  GITHUB_TOKEN,
  hostNpmMajor,
  mockGithub,
  recipeArchive,
  request,
  timeoutShim,
  TOOLCHAIN,
} from "./runtime-fixtures.js";

// Most tests here run a real npm ci, which a busy runner can take seconds over.
vi.setConfig({ testTimeout: 30_000 });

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
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function deps(
  overrides: Partial<RepairRuntimeDeps> = {},
): RepairRuntimeDeps & { source: ReturnType<typeof mockGithub> } {
  return {
    source: mockGithub(),
    env: { SANDBOX_PROVIDER: "docker", REPAIR_DEPLOYMENT_ID: DEPLOYMENT_ID },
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

  // Two full preparations (each a real `npm ci`): slow on a loaded machine.
  it("records Daytona's organisation tier from configuration, unknown by default", async () => {
    const daytona = { SANDBOX_PROVIDER: "daytona", REPAIR_DEPLOYMENT_ID: DEPLOYMENT_ID };
    const unknown = await prepareRepairRuntime(request(), deps({ env: daytona }));
    expect(unknown.status === "ready" && unknown.receipts.networkTier).toBe("unknown");
    const tiered = await prepareRepairRuntime(
      request(),
      deps({ env: { ...daytona, DAYTONA_ORGANIZATION_TIER: "3" } }),
    );
    expect(tiered.status === "ready" && tiered.receipts).toMatchObject({
      networkTier: "3",
      network: "provider-enforced",
    });
  }, 60_000);

  it("labels the sandbox with this deployment's id", async () => {
    const seen: string[] = [];
    const d = deps({
      env: { SANDBOX_PROVIDER: "docker", REPAIR_DEPLOYMENT_ID: "prod-eu" },
      createExecutor: (options) => {
        seen.push(options.repair.deploymentId);
        throw new Error("stop here");
      },
    });
    await prepareRepairRuntime(request(), d);
    expect(seen).toEqual(["prod-eu"]);
  });

  it("blocks as unsupported, before any fetch or sandbox, without a deployment id", async () => {
    const d = deps({
      env: {
        SANDBOX_PROVIDER: "docker",
        // Compose gives every deployment this address, so it identifies none of them.
        DATABASE_URL: "postgresql://postgres:pw@postgres:5432/postgres",
      },
    });
    expect(await prepareRepairRuntime(request(), d)).toMatchObject({
      status: "blocked",
      reason: "unsupported",
      detail: expect.stringContaining("REPAIR_DEPLOYMENT_ID"),
    });
    expect(d.source.calls).toHaveLength(0);
    expect(created).toBe(0);
  });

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

  /** A sandbox with every tool a repair image needs except `missing`, whatever the host has. */
  function imageWithout(...missing: string[]): LocalTestExecutor {
    const bin = join(root, "image-bin");
    mkdirSync(bin);
    const path = `${timeoutShim(root)}:${process.env.PATH}`;
    for (const tool of "sh tar sha256sum timeout wc cut rm mkdir node npm".split(" ")) {
      if (missing.includes(tool)) continue;
      const found = execFileSync("/bin/sh", ["-c", 'command -v "$0"', tool], {
        env: { PATH: path },
      });
      symlinkSync(found.toString().trim(), join(bin, tool));
    }
    const image = new LocalTestExecutor({ workspace: join(root, "sandbox") });
    const exec = image.exec.bind(image);
    image.exec = (command, options) =>
      exec(command, { ...options, env: { ...options?.env, PATH: bin } });
    return image;
  }

  it("blocks and cleans up when the image has no Node at all", async () => {
    const noNode = imageWithout("node", "npm");
    const outcome = await prepareRepairRuntime(request(), deps({ createExecutor: () => noNode }));
    expect(outcome).toMatchObject({
      status: "blocked",
      reason: "preflight_failed",
      detail: expect.stringContaining("Node or npm is missing"),
    });
    expect(noNode.destroyCalls).toBe(1);
  });

  it("blocks and cleans up when a required tool is missing from the image", async () => {
    const bare = imageWithout("timeout");
    const outcome = await prepareRepairRuntime(request(), deps({ createExecutor: () => bare }));
    expect(outcome).toMatchObject({
      status: "blocked",
      reason: "preflight_failed",
      detail: "The image lacks required tools: timeout",
    });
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

  it("ends a base download stalled on GitHub at the deadline, without a sandbox", async () => {
    const source = mockGithub();
    const fetch = source.fetch;
    // An archive whose body never arrives until the request is aborted.
    source.fetch = (async (url: string, init?: RequestInit) => {
      if (!url.includes("/tarball/")) return fetch(url, init);
      return new Response(
        new ReadableStream({
          start(stream) {
            init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason));
          },
        }),
      );
    }) as typeof source.fetch;
    const init = vi.spyOn(executor, "init");
    const started = Date.now();
    const outcome = await withRepairRuntime(
      request({ deadlineMs: 500 }),
      deps({ source }),
      vi.fn(),
    );
    expect(outcome).toMatchObject({ status: "blocked", reason: "deadline" });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(init).not.toHaveBeenCalled();
  });

  it("returns at the cancel while a host step ignores the signal, and tears down what it makes", async () => {
    let finishToken: ((token: string) => void) | null = null;
    const source = mockGithub();
    // A token lookup that does not watch the attempt's signal.
    source.token = () => new Promise<string>((resolve) => (finishToken = resolve));
    const controller = new AbortController();
    const work = vi.fn();
    const pending = withRepairRuntime(request(), deps({ source }), work, controller.signal);
    await vi.waitFor(() => expect(finishToken).not.toBeNull());
    controller.abort();
    expect(await pending).toMatchObject({ status: "blocked", reason: "cancelled" });
    // The lookup finishes later: the preparation stops at its next check, with no sandbox.
    const init = vi.spyOn(executor, "init");
    finishToken!(GITHUB_TOKEN);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(init).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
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

describe("several attempts on one agent", () => {
  /** An attempt with its own sandbox folder, whose commands matching `hold` wait for `release`. */
  function attempt(name: string, hold?: RegExp) {
    const sandbox = new LocalTestExecutor({
      workspace: join(root, name),
      pathPrefix: timeoutShim(root),
    });
    const exec = sandbox.exec.bind(sandbox);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const held = { reached: false };
    sandbox.exec = async (command, options) => {
      if (hold?.test(command)) {
        held.reached = true;
        await released;
      }
      return exec(command, options);
    };
    const d = deps({
      createExecutor: () => sandbox,
      scratchDir: join(root, `${name}-scratch`),
    });
    return { deps: d, sandbox, held, release, request: request({ attemptId: name }) };
  }

  it("fetches the next base only once the last one is in its sandbox, but during its install", async () => {
    const first = attempt("first", /tar -xf/);
    const second = attempt("second", /npm ci/);
    const third = attempt("third");
    const one = prepareRepairRuntime(first.request, first.deps);
    await vi.waitFor(() => expect(first.held.reached).toBe(true), { timeout: 30_000 });
    const two = prepareRepairRuntime(second.request, second.deps);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(second.deps.source.calls).toHaveLength(0);

    first.release();
    await vi.waitFor(() => expect(second.held.reached).toBe(true), { timeout: 30_000 });
    expect(second.deps.source.calls).toHaveLength(1);
    // The second attempt is still installing, and no longer holds up the third.
    expect(await prepareRepairRuntime(third.request, third.deps)).toMatchObject({
      status: "ready",
    });
    second.release();
    expect(await one).toMatchObject({ status: "ready" });
    expect(await two).toMatchObject({ status: "ready" });
  }, 120_000);

  it("ends a waiting attempt at its deadline or cancel, without a fetch, and lets the next one go", async () => {
    const first = attempt("first", /tar -xf/);
    const late = attempt("late");
    const cancelled = attempt("cancelled");
    const next = attempt("next");
    const one = prepareRepairRuntime(first.request, first.deps);
    await vi.waitFor(() => expect(first.held.reached).toBe(true), { timeout: 30_000 });

    const controller = new AbortController();
    const waiting = withRepairRuntime(
      cancelled.request,
      cancelled.deps,
      vi.fn(),
      controller.signal,
    );
    expect(
      await withRepairRuntime({ ...late.request, deadlineMs: 300 }, late.deps, vi.fn()),
    ).toMatchObject({ status: "blocked", reason: "deadline" });
    controller.abort();
    expect(await waiting).toMatchObject({ status: "blocked", reason: "cancelled" });

    // Both ended while the first attempt still has its turn.
    const last = prepareRepairRuntime(next.request, next.deps);
    first.release();
    expect(await one).toMatchObject({ status: "ready" });
    expect(await last).toMatchObject({ status: "ready" });
    expect(late.deps.source.calls).toHaveLength(0);
    expect(cancelled.deps.source.calls).toHaveLength(0);
  }, 120_000);
});

const toolchainInstalled = existsSync(
  join(TOOLCHAIN, "node_modules/traceroot-cli/bin/traceroot.mjs"),
);

describe.skipIf(!toolchainInstalled)(
  "the harness against a prepared runtime (host shell stand-in)",
  { timeout: 60_000 },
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
