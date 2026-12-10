/**
 * Runs the allowlisted TraceRoot harness on the host, through the pinned
 * toolchain's CLI, with each case answered by the attempt's sandbox through
 * the file bridge.
 *
 * The run happens in a fresh folder that holds only the cases file, so no
 * customer code, config or `.env` is ever in reach of the harness process. The
 * CLI gets an explicit, minimal environment (it forwards its own environment
 * to the SDK runner), a host-owned tsconfig, and no `--upload`, so no
 * TraceRoot key exists anywhere in the run. The run files are read back as
 * exact bytes for retention.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serveFileBridge, type BridgeAnswer } from "./bridge.js";
import {
  CURRENT_HARNESS_VERSION,
  TOOLCHAIN_CLI,
  TOOLCHAIN_TSCONFIG,
  toolchainPreflight,
  verifyHarnessFile,
  type ToolchainReceipt,
} from "./harness-allowlist.js";

const MAX_CLI_STDOUT = 4 * 1024 * 1024;
const STDERR_TAIL = 16 * 1024;
/** After SIGTERM the CLI gives its runner 10s to save a partial run; then it is killed. */
const KILL_GRACE_MS = 15_000;

export interface HostHarnessOptions {
  toolchainDir: string;
  harnessVersion?: string;
  /** The cases JSONL, exactly as it will be retained. */
  casesJsonl: Buffer;
  /** Answers one case input; in production, runAdapterCase on the attempt's sandbox. */
  bridge: (input: unknown) => Promise<BridgeAnswer>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Where per-run folders are made; defaults to the OS temp folder. */
  workRoot?: string;
  /** The Node that runs the CLI; defaults to the agent's own. */
  nodePath?: string;
  caseTimeoutMs?: number;
}

export interface HostHarnessRun {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  /** The CLI's `--json` document, as printed. */
  cliJson: Buffer;
  stderrTail: string;
  /** The SDK runner's run file and cases file, exact bytes; null when the run saved none. */
  runJson: Buffer | null;
  casesJsonl: Buffer | null;
  runJsonSha256: string | null;
  casesJsonlSha256: string | null;
  inputCasesSha256: string;
  harness: { version: string; sha256: string };
  toolchain: ToolchainReceipt;
  bridgeAnswers: number;
}

/** The complete environment the CLI (and so the runner and harness) gets. Nothing is inherited. */
export function harnessEnv(paths: {
  nodePath: string;
  home: string;
  tmp: string;
  tsconfig: string;
  bridgeDir: string;
  cases: string;
  caseTimeoutMs: number;
}): NodeJS.ProcessEnv {
  return {
    PATH: `${dirname(paths.nodePath)}:/usr/bin:/bin`,
    HOME: paths.home,
    TMPDIR: paths.tmp,
    NO_COLOR: "1",
    TSX_TSCONFIG_PATH: paths.tsconfig,
    TRACEROOT_ENABLED: "false",
    TRACEROOT_REPAIR_MODE: "bridge",
    TRACEROOT_REPAIR_BRIDGE_DIR: paths.bridgeDir,
    TRACEROOT_REPAIR_CASES: paths.cases,
    TRACEROOT_REPAIR_CASE_TIMEOUT_MS: String(paths.caseTimeoutMs),
  };
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export async function runHarnessOnHost(options: HostHarnessOptions): Promise<HostHarnessRun> {
  const harness = await verifyHarnessFile(
    options.toolchainDir,
    options.harnessVersion ?? CURRENT_HARNESS_VERSION,
  );
  const toolchain = await toolchainPreflight(options.toolchainDir);
  const nodePath = options.nodePath ?? process.execPath;

  const root = await mkdtemp(join(options.workRoot ?? tmpdir(), "traceroot-repair-run-"));
  try {
    const cwd = join(root, "run");
    const bridgeDir = join(root, "bridge");
    const home = join(root, "home");
    const tmp = join(root, "tmp");
    for (const dir of [cwd, join(bridgeDir, "requests"), join(bridgeDir, "responses"), home, tmp]) {
      await mkdir(dir, { recursive: true });
    }
    const cases = join(cwd, "cases.jsonl");
    await writeFile(cases, options.casesJsonl);

    const env = harnessEnv({
      nodePath,
      home,
      tmp,
      tsconfig: join(options.toolchainDir, TOOLCHAIN_TSCONFIG),
      bridgeDir,
      cases,
      caseTimeoutMs: options.caseTimeoutMs ?? 120_000,
    });
    const bridge = serveFileBridge(bridgeDir, options.bridge);
    const child = spawn(
      nodePath,
      [join(options.toolchainDir, TOOLCHAIN_CLI), "evals", "run", harness.path, "--json"],
      { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );

    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes + chunk.length <= MAX_CLI_STDOUT) stdout.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });

    let timedOut = false;
    let cancelled = false;
    let killTimer: NodeJS.Timeout | null = null;
    const stopGroup = () => {
      signalGroup(child.pid, "SIGTERM");
      killTimer ??= setTimeout(() => signalGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      stopGroup();
    }, options.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      stopGroup();
    };
    if (options.signal?.aborted) onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const [exitCode, exitSignal] = await new Promise<[number | null, string | null]>((resolve) => {
      child.on("error", () => resolve([null, null]));
      child.on("close", (code, sig) => resolve([code, sig]));
    });
    clearTimeout(deadline);
    if (killTimer) clearTimeout(killTimer);
    options.signal?.removeEventListener("abort", onAbort);
    await bridge.stop();

    const { runJson, casesJsonl } = await readRunFiles(join(cwd, ".traceroot", "eval", "runs"));
    return {
      exitCode,
      signal: exitSignal,
      timedOut,
      cancelled,
      cliJson: Buffer.concat(stdout),
      stderrTail: stderr,
      runJson,
      casesJsonl,
      runJsonSha256: runJson ? sha256(runJson) : null,
      casesJsonlSha256: casesJsonl ? sha256(casesJsonl) : null,
      inputCasesSha256: sha256(options.casesJsonl),
      harness: { version: harness.version, sha256: harness.sha256 },
      toolchain,
      bridgeAnswers: bridge.answered,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/** The one run the harness saved: `<id>.json` and `<id>.cases.jsonl`. More than one is refused. */
async function readRunFiles(
  dir: string,
): Promise<{ runJson: Buffer | null; casesJsonl: Buffer | null }> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { runJson: null, casesJsonl: null };
  }
  const runs = names.filter((n) => n.endsWith(".json") && !n.endsWith(".cases.json"));
  if (runs.length !== 1) {
    if (runs.length > 1) throw new Error(`The harness saved ${runs.length} runs; one was expected`);
    return { runJson: null, casesJsonl: null };
  }
  const id = runs[0].slice(0, -".json".length);
  const casesName = `${id}.cases.jsonl`;
  return {
    runJson: await readFile(join(dir, runs[0])),
    casesJsonl: names.includes(casesName) ? await readFile(join(dir, casesName)) : null,
  };
}
