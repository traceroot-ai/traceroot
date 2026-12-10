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
 * `node <entry> <input-file>` with stdout redirected to a file under a size and
 * time limit, checks the output's size in the sandbox, reads it back byte for
 * byte against the in-sandbox SHA-256, and accepts exactly one JSON document.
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
  // `ulimit -f` counts 512-byte blocks; one block of slack lets an oversized
  // write be seen as oversized below instead of only as a killed process.
  const blocks = Math.ceil(maxBytes / 512) + 1;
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
    const result = await executor.exec(
      `cd "$TR_WORKDIR" && ulimit -f ${blocks} && ` +
        `timeout -s KILL ${seconds} node "$TR_ENTRY" "$TR_INPUT" < /dev/null > "$TR_OUTPUT" 2> /dev/null`,
      {
        env: {
          TR_WORKDIR: options.workdir,
          TR_ENTRY: entry,
          TR_INPUT: inputPath,
          TR_OUTPUT: outputPath,
        },
        timeout: seconds + 30,
      },
    );
    if (result.code === 137 || result.code === 124) {
      return {
        ok: false,
        reason: "timeout",
        error: `The adapter did not finish within ${seconds}s`,
      };
    }
    if (result.code === 153) {
      return {
        ok: false,
        reason: "oversized",
        error: `The adapter wrote more than ${maxBytes} bytes`,
      };
    }
    if (result.code !== 0) {
      return { ok: false, reason: "exit", error: `The adapter exited with ${result.code}` };
    }

    let size: number;
    try {
      const stat = await statInSandbox(executor, outputPath);
      if (!stat)
        return { ok: false, reason: "empty", error: "The adapter's output file is missing" };
      size = stat.size;
    } catch (error) {
      return { ok: false, reason: "transfer", error: (error as Error).message };
    }
    if (size === 0)
      return { ok: false, reason: "empty", error: "The adapter wrote nothing to stdout" };
    if (size > maxBytes) {
      return {
        ok: false,
        reason: "oversized",
        error: `The adapter wrote ${size} bytes, over ${maxBytes}`,
      };
    }

    let bytes: Buffer;
    try {
      bytes = await readVerified(executor, outputPath, maxBytes);
    } catch (error) {
      const reason =
        error instanceof TransferError && error.reason === "too_large" ? "oversized" : "transfer";
      return { ok: false, reason, error: (error as Error).message };
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      // Exactly one document: JSON.parse refuses anything after it but whitespace.
      return { ok: true, output: JSON.parse(text), outputSha256: sha256Hex(bytes) };
    } catch {
      return {
        ok: false,
        reason: "invalid_json",
        error: "The adapter's stdout is not one JSON document",
      };
    }
  } finally {
    await executor
      .exec('rm -rf -- "$TR_FOLDER"', { env: { TR_FOLDER: folder }, timeout: 30 })
      .catch(() => undefined);
  }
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
    let reply: BridgeAnswer;
    try {
      const path = join(requests, name);
      if ((await stat(path)).size > MAX_REQUEST_BYTES) throw new Error("Request is too large");
      const request = JSON.parse(await readFile(path, "utf8")) as {
        version?: unknown;
        id?: unknown;
        input?: unknown;
      };
      if (request.version !== 1 || request.id !== id) throw new Error("Malformed bridge request");
      reply = await handle(request.input);
    } catch (error) {
      reply = { ok: false, reason: "transfer", error: (error as Error).message };
    }
    const body = reply.ok
      ? { id, ok: true, output: reply.output }
      : { id, ok: false, error: reply.error, reason: reply.reason };
    const tmp = join(responses, `${id}.json.tmp`);
    await writeFile(tmp, JSON.stringify(body));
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
