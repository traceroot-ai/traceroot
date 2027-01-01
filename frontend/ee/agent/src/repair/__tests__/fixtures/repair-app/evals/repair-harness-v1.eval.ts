/**
 * TraceRoot repair harness, version 1.
 *
 * Immutable once released: any change is a new version with its own file and
 * SHA-256. Commit this file byte-for-byte; TraceRoot checks its digest.
 *
 * One evaluation over the cases in TRACEROOT_REPAIR_CASES (JSONL, one case per
 * line: {"id", "input", "expected"}). Each case's `input`, and nothing else, is
 * given to the repository's adapter, run as `node <entry> <input-file>`; the
 * adapter writes exactly one JSON document to stdout. A fixed, deterministic
 * boolean subset match scores that output against the case's `expected`.
 *
 * Integers beyond ±(2^53 − 1) and numbers outside the double range (which parse
 * to infinity or to zero) are refused in the cases and in the output, so two
 * different integers never compare equal. Fractions compare as the nearest
 * double: two that agree to 15 digits or more can compare equal.
 *
 * The cases form a dataset, so a run records a revision computed from their
 * ids, inputs and expected values, whatever their order.
 *
 * There is no default transport. TRACEROOT_REPAIR_MODE must be one of:
 *   local   run the adapter as a child process (customer CI);
 *           needs TRACEROOT_REPAIR_ENTRY.
 *   bridge  hand each case to the TraceRoot host through request and response
 *           files; needs TRACEROOT_REPAIR_BRIDGE_DIR. Never falls back to local.
 * Anything else, including unset, refuses to run.
 */
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dataset, Evaluation, scorer } from "@traceroot-ai/traceroot";

export const HARNESS_VERSION = "1";
export const SCORER_NAME = "repair_subset_match";
export const DATASET_NAME = "traceroot-repair-cases";
const MAX_DEPTH = 32;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_CASES_BYTES = 64 * 1024 * 1024;
const DEFAULT_CASE_TIMEOUT_MS = 120_000;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * True when every part of `expected` is present in `actual`:
 * - objects: each of `expected`'s own keys must be an own key of `actual` with
 *   a matching value; `actual` may have more keys; inherited and prototype keys
 *   never count;
 * - arrays: same length, and each element matches the element at its index;
 * - everything else: strict equality.
 * An empty object or array as the whole expected value is refused, and so is
 * nesting deeper than 32 levels: both throw, so the case is an error, not a pass.
 */
export function subsetMatch(expected: unknown, actual: unknown): boolean {
  if (
    expected === undefined ||
    (typeof expected === "object" &&
      expected !== null &&
      (Array.isArray(expected) ? expected.length === 0 : Object.keys(expected).length === 0))
  ) {
    throw new Error("The case's expected value is empty; it would match anything");
  }
  return matches(expected, actual, 0);
}

function matches(expected: unknown, actual: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH)
    throw new Error(`The expected value nests deeper than ${MAX_DEPTH} levels`);
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((item, index) => matches(item, actual[index], depth + 1));
  }
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
    for (const key of Object.keys(expected)) {
      if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
      const want = Object.getOwnPropertyDescriptor(expected, key)?.value;
      const got = Object.getOwnPropertyDescriptor(actual, key)?.value;
      if (!matches(want, got, depth + 1)) return false;
    }
    return true;
  }
  return expected === actual;
}

/**
 * Parse JSON text, refusing a number that would become another one: anything
 * beyond ±(2^53 − 1), where integers round to a neighbour; a value too large
 * for a double, which becomes Infinity (written back as null); and one too
 * small, which becomes zero. Strings are skipped. A plain scan, so a long
 * string cannot exhaust the stack.
 */
export function parseExactJson(text: string, what: string): Json {
  const value = JSON.parse(text) as Json;
  // The text is valid JSON here: outside strings, a number is a maximal run of
  // "-", digits, ".", "e", "E" and "+" that starts with "-" or a digit.
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i += 1;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      const start = i;
      while (i < text.length && "-+.eE0123456789".includes(text[i])) i += 1;
      const token = text.slice(start, i);
      const number = Number(token);
      // Zero only when the digits before any exponent are all zero.
      const underflows = number === 0 && /[1-9]/.test(token.split(/[eE]/)[0]);
      if (underflows || !(Math.abs(number) <= Number.MAX_SAFE_INTEGER)) {
        throw new Error(
          `${what} has the number ${token.slice(0, 40)}, which JSON cannot carry exactly (beyond ±(2^53 − 1), or too small for a double)`,
        );
      }
    } else {
      i += 1;
    }
  }
  return value;
}

/** Parse one adapter output: exactly one JSON document, UTF-8, within the size limit. */
export function parseAdapterOutput(bytes: Buffer): Json {
  if (bytes.length === 0) throw new Error("The adapter wrote nothing to stdout");
  if (bytes.length > MAX_OUTPUT_BYTES) {
    throw new Error(`The adapter wrote more than ${MAX_OUTPUT_BYTES} bytes`);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  // JSON.parse refuses trailing content, so two documents, or a document
  // followed by anything but whitespace, is an error.
  return parseExactJson(text, "The adapter's output");
}

interface HarnessCase {
  id: string;
  input: Json;
  expected: Json;
}

/** Read the cases synchronously; a malformed line or duplicate id stops the run. */
export function readCases(path: string): HarnessCase[] {
  if (statSync(path).size > MAX_CASES_BYTES) throw new Error(`${path} is too large`);
  const cases: HarnessCase[] = [];
  const ids = new Set<string>();
  const lines = readFileSync(path, "utf8").split("\n");
  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    const value = parseExactJson(line, `Line ${index + 1} of ${path}`) as Record<string, unknown>;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`Line ${index + 1} of ${path} is not an object`);
    }
    if (typeof value.id !== "string" || value.id === "" || ids.has(value.id)) {
      throw new Error(`Line ${index + 1} of ${path} needs a unique string id`);
    }
    if (!("input" in value) || !("expected" in value)) {
      throw new Error(`Line ${index + 1} of ${path} needs input and expected`);
    }
    ids.add(value.id);
    cases.push({ id: value.id, input: value.input as Json, expected: value.expected as Json });
  });
  if (cases.length === 0) throw new Error(`${path} has no cases`);
  return cases;
}

function caseTimeoutMs(): number {
  const raw = Number(process.env.TRACEROOT_REPAIR_CASE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CASE_TIMEOUT_MS;
}

/** Local mode: run the adapter here, stdout to a file, input as a file path. */
function localTransport(entry: string): (input: Json) => Promise<Json> {
  return async (input) => {
    const folder = mkdtempSync(join(tmpdir(), "traceroot-repair-case-"));
    try {
      const inputPath = join(folder, "input.json");
      const outputPath = join(folder, "output.json");
      writeFileSync(inputPath, JSON.stringify(input));
      const out = openSync(outputPath, "w");
      let status: number | null;
      try {
        status = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(process.execPath, [entry, inputPath], {
            stdio: ["ignore", out, "ignore"],
            env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? folder, TMPDIR: folder },
          });
          const stop = () => child.kill("SIGKILL");
          const timer = setTimeout(stop, caseTimeoutMs());
          // Endless output would fill the disk before the time limit. Checked on the
          // open file: the adapter may have removed its path.
          const watch = setInterval(() => {
            if (fstatSync(out).size > MAX_OUTPUT_BYTES) stop();
          }, 100);
          const ended = () => {
            clearTimeout(timer);
            clearInterval(watch);
          };
          child.on("error", (error) => {
            ended();
            reject(error);
          });
          child.on("close", (code) => {
            ended();
            resolve(code);
          });
        });
      } finally {
        closeSync(out);
      }
      if (statSync(outputPath).size > MAX_OUTPUT_BYTES) {
        throw new Error(`The adapter wrote more than ${MAX_OUTPUT_BYTES} bytes`);
      }
      if (status !== 0) throw new Error(`The adapter exited with ${String(status)}`);
      return parseAdapterOutput(readFileSync(outputPath));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };
}

/** Bridge mode: one request file per case; the TraceRoot host answers with a response file. */
function bridgeTransport(dir: string): (input: Json) => Promise<Json> {
  let sequence = 0;
  return async (input) => {
    sequence += 1;
    const id = String(sequence).padStart(6, "0");
    const request = join(dir, "requests", `${id}.json`);
    writeFileSync(`${request}.tmp`, JSON.stringify({ version: 1, id, input }));
    renameSync(`${request}.tmp`, request);
    const response = join(dir, "responses", `${id}.json`);
    const deadline = Date.now() + caseTimeoutMs();
    while (!existsSync(response)) {
      if (Date.now() > deadline) throw new Error(`No bridge response for case ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const answer = parseExactJson(readFileSync(response, "utf8"), `Bridge response ${id}`) as {
      id?: unknown;
      ok?: unknown;
      output?: Json;
      error?: unknown;
    };
    if (answer.id !== id)
      throw new Error(`Bridge response ${String(answer.id)} is not for case ${id}`);
    if (answer.ok !== true) throw new Error(`The adapter failed: ${String(answer.error)}`);
    return answer.output as Json;
  };
}

function transport(): (input: Json) => Promise<Json> {
  const mode = process.env.TRACEROOT_REPAIR_MODE;
  if (mode === "local") {
    const entry = process.env.TRACEROOT_REPAIR_ENTRY;
    if (!entry) throw new Error("TRACEROOT_REPAIR_MODE=local needs TRACEROOT_REPAIR_ENTRY");
    return localTransport(entry);
  }
  if (mode === "bridge") {
    const dir = process.env.TRACEROOT_REPAIR_BRIDGE_DIR;
    if (!dir) throw new Error("TRACEROOT_REPAIR_MODE=bridge needs TRACEROOT_REPAIR_BRIDGE_DIR");
    return bridgeTransport(dir);
  }
  throw new Error('The repair harness needs TRACEROOT_REPAIR_MODE set to "local" or "bridge"');
}

function casesPath(): string {
  const path = process.env.TRACEROOT_REPAIR_CASES;
  if (!path) throw new Error("The repair harness needs TRACEROOT_REPAIR_CASES");
  return path;
}

/**
 * The cases as the SDK's local dataset. Only the id, input and expected value
 * are set: anything else on a case would enter the revision.
 */
export function caseDataset(cases: readonly HarnessCase[]): Dataset {
  const dataset = new Dataset(DATASET_NAME);
  for (const c of cases) dataset.add(c.input, { expected: c.expected, id: c.id });
  return dataset;
}

const send = transport();
const cases = readCases(casesPath());

export const repairHarness = new Evaluation({
  name: "traceroot-repair-harness",
  evaluationKey: `traceroot-repair-harness-v${HARNESS_VERSION}`,
  dataset: caseDataset(cases),
  task: (input: unknown) => send(input as Json),
  scorers: [
    scorer(
      ({ output, expected }) => {
        if (expected === undefined) throw new Error("The case has no expected value");
        return subsetMatch(expected, output);
      },
      { name: SCORER_NAME, version: HARNESS_VERSION, valueType: "boolean" },
    ),
  ],
  maxConcurrency: 1,
  metadata: { harness_version: HARNESS_VERSION, cases: cases.length },
});
