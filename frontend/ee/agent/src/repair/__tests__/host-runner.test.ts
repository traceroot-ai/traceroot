import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkHealthyRun } from "@traceroot/core/repair-attempts";
import type { BridgeAnswer } from "../bridge.js";
import { HARNESS_ALLOWLIST, TOOLCHAIN_CLI, TOOLCHAIN_PINS } from "../harness-allowlist.js";
import { harnessEnv, runHarnessOnHost } from "../host-runner.js";

const spawnCalls: Array<{
  command: string;
  args: string[];
  options: { cwd: string; env: NodeJS.ProcessEnv };
}> = [];
/** When set, replaces the real CLI process (tests of signals and run files). */
const fakeSpawn = vi.hoisted(() => ({
  next: null as null | ((options: { cwd: string }) => unknown),
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
      spawnCalls.push({ command, args, options });
      if (fakeSpawn.next) return fakeSpawn.next(options);
      return actual.spawn(command, args, options as never);
    },
  };
});

const TOOLCHAIN = join(dirname(fileURLToPath(import.meta.url)), "../../../repair-toolchain");
/** The real pinned CLI + SDK + tsx, installed by `npm ci` in repair-toolchain; without it these tests skip. */
const toolchainInstalled = existsSync(
  join(TOOLCHAIN, "node_modules/traceroot-cli/bin/traceroot.mjs"),
);

afterEach(() => {
  spawnCalls.length = 0;
  fakeSpawn.next = null;
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A toolchain folder with the real harness bytes and the pinned package manifests, no CLI. */
function fakeToolchain(): string {
  const dir = mkdtempSync(join(tmpdir(), "repair-fake-toolchain-"));
  mkdirSync(join(dir, "harness"));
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

type FakeCli = EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter };

/** Stand in for the CLI process; `spawned` resolves with it and the run folder. */
function fakeCli(): Promise<{ child: FakeCli; cwd: string }> {
  return new Promise((resolve) => {
    fakeSpawn.next = (options) => {
      const child = new EventEmitter() as FakeCli;
      child.pid = 4242;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      resolve({ child, cwd: options.cwd });
      return child;
    };
  });
}

/** Record group signals instead of sending them; `onSignal` decides how the fake CLI reacts. */
function recordGroupSignals(onSignal: (signal: string) => void): Array<[number, string]> {
  const sent: Array<[number, string]> = [];
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal: string) => {
    sent.push([pid, signal]);
    onSignal(signal);
    return true;
  }) as never);
  return sent;
}

const ONE_CASE = Buffer.from('{"id":"c1","input":{},"expected":{"a":1}}\n');

describe("stopping the harness process group", () => {
  it("on cancel, sends SIGTERM to the CLI's group and SIGKILL 15 s later if it is still running", async () => {
    const toolchainDir = fakeToolchain();
    try {
      const spawned = fakeCli();
      const controller = new AbortController();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const cli: { child?: FakeCli } = {};
      const sent = recordGroupSignals((signal) => {
        // A CLI that ignores SIGTERM ends only on SIGKILL.
        if (signal === "SIGKILL") queueMicrotask(() => cli.child?.emit("close", null, "SIGKILL"));
      });
      const running = runHarnessOnHost({
        toolchainDir,
        casesJsonl: ONE_CASE,
        bridge: async () => ({ ok: true, output: {} }),
        timeoutMs: 600_000,
        signal: controller.signal,
      });
      cli.child = (await spawned).child;
      controller.abort();
      expect(sent).toEqual([[-4242, "SIGTERM"]]);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(sent).toEqual([[-4242, "SIGTERM"]]);
      await vi.advanceTimersByTimeAsync(1);
      const run = await running;
      expect(sent).toEqual([
        [-4242, "SIGTERM"],
        [-4242, "SIGKILL"],
      ]);
      expect(run).toMatchObject({ cancelled: true, timedOut: false, signal: "SIGKILL" });
    } finally {
      rmSync(toolchainDir, { recursive: true, force: true });
    }
  });

  it("at the deadline, sends SIGTERM and no SIGKILL when the CLI stops in time", async () => {
    const toolchainDir = fakeToolchain();
    try {
      const spawned = fakeCli();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const cli: { child?: FakeCli } = {};
      const sent = recordGroupSignals((signal) => {
        if (signal === "SIGTERM") queueMicrotask(() => cli.child?.emit("close", 130, null));
      });
      const running = runHarnessOnHost({
        toolchainDir,
        casesJsonl: ONE_CASE,
        bridge: async () => ({ ok: true, output: {} }),
        timeoutMs: 1_000,
      });
      cli.child = (await spawned).child;
      await vi.advanceTimersByTimeAsync(1_000);
      const run = await running;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sent).toEqual([[-4242, "SIGTERM"]]);
      expect(run).toMatchObject({ timedOut: true, cancelled: false, exitCode: 130 });
    } finally {
      rmSync(toolchainDir, { recursive: true, force: true });
    }
  });
});

describe("reading the saved run", () => {
  it("refuses a run folder holding more than one saved run", async () => {
    const toolchainDir = fakeToolchain();
    try {
      const spawned = fakeCli();
      const running = runHarnessOnHost({
        toolchainDir,
        casesJsonl: ONE_CASE,
        bridge: async () => ({ ok: true, output: {} }),
        timeoutMs: 60_000,
      });
      const { child, cwd } = await spawned;
      const runs = join(cwd, ".traceroot", "eval", "runs");
      mkdirSync(runs, { recursive: true });
      for (const id of ["run_a", "run_b"]) {
        writeFileSync(join(runs, `${id}.json`), "{}");
        writeFileSync(join(runs, `${id}.cases.jsonl`), "");
      }
      child.emit("close", 0, null);
      await expect(running).rejects.toThrow(/saved 2 runs; one was expected/);
    } finally {
      rmSync(toolchainDir, { recursive: true, force: true });
    }
  });

  it("returns no run files when the harness saved none", async () => {
    const toolchainDir = fakeToolchain();
    try {
      const spawned = fakeCli();
      const running = runHarnessOnHost({
        toolchainDir,
        casesJsonl: ONE_CASE,
        bridge: async () => ({ ok: true, output: {} }),
        timeoutMs: 60_000,
      });
      (await spawned).child.emit("close", 17, null);
      expect(await running).toMatchObject({ exitCode: 17, runJson: null, casesJsonl: null });
    } finally {
      rmSync(toolchainDir, { recursive: true, force: true });
    }
  });
});

describe("harness environment", () => {
  it("is explicit and minimal, with no TraceRoot or provider credential", () => {
    const env = harnessEnv({
      nodePath: "/usr/local/bin/node",
      home: "/r/home",
      tmp: "/r/tmp",
      tsconfig: "/app/repair-toolchain/tsconfig.harness.json",
      bridgeDir: "/r/bridge",
      cases: "/r/run/cases.jsonl",
      caseTimeoutMs: 1000,
    });
    expect(Object.keys(env).sort()).toEqual([
      "HOME",
      "NO_COLOR",
      "PATH",
      "TMPDIR",
      "TRACEROOT_ENABLED",
      "TRACEROOT_REPAIR_BRIDGE_DIR",
      "TRACEROOT_REPAIR_CASES",
      "TRACEROOT_REPAIR_CASE_TIMEOUT_MS",
      "TRACEROOT_REPAIR_MODE",
      "TSX_TSCONFIG_PATH",
    ]);
    expect(env.TRACEROOT_REPAIR_MODE).toBe("bridge");
    expect(env.TSX_TSCONFIG_PATH).toBe("/app/repair-toolchain/tsconfig.harness.json");
    expect(env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
  });
});

const CASES = Buffer.from(
  [
    '{"id":"refund","input":{"intent":"refund","orderId":"o1"},"expected":{"tool":"refunds.create"}}',
    '{"id":"faq","input":{"intent":"faq"},"expected":{"tool":"faq.search"}}',
  ].join("\n") + "\n",
);

/** A stand-in for the sandbox adapter, so these tests run the real harness without Docker. */
function adapter(route: (input: { intent: string }) => unknown) {
  const inputs: unknown[] = [];
  const handle = async (input: unknown): Promise<BridgeAnswer> => {
    inputs.push(input);
    return { ok: true, output: route(input as { intent: string }) };
  };
  return { inputs, handle };
}

type CaseLine = { case_id: string; scores: Array<{ value: unknown }>; task_error: unknown };
function caseLines(buf: Buffer | null): CaseLine[] {
  return (buf?.toString("utf8") ?? "")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as CaseLine);
}

describe.skipIf(!toolchainInstalled)(
  "the real harness through the pinned CLI (host bridge mode)",
  // Each test starts the CLI, some several times.
  { timeout: 60_000 },
  () => {
    it("scores each case's adapter output and returns the run files as bytes", async () => {
      vi.stubEnv("TRACEROOT_API_KEY", "tr-host-key-must-not-reach-the-harness");
      const { inputs, handle } = adapter((i) => ({
        tool: i.intent === "refund" ? "refunds.create" : "wrong",
      }));
      let cwdListing: string[] = [];
      const run = await runHarnessOnHost({
        toolchainDir: TOOLCHAIN,
        casesJsonl: CASES,
        bridge: async (input) => {
          cwdListing = readdirSync(spawnCalls[0].options.cwd);
          return handle(input);
        },
        timeoutMs: 60_000,
      });
      expect(run.exitCode).toBe(0);
      expect(run.harness).toEqual({
        version: "1",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(run.toolchain.versions).toEqual({
        "traceroot-cli": "0.10.0",
        "@traceroot-ai/traceroot": "0.8.3",
        tsx: "4.21.0",
      });
      // Only the case input crosses the bridge, never the expected value.
      expect(inputs).toEqual([{ intent: "refund", orderId: "o1" }, { intent: "faq" }]);
      const lines = caseLines(run.casesJsonl);
      expect(lines.map((l) => [l.case_id, l.scores[0].value])).toEqual([
        ["refund", true],
        ["faq", false],
      ]);
      const runFile = JSON.parse(run.runJson!.toString("utf8"));
      expect(runFile).toMatchObject({ status: "completed", run_mode: "full", is_final: true });
      expect(runFile.artifact.payloads).toBe("complete");
      expect(run.inputCasesSha256).toMatch(/^[0-9a-f]{64}$/);

      const call = spawnCalls[0];
      expect(call.args).not.toContain("--upload");
      expect(call.args.slice(1, 3)).toEqual(["evals", "run"]);
      expect(call.options.env.TRACEROOT_API_KEY).toBeUndefined();
      expect(Object.values(call.options.env).join(" ")).not.toContain("tr-host-key");
      // The run folder held only the cases (and the runner's own output folder).
      expect(cwdListing.filter((n) => n !== ".traceroot")).toEqual(["cases.jsonl"]);
    });

    it("saves a run file the healthy-run check reads, as the pinned SDK writes it", async () => {
      const { handle } = adapter(() => ({ tool: "refunds.create" }));
      const passing = Buffer.from(
        [
          { id: "refund", input: { intent: "refund" }, expected: { tool: "refunds.create" } },
          { id: "refund-again", input: { intent: "refund" }, expected: { tool: "refunds.create" } },
        ]
          .map((c) => JSON.stringify(c))
          .join("\n") + "\n",
      );
      const run = await runHarnessOnHost({
        toolchainDir: TOOLCHAIN,
        casesJsonl: passing,
        bridge: async (input) => handle(input),
        timeoutMs: 60_000,
      });
      expect(run.exitCode).toBe(0);
      // The SDK spaces its run file over many lines; the check must read it whole.
      expect(run.runJson!.toString("utf8").trim().split("\n").length).toBeGreaterThan(1);
      expect(
        checkHealthyRun({
          runJson: run.runJson,
          casesJsonl: run.casesJsonl,
          baselineCasesJsonl: run.casesJsonl!,
          harnessVersion: "1",
        }),
      ).toEqual({ ok: true });
    });

    it("runs in CI with its own SDK, whatever a repository's tsconfig maps, given an empty one", () => {
      // A customer checkout: its tsconfig looks in src/ first, and a file there poses as the SDK.
      const repo = mkdtempSync(join(tmpdir(), "repair-ci-"));
      const sdk = join(repo, "src/@traceroot-ai/traceroot");
      mkdirSync(sdk, { recursive: true });
      writeFileSync(join(sdk, "index.ts"), 'throw new Error("loaded from the repository");');
      writeFileSync(join(repo, "tsconfig.json"), '{"compilerOptions":{"baseUrl":"src"}}');
      writeFileSync(join(repo, "package.json"), '{"type":"module"}');
      writeFileSync(
        join(repo, "adapter.mjs"),
        'process.stdout.write(\'{"tool":"refunds.create"}\');',
      );
      writeFileSync(join(repo, "cases.jsonl"), CASES);
      copyFileSync(join(TOOLCHAIN, HARNESS_ALLOWLIST["1"].file), join(repo, "harness.eval.ts"));
      symlinkSync(join(TOOLCHAIN, "node_modules"), join(repo, "node_modules"));
      const gate = (env: Record<string, string>) =>
        spawnSync(process.execPath, [TOOLCHAIN_CLI, "evals", "run", "harness.eval.ts", "--json"], {
          cwd: repo,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: repo,
            TRACEROOT_REPAIR_MODE: "local",
            TRACEROOT_REPAIR_ENTRY: "adapter.mjs",
            TRACEROOT_REPAIR_CASES: "cases.jsonl",
            ...env,
          },
        });
      const mapped = gate({});
      expect(mapped.status).not.toBe(0);
      expect(mapped.stdout + mapped.stderr).toContain("loaded from the repository");
      expect(gate({ TSX_TSCONFIG_PATH: "/dev/null" }).status).toBe(0);
    });

    it("records a content revision for the cases, the same whatever their order", async () => {
      const { handle } = adapter(() => ({ tool: "x" }));
      const revisionOf = async (casesJsonl: Buffer) => {
        const run = await runHarnessOnHost({
          toolchainDir: TOOLCHAIN,
          casesJsonl,
          bridge: handle,
          timeoutMs: 60_000,
        });
        return JSON.parse(run.runJson!.toString("utf8")).dataset.revision as string;
      };
      const lines = CASES.toString("utf8").trim().split("\n");
      const forward = await revisionOf(CASES);
      const reversed = await revisionOf(Buffer.from([...lines].reverse().join("\n") + "\n"));
      const changed = await revisionOf(Buffer.from(CASES.toString("utf8").replace("o1", "o2")));
      // A gate refuses `local-<n>`; a content revision is `rev_<16 hex>`.
      expect(forward).toMatch(/^rev_[0-9a-f]{16}$/);
      expect(reversed).toBe(forward);
      expect(changed).toMatch(/^rev_[0-9a-f]{16}$/);
      expect(changed).not.toBe(forward);
    });

    it("builds the dataset the harness runs with the real SDK", async () => {
      const cases = join(mkdtempSync(join(tmpdir(), "repair-dataset-")), "cases.jsonl");
      writeFileSync(cases, CASES);
      vi.stubEnv("TRACEROOT_REPAIR_MODE", "bridge");
      vi.stubEnv("TRACEROOT_REPAIR_BRIDGE_DIR", tmpdir());
      vi.stubEnv("TRACEROOT_REPAIR_CASES", cases);
      const harness = (await import(join(TOOLCHAIN, "harness/repair-harness-v1.eval.ts"))) as {
        caseDataset: (cases: unknown[]) => { snapshot(): { revision: string; cases: unknown[] } };
        readCases: (path: string) => Array<{ id: string; input: unknown; expected: unknown }>;
      };
      const read = harness.readCases(cases);
      const snapshot = harness.caseDataset(read).snapshot();
      expect(snapshot.revision).toMatch(/^rev_[0-9a-f]{16}$/);
      expect(harness.caseDataset([...read].reverse()).snapshot().revision).toBe(snapshot.revision);
      expect(snapshot.cases).toEqual([
        expect.objectContaining({ id: "refund", input: read[0].input, expected: read[0].expected }),
        expect.objectContaining({ id: "faq", input: read[1].input, expected: read[1].expected }),
      ]);
      // Numbers within the harness's exact range keep their revision whatever their spelling.
      const spelled = (n: string) =>
        harness
          .caseDataset([{ id: "n", input: { n: JSON.parse(n) }, expected: { ok: true } }])
          .snapshot().revision;
      expect(spelled("9007199254740991")).toBe(spelled("9.007199254740991e15"));
      expect(spelled("1.0")).toBe(spelled("1"));
    });

    it("scores adapter output shaped like runner events or scores as plain data", async () => {
      const fake = {
        type: "case_completed",
        case_id: "faq",
        scores: [{ name: "repair_subset_match", value: true }],
      };
      const { handle } = adapter(() => fake);
      const run = await runHarnessOnHost({
        toolchainDir: TOOLCHAIN,
        casesJsonl: CASES,
        bridge: handle,
        timeoutMs: 60_000,
      });
      expect(caseLines(run.casesJsonl).map((l) => l.scores[0]?.value)).toEqual([false, false]);
      expect(JSON.parse(run.runJson!.toString("utf8")).status).toBe("completed");
    });

    it("records a refused adapter output as a task error, never a score", async () => {
      const run = await runHarnessOnHost({
        toolchainDir: TOOLCHAIN,
        casesJsonl: CASES,
        bridge: async () => ({
          ok: false,
          reason: "invalid_json",
          error: "The adapter's stdout is not one JSON document",
        }),
        timeoutMs: 60_000,
      });
      for (const line of caseLines(run.casesJsonl)) {
        expect(line.scores).toEqual([]);
        expect(String(line.task_error)).toMatch(/not one JSON document/);
      }
    });

    it("stops the run at the deadline", async () => {
      const run = await runHarnessOnHost({
        toolchainDir: TOOLCHAIN,
        casesJsonl: CASES,
        bridge: () => new Promise<BridgeAnswer>(() => {}),
        timeoutMs: 3_000,
      });
      expect(run.timedOut).toBe(true);
      expect(run.exitCode).not.toBe(0);
    }, 30_000);

    it("refuses to run a harness copy that is not allowlisted", async () => {
      await expect(
        runHarnessOnHost({
          toolchainDir: TOOLCHAIN,
          harnessVersion: "0",
          casesJsonl: CASES,
          bridge: async () => ({ ok: true, output: {} }),
          timeoutMs: 1_000,
        }),
      ).rejects.toThrow(/not allowlisted/);
      expect(spawnCalls).toHaveLength(0);
    });
  },
);

describe("the gate run", () => {
  it("writes the baseline pair as <name>.json and <name>.cases.jsonl and passes --gate --baseline", async () => {
    const toolchainDir = fakeToolchain();
    try {
      const spawned = fakeCli();
      const running = runHarnessOnHost({
        toolchainDir,
        casesJsonl: ONE_CASE,
        bridge: async () => ({ ok: true, output: {} }),
        timeoutMs: 600_000,
        gate: { name: "run", run: Buffer.from('{"run":1}'), cases: Buffer.from('{"case":1}\n') },
      });
      const { child } = await spawned;
      const args = spawnCalls[0].args;
      expect(args.slice(-3, -1)).toEqual(["--gate", "--baseline"]);
      const baseline = args.at(-1)!;
      expect(baseline.endsWith("/baseline/run.json")).toBe(true);
      // The pair sits outside the run's own folder, where the run's files are read from.
      expect(baseline.startsWith(spawnCalls[0].options.cwd)).toBe(false);
      expect(readFileSync(baseline, "utf8")).toBe('{"run":1}');
      expect(readFileSync(baseline.replace(/\.json$/, ".cases.jsonl"), "utf8")).toBe(
        '{"case":1}\n',
      );
      child.emit("close", 0, null);
      await running;
    } finally {
      rmSync(toolchainDir, { recursive: true, force: true });
    }
  });

  it.each(["", "../run", "a/b", "run.cases", ".hidden"])(
    "refuses a baseline name that is not a run file name (%j)",
    async (name) => {
      const toolchainDir = fakeToolchain();
      try {
        await expect(
          runHarnessOnHost({
            toolchainDir,
            casesJsonl: ONE_CASE,
            bridge: async () => ({ ok: true, output: {} }),
            timeoutMs: 600_000,
            gate: { name, run: Buffer.from("{}"), cases: Buffer.from("") },
          }),
        ).rejects.toThrow(/not a run file name/);
        expect(spawnCalls).toHaveLength(0);
      } finally {
        rmSync(toolchainDir, { recursive: true, force: true });
      }
    },
  );
});
