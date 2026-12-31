/**
 * Calls each of the 28 exposed reads over MCP and compares the result with a
 * baseline: the pinned `traceroot-cli --json` for 24 tools, a plain HTTP request
 * to the public API for the 4 the CLI does not cover. Exits non-zero on any
 * difference outside the allow-list in parity-cases.ts. Only the result text is
 * compared (structuredContent carries the same object), and the baseline is
 * passed through the surface's credential redaction first. The 3 writes run
 * only when a run asks for them (`writes`); this command never does, so a live
 * run changes nothing.
 *
 *   pnpm --filter @traceroot/mcp parity --url http://localhost:8200/mcp --key tr-… \
 *     [--host http://localhost:8000] [--only get_trace] [--run-id <evaluation run id>]
 *
 * --host is the public API the CLI and the HTTP baseline call (default
 * TRACEROOT_HOST_URL); --run-id picks the run get_evaluation_run reads, which is
 * otherwise the newest one list_evaluation_runs returns.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { EXPOSED_TOOLS, EXPOSED_WRITE_TOOLS } from "../src/exposure.js";
import { redactCredentials } from "../src/redaction.js";
import {
  CASES,
  coverageGaps,
  type HttpBaseline,
  NORMALISE,
  type ParityCase,
  type Seeds,
  WRITE_CASES,
} from "./parity-cases.js";

const run = promisify(execFile);
const cliBin = fileURLToPath(new URL("../node_modules/.bin/traceroot", import.meta.url));

export interface ParityOptions {
  /** The MCP endpoint, e.g. http://localhost:8200/mcp. */
  url: string;
  key: string;
  /** The public API the CLI and the HTTP baseline call. */
  host: string;
  /** The run get_evaluation_run reads; the newest listed run when left out. */
  runId?: string;
  /** Run only this tool's cases. */
  only?: string;
  /**
   * Also make the writes, for parity:mock only. Each write is made twice, once
   * over MCP and once for its baseline, so on a real project it changes data twice.
   */
  writes?: boolean;
}

/** The cases a run makes: the reads, and the writes only when it asks for them. */
export function casesFor(writes = false): ParityCase[] {
  return writes ? [...CASES, ...WRITE_CASES] : CASES;
}

export type Verdict = {
  label: string;
  tool: string;
  baseline: "cli" | "http";
  status: "PASS" | "FAIL" | "SKIP";
  detail: string;
};

/** The MCP surface and the two baselines, bound to one run's endpoint and key. */
function sources(client: Client, { key, host }: ParityOptions) {
  // A clean HOME so no stored login outranks the key.
  const home = mkdtempSync(join(tmpdir(), "parity-home-"));
  return {
    async mcp(tool: string, args: Record<string, unknown>): Promise<unknown> {
      const result = await client.callTool({ name: tool, arguments: args });
      const text = (result.content as { text: string }[])[0]?.text ?? "";
      if (result.isError) throw new Error(`MCP error: ${text}`);
      return JSON.parse(text);
    },

    async cli(argv: string[]): Promise<unknown> {
      const { stdout } = await run(cliBin, [...argv, "--json"], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          NO_COLOR: "1",
          TRACEROOT_API_KEY: key,
          TRACEROOT_HOST_URL: host,
        },
        maxBuffer: 64 * 1024 * 1024,
      });
      return JSON.parse(stdout);
    },

    /** Independent of the registry engine: a hand-built request, not dispatch(). */
    async http(baseline: HttpBaseline): Promise<unknown> {
      const target = new URL(`/api/v1/public${baseline.path}`, host);
      for (const [name, value] of Object.entries(baseline.query ?? {}))
        target.searchParams.set(name, value);
      const response = await fetch(target, {
        method: baseline.method,
        headers: {
          Authorization: `Bearer ${key}`,
          ...(baseline.body ? { "content-type": "application/json" } : {}),
        },
        body: baseline.body ? JSON.stringify(baseline.body) : undefined,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      return response.json();
    },
  };
}

type Sources = ReturnType<typeof sources>;

/** `value` without the key at `path`; `list[].rest` drops `rest` from each row of `list`. */
function dropPath(value: unknown, path: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const at = path.indexOf("[].");
  if (at === -1) return Object.fromEntries(Object.entries(record).filter(([k]) => k !== path));
  const list = path.slice(0, at);
  const rows = record[list];
  if (!Array.isArray(rows)) return value;
  return { ...record, [list]: rows.map((row) => dropPath(row, path.slice(at + 3))) };
}

function normalise(value: unknown, entries: (keyof typeof NORMALISE)[] = []): unknown {
  return entries.flatMap((name) => NORMALISE[name]).reduce(dropPath, value);
}

/** Canonical JSON: keys sorted at every depth. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, sort(x)]),
          )
        : v;
  return JSON.stringify(sort(value), null, 1);
}

function firstDifference(a: string, b: string): string {
  const x = a.split("\n");
  const y = b.split("\n");
  const i = x.findIndex((line, n) => line !== y[n]);
  return `line ${i + 1}: mcp ${JSON.stringify(x[i])} vs baseline ${JSON.stringify(y[i])}`;
}

/** A finding list as far as its signals go. */

const first = (value: unknown, list: string, id: string): string | undefined => {
  const rows = (value as Record<string, Record<string, string>[] | undefined> | undefined)?.[list];
  return rows?.[0]?.[id];
};

async function seeds(src: Sources, runId: string | undefined, writes: boolean): Promise<Seeds> {
  const end = new Date();
  end.setSeconds(0, 0);
  const s: Seeds = {
    start: new Date(end.getTime() - 24 * 3600_000).toISOString(),
    end: end.toISOString(),
  };
  // A failed seed call leaves its cases SKIPPED; say why, so a SKIP is not a mystery.
  const read = async (tool: string, args: Record<string, unknown> = {}) =>
    src.mcp(tool, args).catch((error: unknown) => {
      console.error(`seed ${tool} failed: ${oneLine(error)}`);
      return undefined;
    });
  const findings = await read("list_findings", { limit: 1 });
  Object.assign(s, {
    traceId: first(await read("list_traces", { limit: 1 }), "data", "trace_id"),
    sessionId: first(await read("list_sessions", { limit: 1 }), "data", "session_id"),
    findingId: first(findings, "data", "finding_id"),
    findingTraceId: first(findings, "data", "trace_id"),
    signalId: first(await read("list_signals", { limit: 1 }), "data", "signal_id"),
    detectorId: first(await read("list_detectors", { limit: 1 }), "data", "detector_id"),
    alertId: first(await read("list_alerts", { limit: 1 }), "data", "id"),
    dashboardId: first(await read("list_dashboards"), "data", "id"),
    datasetId: first(await read("list_datasets", { limit: 1 }), "datasets", "dataset_id"),
    runId:
      runId ?? first(await read("list_evaluation_runs", { limit: 1 }), "runs", "evaluation_run_id"),
  });
  if (writes) {
    // Straight from the backend, not from the MCP server whose filling-in is under test.
    const check = await src.http({ method: "GET", path: "/whoami/check" }).catch((error) => {
      console.error(`seed whoami/check failed: ${oneLine(error)}`);
      return undefined;
    });
    s.projectId = (check as { project_id?: string } | undefined)?.project_id;
  }
  if (s.dashboardId)
    s.widgetId = first(
      await read("get_dashboard", { dashboard_id: s.dashboardId }),
      "widgets",
      "id",
    );
  if (s.datasetId) {
    s.versionId = first(
      await read("list_dataset_versions", { dataset_id: s.datasetId, limit: 1 }),
      "versions",
      "dataset_version_id",
    );
  }
  return s;
}

/** The whole message (CLI stderr included) on one line, for the table. */
function oneLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" | ");
}

async function check(src: Sources, c: ParityCase, s: Seeds): Promise<Verdict> {
  const baseline = "cli" in c.baseline ? "cli" : "http";
  const verdict = (status: Verdict["status"], detail = ""): Verdict => ({
    label: c.label,
    tool: c.tool,
    baseline,
    status,
    detail,
  });
  const id = c.seed === undefined ? "" : s[c.seed];
  if (id === undefined) return verdict("SKIP", `no ${c.seed} in the seed data`);
  try {
    const [fromMcp, fromBaseline] = await Promise.all([
      src.mcp(c.tool, c.args(id, s)),
      "cli" in c.baseline ? src.cli(c.baseline.cli(id, s)) : src.http(c.baseline.http(id, s)),
    ]);
    const left = canonical(normalise(fromMcp, c.normaliseBoth));
    // The MCP surface redacts credentials by design (src/redaction.ts); the
    // baseline goes through the same rule, so that is the only difference allowed.
    const right = canonical(
      normalise(normalise(redactCredentials(fromBaseline), c.normaliseBaseline), c.normaliseBoth),
    );
    return left === right ? verdict("PASS") : verdict("FAIL", firstDifference(left, right));
  } catch (error) {
    return verdict("FAIL", oneLine(error));
  }
}

/** Every case's verdict against one MCP endpoint (only `only`'s cases, when given). */
export async function runParity(options: ParityOptions): Promise<Verdict[]> {
  const { url, key, only, writes = false } = options;
  const cases = casesFor(writes);
  const known = [...new Set(cases.map((c) => c.tool))];
  if (only && !known.includes(only)) {
    throw new Error(`--only ${only} matches no tool; known tools: ${known.join(", ")}`);
  }
  const client = new Client({ name: "traceroot-mcp-parity", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
  );
  try {
    const src = sources(client, options);
    const seed = await seeds(src, options.runId, writes);
    const verdicts: Verdict[] = [];
    for (const c of cases.filter((c) => !only || c.tool === only)) {
      verdicts.push(await check(src, c, seed));
    }
    return verdicts;
  } finally {
    await client.close();
  }
}

/** Print the verdict table and summary; true when the run passes. */
export function report(
  verdicts: Verdict[],
  { only, writes = false }: Pick<ParityOptions, "only" | "writes"> = {},
): boolean {
  const width = Math.max(...verdicts.map((v) => v.label.length));
  for (const v of verdicts)
    console.log(
      `${v.status}  ${v.label.padEnd(width)}  vs ${v.baseline}${v.detail ? `  ${v.detail}` : ""}`,
    );
  const tools = new Set(verdicts.map((v) => v.tool));
  const passed = new Set(
    [...tools].filter((t) =>
      verdicts.filter((v) => v.tool === t).every((v) => v.status === "PASS"),
    ),
  );
  console.log(
    `\n${passed.size} of ${tools.size} tools PASS (${verdicts.filter((v) => v.baseline === "cli" && v.status === "PASS").length} cli rows, ${verdicts.filter((v) => v.baseline === "http" && v.status === "PASS").length} http rows)`,
  );
  // A full run must give every exposed tool a verdict, and only exposed tools.
  const exposed = writes ? [...EXPOSED_TOOLS, ...EXPOSED_WRITE_TOOLS] : EXPOSED_TOOLS;
  const gaps = only ? [] : coverageGaps(exposed, tools);
  for (const gap of gaps) console.log(`FAIL  ${gap}`);
  return passed.size === tools.size && gaps.length === 0;
}

async function main() {
  const { values } = parseArgs({
    // pnpm forwards a `--` separator; it is not one of ours.
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      url: { type: "string" },
      key: { type: "string", default: process.env.TRACEROOT_API_KEY },
      host: { type: "string", default: process.env.TRACEROOT_HOST_URL },
      only: { type: "string" },
      "run-id": { type: "string", default: process.env.PARITY_RUN_ID },
    },
  });
  const { url, key, host, only } = values;
  if (!url || !key || !host) {
    throw new Error(
      "--url, --key (or TRACEROOT_API_KEY) and --host (or TRACEROOT_HOST_URL) are required",
    );
  }
  const verdicts = await runParity({ url, key, host, only, runId: values["run-id"] });
  process.exit(report(verdicts, { only }) ? 0 : 1);
}

// `vite-node --script` puts this file in argv[1]; importing it runs nothing.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
