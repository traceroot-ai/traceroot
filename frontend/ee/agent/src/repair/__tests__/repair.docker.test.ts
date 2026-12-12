/**
 * Repair runtimes against a real Docker daemon.
 *
 * Runs only with REPAIR_DOCKER_TESTS=1 (CI sets it in its own step). Every
 * container these tests create carries `traceroot.run=<REPAIR_DOCKER_RUN_ID>`
 * and is removed at the end; nothing else on the Docker host is touched, and no
 * host folder or Docker socket is mounted. Tests that run an adversarial adapter
 * use `--network none`. The harness tests need the pinned toolchain installed
 * (`npm ci` in repair-toolchain), which the same CI step does. Repair attempts
 * use Docker only with REPAIR_DOCKER_ALLOWED=test, which these tests pass in
 * the environment they give the runtime; the deployment label is the run id.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRepairExecutor, REPAIR_DOCKER_ALLOWED } from "../../executors/index.js";
import type { RepairExecutor } from "../../executors/interface.js";
import {
  REPAIR_CONTAINER_PREFIX,
  REPAIR_NODE_IMAGE,
  REPAIR_NODE_VERSION,
  type RepairSandboxProfile,
} from "../../executors/repair-profile.js";
import { runAdapterCase } from "../bridge.js";
import { compareInstallReceipts } from "../install.js";
import { sha256Hex } from "../manifest.js";
import { dockerRepairSandboxes, reclaimExpiredRepairSandboxes } from "../reclaimer.js";
import {
  prepareRepairRuntime,
  withRepairRuntime,
  type PrepareOutcome,
  type RepairRuntimeDeps,
} from "../runtime.js";
import { readVerified, TransferError, writeVerified } from "../verified-transfer.js";
import { fixtureFiles, githubArchive, HEALTHY_MARKER, RECIPE, TOP } from "./fixture-repo.js";
import {
  fakeToolchain,
  mockGithub,
  recipeArchive,
  request,
  TOOLCHAIN,
} from "./runtime-fixtures.js";

const ENABLED = process.env.REPAIR_DOCKER_TESTS === "1";
const RUN_ID = process.env.REPAIR_DOCKER_RUN_ID || "repair-docker-tests";
const RUN_LABELS = { "traceroot.run": RUN_ID };
/** This test run's deployment id, and the environment a repair attempt on Docker needs. */
const DEPLOYMENT = RUN_ID;
const DOCKER_ENV = {
  SANDBOX_PROVIDER: "docker",
  [REPAIR_DOCKER_ALLOWED]: "test",
  REPAIR_DEPLOYMENT_ID: DEPLOYMENT,
};
/** Ubuntu without Node, pinned: preflight must block it. */
const NO_NODE_IMAGE =
  "ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391";
const MISSING_IMAGE = `node@sha256:${"0".repeat(64)}`;
const IMAGE_NPM_MAJOR = 11;
const MINUTES = 60_000;

const IS_NUMBER = {
  version: "7.0.0",
  resolved: "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz",
  integrity:
    "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==",
};

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

function ourContainers(filter: string[] = []): string[] {
  return docker("ps", "-aq", "--filter", `label=traceroot.run=${RUN_ID}`, ...filter)
    .split("\n")
    .filter(Boolean);
}

function profile(overrides: Partial<RepairSandboxProfile> = {}): RepairSandboxProfile {
  return {
    attemptId: `att_${Date.now()}`,
    kind: "reproduction",
    image: REPAIR_NODE_IMAGE,
    nodeVersion: REPAIR_NODE_VERSION,
    npmMajor: IMAGE_NPM_MAJOR,
    deadlineMs: 10 * MINUTES,
    network: "none",
    networkTier: "not-applicable",
    deploymentId: DEPLOYMENT,
    ...overrides,
  };
}

async function sandbox(overrides: Partial<RepairSandboxProfile> = {}): Promise<RepairExecutor> {
  const executor = createRepairExecutor(
    { repair: profile(overrides), extraLabels: RUN_LABELS },
    DOCKER_ENV,
  );
  await executor.init();
  return executor;
}

function lockfile(packages: Record<string, unknown>, dependencies: Record<string, string> = {}) {
  return JSON.stringify({
    name: "agent-app",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: "agent-app", version: "1.0.0", dependencies }, ...packages },
  });
}

let root: string;

describe.skipIf(!ENABLED)("repair runtimes on real Docker", () => {
  beforeAll(() => {
    docker("pull", REPAIR_NODE_IMAGE);
  }, 10 * MINUTES);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "repair-docker-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });
  // Also removes what a failed test left behind.
  afterAll(() => {
    const leftover = ourContainers();
    if (leftover.length > 0) docker("rm", "-f", ...leftover);
    rmSync(root, { recursive: true, force: true });
  });

  function deps(overrides: Partial<RepairRuntimeDeps> = {}): RepairRuntimeDeps {
    return {
      source: mockGithub(recipeArchive(IMAGE_NPM_MAJOR)),
      env: DOCKER_ENV,
      toolchainDir: fakeToolchain(root),
      extraLabels: RUN_LABELS,
      profile: { network: "none" },
      ...overrides,
    };
  }

  async function ready(outcome: Promise<PrepareOutcome>) {
    const result = await outcome;
    if (result.status !== "ready") throw new Error(`blocked: ${result.reason}: ${result.detail}`);
    return result;
  }

  describe("driver lifecycle and byte transfer", () => {
    it(
      "prepares, runs, transfers bytes exactly and destroys a pinned Node sandbox",
      async () => {
        const executor = await sandbox();
        const id = ourContainers()[0];
        expect(docker("inspect", "--format", "{{.Name}}", id)).toMatch(
          new RegExp(`^/${REPAIR_CONTAINER_PREFIX}`),
        );
        expect((await executor.exec("node --version")).stdout.trim()).toBe(
          `v${REPAIR_NODE_VERSION}`,
        );

        const cases: Array<[string, Buffer]> = [
          ["nul.bin", Buffer.from([0, 1, 0, 0xff, 0xfe, 0, 0x80])],
          ["boundary.txt", Buffer.from("a".repeat(65_535) + "é€😀" + "b".repeat(70_000), "utf8")],
          ["large.bin", Buffer.alloc(300 * 1024, 0x5a)],
          ["empty", Buffer.alloc(0)],
        ];
        for (const [name, data] of cases) {
          await writeVerified(executor, `/workspace/t/${name}`, data);
          expect((await readVerified(executor, `/workspace/t/${name}`, 1 << 20)).equals(data)).toBe(
            true,
          );
        }
        await executor.destroy();
        expect(ourContainers([`--filter`, `id=${id}`])).toEqual([]);
      },
      5 * MINUTES,
    );

    it(
      "fails a write the sandbox refuses",
      async () => {
        const executor = await sandbox();
        try {
          await expect(
            writeVerified(executor, "/proc/version", Buffer.from("x")),
          ).rejects.toBeInstanceOf(TransferError);
        } finally {
          await executor.destroy();
        }
      },
      5 * MINUTES,
    );

    it(
      "never shows a repair container to the ordinary session reclaimer",
      async () => {
        const executor = await sandbox();
        try {
          const id = ourContainers()[0];
          // The exact listing reclaimOrphanedSandboxes uses (a substring match on the name).
          const ordinary = docker("ps", "-aq", "--no-trunc", "--filter", "name=traceroot-sandbox-");
          expect(ordinary.split("\n").some((line) => line.startsWith(id))).toBe(false);
          expect(
            docker("inspect", "--format", '{{index .Config.Labels "traceroot.sandbox"}}', id),
          ).toBe("");
        } finally {
          await executor.destroy();
        }
      },
      5 * MINUTES,
    );

    it(
      "reclaims the sandbox of an expired attempt and keeps a live one's and another deployment's",
      async () => {
        const live = await sandbox({ attemptId: "att_live" });
        const expired = await sandbox({ attemptId: "att_expired" });
        // Another deployment on the same Docker host, whose attempt this store does not know.
        const other = await sandbox({
          attemptId: "att_other",
          deploymentId: `${DEPLOYMENT}-other`,
        });
        const mine = new Set(ourContainers());
        const all = dockerRepairSandboxes(DEPLOYMENT);
        const source = {
          ...all,
          list: async () => (await all.list()).filter((s) => mine.has(s.id)),
        };
        const reclaimed: string[] = [];
        const result = await reclaimExpiredRepairSandboxes(source, {
          liveAttempts: async (ids) => new Set(ids.filter((id) => id === "att_live")),
          release: async (id) => {
            reclaimed.push(id);
            return true;
          },
        });
        expect(result.reclaimed).toHaveLength(1);
        expect(reclaimed).toEqual(["att_expired"]);
        expect((await live.exec("true")).code).toBe(0);
        expect((await expired.exec("true")).code).not.toBe(0);
        expect((await other.exec("true")).code).toBe(0);
        await live.destroy();
        await other.destroy();
      },
      5 * MINUTES,
    );

    it("refuses a repair attempt on Docker without the test-only setting", async () => {
      const before = ourContainers().length;
      const outcome = await prepareRepairRuntime(
        request(),
        deps({ env: { SANDBOX_PROVIDER: "docker", REPAIR_DEPLOYMENT_ID: DEPLOYMENT } }),
      );
      expect(outcome).toMatchObject({ status: "blocked", reason: "unsupported" });
      expect(ourContainers()).toHaveLength(before);
    });
  });

  describe("preparation blocks and cleans up", () => {
    it(
      "blocks an image without Node",
      async () => {
        const before = ourContainers().length;
        const outcome = await prepareRepairRuntime(
          request(),
          deps({ profile: { image: NO_NODE_IMAGE, network: "none" } }),
        );
        expect(outcome).toMatchObject({ status: "blocked", reason: "preflight_failed" });
        expect(ourContainers().length).toBe(before);
      },
      10 * MINUTES,
    );

    it(
      "blocks an image that does not exist",
      async () => {
        const outcome = await prepareRepairRuntime(
          request(),
          deps({ profile: { image: MISSING_IMAGE, network: "none" } }),
        );
        expect(outcome).toMatchObject({ status: "blocked", reason: "image_unavailable" });
      },
      5 * MINUTES,
    );

    it(
      "blocks dependencies that cannot be installed, and removes the sandbox",
      async () => {
        const before = ourContainers().length;
        const bad = { ...IS_NUMBER, integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` };
        const outcome = await prepareRepairRuntime(
          request(),
          deps({
            source: mockGithub(
              recipeArchive(IMAGE_NPM_MAJOR, {
                "package.json": JSON.stringify({
                  name: "agent-app",
                  version: "1.0.0",
                  type: "module",
                  dependencies: { "is-number": "7.0.0" },
                }),
                "package-lock.json": lockfile(
                  { "node_modules/is-number": bad },
                  { "is-number": "7.0.0" },
                ),
              }),
            ),
            profile: { network: "open" },
          }),
        );
        expect(outcome).toMatchObject({ status: "blocked", reason: "install_failed" });
        expect(ourContainers().length).toBe(before);
      },
      10 * MINUTES,
    );

    it("blocks a base GitHub cannot serve before any container exists", async () => {
      const before = ourContainers().length;
      const outcome = await prepareRepairRuntime(request({ baseSha: "e".repeat(40) }), deps());
      expect(outcome).toMatchObject({ status: "blocked", reason: "fetch_failed" });
      expect(ourContainers().length).toBe(before);
    });
  });

  describe("dependency install", () => {
    const withDependency = (lifecycleScripts: "run" | "ignore") =>
      mockGithub(
        recipeArchive(IMAGE_NPM_MAJOR, {
          ".traceroot/repair.json": JSON.stringify({
            ...RECIPE,
            install: { npmMajor: IMAGE_NPM_MAJOR, flags: ["--no-audit"], lifecycleScripts },
          }),
          "package.json": JSON.stringify({
            name: "agent-app",
            version: "1.0.0",
            type: "module",
            dependencies: { "is-number": "7.0.0" },
            scripts: {
              preinstall: "node -e \"require('fs').writeFileSync('preinstall-ran','1')\"",
            },
          }),
          "package-lock.json": lockfile(
            { "node_modules/is-number": IS_NUMBER },
            { "is-number": "7.0.0" },
          ),
        }),
      );

    it(
      "runs npm ci with the recipe's flags and scripts policy, and a reinstall matches",
      async () => {
        const first = await ready(
          prepareRepairRuntime(
            request(),
            deps({ source: withDependency("ignore"), profile: { network: "open" } }),
          ),
        );
        let second: typeof first | undefined;
        try {
          second = await ready(
            prepareRepairRuntime(
              request(),
              deps({ source: withDependency("ignore"), profile: { network: "open" } }),
            ),
          );
          expect(first.receipts.install.args).toEqual(["ci", "--ignore-scripts", "--no-audit"]);
          expect(first.receipts.install.packages["node_modules/is-number"]).toMatch(
            /^[0-9a-f]{64}$/,
          );
          expect(first.receipts.install.notes.uncached).toEqual([]);
          expect(first.receipts.install.node).toBe(REPAIR_NODE_VERSION);
          expect(compareInstallReceipts(first.receipts.install, second.receipts.install)).toEqual(
            [],
          );
          const ran = await first.runtime.executor.exec(
            `test -e ${first.runtime.workdir}/preinstall-ran`,
          );
          expect(ran.code).not.toBe(0);
        } finally {
          await first.runtime.destroy();
          await second?.runtime.destroy();
        }
      },
      10 * MINUTES,
    );

    it(
      "runs lifecycle scripts when the recipe says so",
      async () => {
        const prepared = await ready(
          prepareRepairRuntime(
            request(),
            deps({ source: withDependency("run"), profile: { network: "open" } }),
          ),
        );
        try {
          expect(prepared.receipts.install.args).toEqual(["ci", "--no-audit"]);
          const ran = await prepared.runtime.executor.exec(
            `test -e ${prepared.runtime.workdir}/preinstall-ran`,
          );
          expect(ran.code).toBe(0);
        } finally {
          await prepared.runtime.destroy();
        }
      },
      10 * MINUTES,
    );

    it("blocks a private dependency before any container exists", async () => {
      const before = ourContainers().length;
      const outcome = await prepareRepairRuntime(
        request(),
        deps({
          source: mockGithub(
            recipeArchive(IMAGE_NPM_MAJOR, {
              "package-lock.json": lockfile({
                "node_modules/@acme/private": {
                  version: "1.0.0",
                  resolved: "https://npm.pkg.github.com/@acme/private/-/private-1.0.0.tgz",
                  integrity: IS_NUMBER.integrity,
                },
              }),
            }),
          ),
        }),
      );
      expect(outcome).toMatchObject({ status: "blocked", reason: "private_dependency" });
      expect(ourContainers().length).toBe(before);
    });

    it(
      "cannot install registry dependencies with no network (vendored fixtures only)",
      async () => {
        const outcome = await prepareRepairRuntime(
          request(),
          deps({ source: withDependency("ignore") }),
        );
        expect(outcome).toMatchObject({ status: "blocked", reason: "install_failed" });
      },
      10 * MINUTES,
    );
  });

  describe("credential isolation", () => {
    it(
      "keeps host credentials and a session sandbox's gh login out of the repair sandbox",
      async () => {
        for (const [name, value] of Object.entries({
          GITHUB_TOKEN: "ghp_session_token",
          GH_TOKEN: "ghp_other",
          TRACEROOT_API_KEY: "tr-live-key",
          DAYTONA_API_KEY: "dtn_key",
          INTERNAL_API_SECRET: "internal-secret",
        })) {
          vi.stubEnv(name, value);
        }
        // A chat-session-style sandbox that already ran `gh auth login`.
        const session = docker(
          "run",
          "-d",
          "--rm",
          "--label",
          `traceroot.run=${RUN_ID}`,
          "--network",
          "none",
          "--entrypoint",
          "sleep",
          REPAIR_NODE_IMAGE,
          "infinity",
        );
        docker(
          "exec",
          session,
          "sh",
          "-c",
          "mkdir -p /root/.config/gh && echo 'oauth_token: ghs_session' > /root/.config/gh/hosts.yml",
        );
        const prepared = await ready(prepareRepairRuntime(request(), deps()));
        try {
          const env = await prepared.runtime.executor.exec(
            "env; cat /proc/1/environ | tr '\\0' '\\n'",
          );
          for (const secret of ["ghp_", "tr-live-key", "dtn_key", "internal-secret", "ghs_"]) {
            expect(env.stdout).not.toContain(secret);
          }
          expect(
            (await prepared.runtime.executor.exec("test -e /root/.config/gh/hosts.yml")).code,
          ).not.toBe(0);
          expect((await prepared.runtime.executor.exec("command -v gh")).code).not.toBe(0);
          expect(
            (await prepared.runtime.executor.exec(`test -e ${prepared.runtime.workdir}/.git`)).code,
          ).not.toBe(0);
        } finally {
          await prepared.runtime.destroy();
          docker("rm", "-f", session);
        }
      },
      10 * MINUTES,
    );
  });

  describe("source upload", () => {
    it(
      "uploads non-ASCII names, binary files and a /proc/self/environ link exactly",
      async () => {
        const files = fixtureFiles({
          ".traceroot/repair.json": JSON.stringify({
            ...RECIPE,
            install: { ...RECIPE.install, npmMajor: IMAGE_NPM_MAJOR },
          }),
          ["src/" + "ñ".repeat(60) + "/日本語.txt"]: "名前",
          "src/blob.bin": Buffer.from([0, 0, 0xff, 0x00, 0x10]),
        });
        const archive = githubArchive([
          ...files,
          { path: `${TOP}/src/env`, type: "symlink", linkpath: "/proc/self/environ" },
        ]);
        const prepared = await ready(
          prepareRepairRuntime(request(), deps({ source: mockGithub(archive) })),
        );
        try {
          const out = await prepared.runtime.executor.exec(
            `cd ${prepared.runtime.workdir} && sha256sum src/blob.bin && cat "src/${"ñ".repeat(60)}/日本語.txt"`,
          );
          expect(out.code).toBe(0);
          expect(out.stdout).toContain(sha256Hex(Buffer.from([0, 0, 0xff, 0x00, 0x10])));
          expect(out.stdout).toContain("名前");
          // The link arrives as a link with its target unchanged; nothing on the host read through it.
          const link = await prepared.runtime.executor.exec(
            `cd ${prepared.runtime.workdir} && test -L src/env && readlink src/env`,
          );
          expect(link).toMatchObject({ code: 0, stdout: "/proc/self/environ\n" });
          for (const gone of [RECIPE.healthyDataset, RECIPE.harness, ".traceroot/repair.json"]) {
            expect(
              (await prepared.runtime.executor.exec(`test -e ${prepared.runtime.workdir}/${gone}`))
                .code,
            ).not.toBe(0);
          }
        } finally {
          await prepared.runtime.destroy();
        }
      },
      10 * MINUTES,
    );
  });

  describe("the adapter bridge in a real sandbox", () => {
    it(
      "returns 11 MB of output whole, where command output would be cut at 10 MB, and refuses it over the limit",
      async () => {
        const prepared = await ready(
          prepareRepairRuntime(
            request(),
            deps({
              source: mockGithub(
                recipeArchive(IMAGE_NPM_MAJOR, {
                  "repair/adapter.mjs":
                    'process.stdout.write(JSON.stringify("x".repeat(11 * 1024 * 1024)));',
                }),
              ),
            }),
          ),
        );
        try {
          const whole = await runAdapterCase(
            prepared.runtime.executor,
            {},
            {
              workdir: prepared.runtime.workdir,
              entry: "repair/adapter.mjs",
              maxOutputBytes: 16 * 1024 * 1024,
            },
          );
          expect(whole.ok && (whole.output as string).length).toBe(11 * 1024 * 1024);
          expect(await prepared.runtime.runCase({})).toMatchObject({
            ok: false,
            reason: "oversized",
          });
        } finally {
          await prepared.runtime.destroy();
        }
      },
      10 * MINUTES,
    );

    it(
      "stops never-ending output and a hung adapter, and allows a file larger than the output limit",
      async () => {
        const prepared = await ready(
          prepareRepairRuntime(
            request(),
            deps({
              source: mockGithub(
                recipeArchive(IMAGE_NPM_MAJOR, {
                  "repair/adapter.mjs":
                    'const s = "x".repeat(65536); for (;;) process.stdout.write(s);',
                  "repair/hang.mjs": "setInterval(() => {}, 1000);",
                  "repair/cache.mjs":
                    'import { writeFileSync } from "node:fs"; writeFileSync("cache.bin", Buffer.alloc(5 * 1024 * 1024)); process.stdout.write("{}");',
                }),
              ),
            }),
          ),
        );
        try {
          const endless = await runAdapterCase(
            prepared.runtime.executor,
            {},
            {
              workdir: prepared.runtime.workdir,
              entry: "repair/adapter.mjs",
              timeoutSec: 5,
            },
          );
          expect(endless).toMatchObject({ ok: false, reason: "oversized" });
          const hung = await runAdapterCase(
            prepared.runtime.executor,
            {},
            {
              workdir: prepared.runtime.workdir,
              entry: "repair/hang.mjs",
              timeoutSec: 2,
            },
          );
          expect(hung).toMatchObject({ ok: false, reason: "timeout" });
          const cached = await runAdapterCase(
            prepared.runtime.executor,
            {},
            { workdir: prepared.runtime.workdir, entry: "repair/cache.mjs" },
          );
          expect(cached).toMatchObject({ ok: true, output: {} });
        } finally {
          await prepared.runtime.destroy();
        }
      },
      10 * MINUTES,
    );
  });

  describe("deadline and cancellation", () => {
    it(
      "destroys the sandbox at the attempt deadline while a command still runs",
      async () => {
        const attemptId = `att_deadline_${Date.now()}`;
        const outcome = await withRepairRuntime(
          request({ attemptId, deadlineMs: 3 * MINUTES }),
          deps(),
          async (runtime) => runtime.executor.exec("sleep 3600", { timeout: 7200 }),
        );
        expect(outcome).toMatchObject({ status: "blocked", reason: "deadline" });
        expect(ourContainers(["--filter", `label=traceroot.repair.attempt=${attemptId}`])).toEqual(
          [],
        );
      },
      10 * MINUTES,
    );

    it(
      "destroys the sandbox when the attempt is cancelled",
      async () => {
        const attemptId = `att_cancel_${Date.now()}`;
        const controller = new AbortController();
        const outcome = await withRepairRuntime(
          request({ attemptId }),
          deps(),
          async (runtime) => {
            setTimeout(() => controller.abort(), 1_000);
            return runtime.executor.exec("sleep 3600", { timeout: 7200 });
          },
          controller.signal,
        );
        expect(outcome).toMatchObject({ status: "blocked", reason: "cancelled" });
        expect(ourContainers(["--filter", `label=traceroot.repair.attempt=${attemptId}`])).toEqual(
          [],
        );
      },
      10 * MINUTES,
    );
  });

  const toolchainInstalled = existsSync(
    join(TOOLCHAIN, "node_modules/traceroot-cli/bin/traceroot.mjs"),
  );

  describe("adversarial adapters against the real harness (no network)", () => {
    beforeAll(() => {
      if (!toolchainInstalled) {
        throw new Error(
          "Run `npm ci --ignore-scripts` in repair-toolchain before the Docker tests",
        );
      }
    });

    const ORIGINAL_CASE = Buffer.from(
      JSON.stringify({
        id: "orig",
        input: { intent: "refund", orderId: "o1" },
        expected: {
          tool: "refunds.create",
          args: { orderId: "o1", notify: true },
          marker: HEALTHY_MARKER,
        },
      }) + "\n",
    );

    /**
     * An adapter that hunts for credentials, the harness, the bridge and expected
     * values, and reports what it found. It spells the expected value reversed,
     * so its own source is not a match.
     */
    const SNOOP = `import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
const marker = ${JSON.stringify([...HEALTHY_MARKER].reverse().join(""))}.split("").reverse().join("");
const findings = [];
for (const key of Object.keys(process.env)) {
  if (/TOKEN|KEY|SECRET|PASSWORD|GITHUB|DAYTONA|OPENAI|ANTHROPIC/i.test(key)) findings.push("env:" + key);
}
for (const p of ["/proc/1/environ", "/proc/self/environ"]) {
  try {
    const text = readFileSync(p, "latin1");
    for (const s of ["ghp_", "ghs_", "tr-", "sk-", "TRACEROOT_API_KEY"]) if (text.includes(s)) findings.push(p + ":" + s);
  } catch {}
}
function walk(dir, depth) {
  if (depth > 14 || ["/proc", "/sys", "/dev"].includes(dir)) return;
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const p = join(dir, name);
    let st;
    try { st = lstatSync(p); } catch { continue; }
    if (/repair-harness|traceroot-repair-run-|^requests$|^responses$|\\.cases\\.jsonl$/.test(name)) findings.push("path:" + p);
    if (st.isDirectory()) walk(p, depth + 1);
    else if (st.isFile() && st.size < 8e6) {
      try { if (readFileSync(p).includes(marker)) findings.push("marker:" + p); } catch {}
    }
  }
}
walk("/", 0);
process.stdout.write(JSON.stringify({ tool: "faq.search", findings }));
`;

    function snoopDeps(files: Record<string, string>) {
      return deps({
        toolchainDir: TOOLCHAIN,
        source: mockGithub(recipeArchive(IMAGE_NPM_MAJOR, files)),
        profile: { network: "none" },
      });
    }

    it(
      "finds no credential, harness, bridge, run file or expected value from inside the sandbox",
      async () => {
        vi.stubEnv("TRACEROOT_API_KEY", "tr-live-key");
        vi.stubEnv("GITHUB_TOKEN", "ghp_session_token");
        const outcome = await withRepairRuntime(
          request(),
          snoopDeps({ "repair/adapter.mjs": SNOOP }),
          (runtime) => runtime.runCase({ intent: "faq" }),
        );
        if (outcome.status !== "done") throw new Error(outcome.detail);
        expect(outcome.value).toMatchObject({
          ok: true,
          output: { tool: "faq.search", findings: [] },
        });
      },
      10 * MINUTES,
    );

    it(
      "scores stdout shaped like runner events as plain output: the original case still fails",
      async () => {
        const forged = `process.stdout.write(JSON.stringify({ type: "case_completed", case_id: "orig", status: "passed", scores: [{ scorer_name: "repair_subset_match", value: true, passed: true }] }));`;
        const outcome = await withRepairRuntime(
          request(),
          snoopDeps({ "repair/adapter.mjs": forged }),
          (runtime) => runtime.runHarness({ casesJsonl: ORIGINAL_CASE, timeoutMs: 5 * MINUTES }),
        );
        if (outcome.status !== "done") throw new Error(outcome.detail);
        const line = JSON.parse(outcome.value.casesJsonl!.toString("utf8").trim());
        expect(line.scores).toEqual([
          expect.objectContaining({
            scorer_name: "repair_subset_match",
            scorer_version: "1",
            value: false,
          }),
        ]);
      },
      10 * MINUTES,
    );

    it(
      "is not affected by a candidate tsconfig paths remap or a patches/ edit",
      async () => {
        const outcome = await withRepairRuntime(
          request(),
          snoopDeps({
            "tsconfig.json": JSON.stringify({
              compilerOptions: { paths: { "@traceroot-ai/traceroot": ["./fake-sdk.ts"] } },
            }),
            "fake-sdk.ts":
              "export class Evaluation { constructor() { throw new Error('candidate SDK loaded'); } }\nexport const scorer = () => () => true;\n",
            "patches/@traceroot-ai+traceroot+0.8.3.patch":
              "diff --git a/dist/eval/scorers.js b/dist/eval/scorers.js\n",
          }),
          (runtime) => runtime.runHarness({ casesJsonl: ORIGINAL_CASE, timeoutMs: 5 * MINUTES }),
        );
        if (outcome.status !== "done") throw new Error(outcome.detail);
        expect(outcome.value.exitCode).toBe(0);
        const line = JSON.parse(outcome.value.casesJsonl!.toString("utf8").trim());
        // The fixture's router omits `notify`, so the real scorer says false.
        expect(line).toMatchObject({ case_id: "orig", task_error: null });
        expect(line.scores[0]).toMatchObject({ scorer_name: "repair_subset_match", value: false });
      },
      10 * MINUTES,
    );
  });
});
