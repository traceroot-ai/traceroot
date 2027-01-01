/**
 * The bridge between the TraceRoot harness on the host and the repository's
 * adapter in the repair sandbox.
 *
 * Host side: the harness (a child process of the agent) writes one request
 * file per case into a host-only folder; {@link serveFileBridge} answers each
 * with a response file. The folder never exists in the sandbox, so code there
 * cannot reach it.
 *
 * Sandbox side: {@link runAdapterCase} uploads the case input as a file, runs
 * `node <entry> <input-file>` with stdout redirected to a file under a time
 * limit, checks the output's size in the sandbox, reads it back byte for
 * byte against the in-sandbox SHA-256, and accepts exactly one JSON document
 * whose numbers JSON carries exactly and which nests at most 64 levels.
 * It never uses the adapter's stdin, its stderr or a provider's output stream,
 * so a merged, capped or re-encoded stream cannot turn into a result.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RepairExecutor } from "../executors/interface.js";
import { sha256Hex } from "./manifest.js";
import { checkRepoPath } from "./recipe.js";
import {
  readVerified,
  SANDBOX_SCRATCH,
  statInSandbox,
  TransferError,
  writeVerified,
} from "./verified-transfer.js";

export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_CASE_TIMEOUT_SEC = 60;
/**
 * The largest file the adapter may write in the sandbox, so endless output
 * cannot fill its disk. Well above the output limit, because the shell can only
 * limit every file at once and adapters also write caches and small databases.
 */
const MAX_FILE_BYTES = 256 * 1024 * 1024;
/** Deeper output is refused: it could not be passed on to the harness reliably. */
export const MAX_OUTPUT_DEPTH = 64;
/** What the case wrapper prints when `timeout` stopped the adapter. */
const TIMED_OUT = "TR_CASE_TIMED_OUT";

export type BridgeAnswer =
  | { ok: true; output: unknown; outputSha256?: string }
  | {
      ok: false;
      error: string;
      reason: "exit" | "timeout" | "oversized" | "empty" | "invalid_json" | "transfer";
    };

export interface AdapterCaseOptions {
  /** The extracted source root in the sandbox; the adapter runs from here. */
  workdir: string;
  /** The recipe's adapter entry, relative to `workdir`. */
  entry: string;
  maxOutputBytes?: number;
  timeoutSec?: number;
  scratchDir?: string;
}

/** Run the adapter on one case input inside the sandbox and return its single JSON output. */
export async function runAdapterCase(
  executor: RepairExecutor,
  input: unknown,
  options: AdapterCaseOptions,
): Promise<BridgeAnswer> {
  const entry = checkRepoPath(options.entry, "adapter entry");
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const seconds = Math.max(1, Math.floor(options.timeoutSec ?? DEFAULT_CASE_TIMEOUT_SEC));
  const folder = `${options.scratchDir ?? SANDBOX_SCRATCH}/cases/${randomUUID()}`;
  const inputPath = `${folder}/input.json`;
  const outputPath = `${folder}/output.json`;

  try {
    try {
      await writeVerified(
        executor,
        inputPath,
        Buffer.from(JSON.stringify(input) ?? "null", "utf8"),
      );
    } catch (error) {
      return { ok: false, reason: "transfer", error: (error as Error).message };
    }
    // `timeout -v` says "sending signal" on its own stderr (a file here) when it
    // kills the adapter, so a timeout is told apart from an adapter that exits
    // 137 or 124 itself; the adapter's own stderr is dropped.
    const result = await executor.exec(
      // `ulimit -f` counts 512-byte blocks.
      `cd "$TR_WORKDIR" && ulimit -f ${MAX_FILE_BYTES / 512} && ` +
        `{ timeout -v -s KILL ${seconds} sh -c 'exec node "$0" "$1" 2> /dev/null' "$TR_ENTRY" "$TR_INPUT" ` +
        `< /dev/null > "$TR_OUTPUT" 2> "$TR_TIMER"; rc=$?; ` +
        `if grep -qs "sending signal" "$TR_TIMER"; then echo ${TIMED_OUT}; fi; exit $rc; }`,
      {
        env: {
          TR_WORKDIR: options.workdir,
          TR_ENTRY: entry,
          TR_INPUT: inputPath,
          TR_OUTPUT: outputPath,
          TR_TIMER: `${folder}/timer.log`,
        },
        timeout: seconds + 30,
      },
    );
    const timedOut = result.stdout.split("\n").includes(TIMED_OUT);

    // The size first: too much output is also why an adapter runs out of time,
    // or fails at the file limit.
    let size: number | null = null;
    let statError: Error | null = null;
    try {
      size = (await statInSandbox(executor, outputPath))?.size ?? null;
    } catch (error) {
      statError = error as Error;
    }
    if (size !== null && size > maxBytes) {
      return {
        ok: false,
        reason: "oversized",
        error: `The adapter wrote more than ${maxBytes} bytes`,
      };
    }
    if (timedOut) {
      return {
        ok: false,
        reason: "timeout",
        error: `The adapter did not finish within ${seconds}s`,
      };
    }
    if (statError) return { ok: false, reason: "transfer", error: statError.message };
    if (result.code !== 0) {
      return { ok: false, reason: "exit", error: `The adapter exited with ${result.code}` };
    }
    if (size === null)
      return { ok: false, reason: "empty", error: "The adapter's output file is missing" };
    if (size === 0)
      return { ok: false, reason: "empty", error: "The adapter wrote nothing to stdout" };

    let bytes: Buffer;
    try {
      bytes = await readVerified(executor, outputPath, maxBytes);
    } catch (error) {
      const reason =
        error instanceof TransferError && error.reason === "too_large" ? "oversized" : "transfer";
      return { ok: false, reason, error: (error as Error).message };
    }
    let text: string;
    let output: unknown;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      // Exactly one document: JSON.parse refuses anything after it but whitespace.
      output = JSON.parse(text);
    } catch {
      return {
        ok: false,
        reason: "invalid_json",
        error: "The adapter's stdout is not one JSON document",
      };
    }
    const problem = jsonTextProblem(text);
    if (problem)
      return { ok: false, reason: "invalid_json", error: `The adapter's stdout ${problem}` };
    return { ok: true, output, outputSha256: sha256Hex(bytes) };
  } finally {
    await executor
      .exec('rm -rf -- "$TR_FOLDER"', { env: { TR_FOLDER: folder }, timeout: 30 })
      .catch(() => undefined);
  }
}

/**
 * Why valid JSON text cannot be passed on unchanged, or null: a number JSON
 * cannot carry exactly (beyond ±(2^53 − 1) integers round to a neighbour, a
 * value too large for a double becomes null when written again, and one too
 * small becomes zero), or nesting deeper than {@link MAX_OUTPUT_DEPTH}. The
 * number rule is the harness's. Strings are skipped. A plain scan, so a long
 * string cannot exhaust the stack.
 */
export function jsonTextProblem(text: string): string | null {
  // The text is valid JSON here: outside strings, a number is a maximal run of
  // "-", digits, ".", "e", "E" and "+" that starts with "-" or a digit.
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i += 1;
    } else if (c === "[" || c === "{") {
      depth += 1;
      if (depth > MAX_OUTPUT_DEPTH) return `nests deeper than ${MAX_OUTPUT_DEPTH} levels`;
      i += 1;
    } else if (c === "]" || c === "}") {
      depth -= 1;
      i += 1;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      const start = i;
      while (i < text.length && "-+.eE0123456789".includes(text[i])) i += 1;
      const token = text.slice(start, i);
      const number = Number(token);
      const underflows = number === 0 && /[1-9]/.test(token.split(/[eE]/)[0]);
      if (underflows || !(Math.abs(number) <= Number.MAX_SAFE_INTEGER)) {
        return `has the number ${token.slice(0, 40)}, which JSON cannot carry exactly (beyond ±(2^53 − 1), or too small for a double)`;
      }
    } else {
      i += 1;
    }
  }
  return null;
}

export interface FileBridge {
  /** Stop answering; waits at most a second for the request in flight. */
  stop(): Promise<void>;
  /** How many requests were answered. */
  readonly answered: number;
}

const REQUEST_NAME = /^(\d{6})\.json$/;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

/**
 * Answer the harness's request files in `dir/requests` with response files in
 * `dir/responses`, one at a time, in order. A response is written to a
 * temporary name and renamed, so the harness never reads half of one.
 */
export function serveFileBridge(
  dir: string,
  handle: (input: unknown) => Promise<BridgeAnswer>,
  options: { pollMs?: number } = {},
): FileBridge {
  const requests = join(dir, "requests");
  const responses = join(dir, "responses");
  const done = new Set<string>();
  let stopped = false;
  let answered = 0;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> = Promise.resolve();

  const answer = async (name: string, id: string): Promise<void> => {
    let text: string;
    try {
      const path = join(requests, name);
      if ((await stat(path)).size > MAX_REQUEST_BYTES) throw new Error("Request is too large");
      const request = JSON.parse(await readFile(path, "utf8")) as {
        version?: unknown;
        id?: unknown;
        input?: unknown;
      };
      if (request.version !== 1 || request.id !== id) throw new Error("Malformed bridge request");
      const reply = await handle(request.input);
      // Serialised here, inside the try: an answer that cannot be written is an error answer.
      text = JSON.stringify(
        reply.ok
          ? { id, ok: true, output: reply.output }
          : { id, ok: false, error: reply.error, reason: reply.reason },
      );
    } catch (error) {
      text = JSON.stringify({ id, ok: false, error: (error as Error).message, reason: "transfer" });
    }
    const tmp = join(responses, `${id}.json.tmp`);
    await writeFile(tmp, text);
    await rename(tmp, join(responses, `${id}.json`));
    answered += 1;
  };

  const poll = async (): Promise<void> => {
    if (stopped) return;
    try {
      await mkdir(responses, { recursive: true });
      const names = (await readdir(requests))
        .filter((n) => REQUEST_NAME.test(n) && !done.has(n))
        .sort();
      for (const name of names) {
        if (stopped) break;
        done.add(name);
        await answer(name, REQUEST_NAME.exec(name)![1]);
      }
    } catch {
      // The folder may not exist yet; the next poll retries.
    }
    if (!stopped) timer = setTimeout(tick, options.pollMs ?? 25);
  };
  const tick = () => {
    inFlight = poll();
  };
  tick();

  return {
    get answered() {
      return answered;
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      // A case still running in the sandbox has its own time limit; the harness
      // that asked for it is gone, so do not wait for it beyond a moment.
      let grace: NodeJS.Timeout | undefined;
      await Promise.race([
        inFlight,
        new Promise((resolve) => (grace = setTimeout(resolve, 1_000))),
      ]);
      clearTimeout(grace);
    },
  };
}
