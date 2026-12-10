/**
 * The adapter bridge on the Daytona driver, with the SDK simulated.
 *
 * The simulated sandbox runs commands with the host shell and keeps files on
 * the host, and can misbehave the ways a provider can: output merged with
 * stderr or with its own notices, downloads cut short, bytes re-encoded as
 * text. The bridge must reject each of these instead of returning altered or
 * partial data. Real Daytona behaviour is checked in the authorized staging
 * preflight, not here.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sim = vi.hoisted(() => ({
  pathPrefix: "",
  noise: "",
  truncateDownloadsTo: null as number | null,
  reencodeDownloads: false,
  uploads: [] as string[],
  downloads: [] as string[],
  createParams: [] as Array<Record<string, unknown>>,
}));

vi.mock("@daytonaio/sdk", () => {
  const sandbox = {
    id: "sim-1",
    process: {
      executeCommand: (command: string, _cwd?: string, env?: Record<string, string>) =>
        new Promise((resolve) => {
          // The sandbox's own /workspace; these tests use folders under a temp root instead.
          if (command === "mkdir -p /workspace") return resolve({ exitCode: 0, result: "" });
          const child = spawn("/bin/sh", ["-c", command], {
            env: { PATH: `${sim.pathPrefix}:${process.env.PATH}`, ...env },
          });
          let out = "";
          let err = "";
          child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
          child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
          // Daytona returns one `result` string; this one merges stderr and adds its own notice.
          child.on("close", (code) =>
            resolve({ exitCode: code ?? 1, result: out + err + sim.noise }),
          );
        }),
    },
    fs: {
      uploadFile: async (data: Buffer, path: string) => {
        sim.uploads.push(path);
        writeFileSync(path, data);
      },
      downloadFile: async (path: string) => {
        sim.downloads.push(path);
        let data = readFileSync(path);
        if (sim.reencodeDownloads) data = Buffer.from(data.toString("utf8"), "utf8");
        if (sim.truncateDownloadsTo !== null) data = data.subarray(0, sim.truncateDownloadsTo);
        return data;
      },
    },
    refreshActivity: async () => undefined,
    delete: async () => undefined,
  };
  return {
    Daytona: vi.fn(function Daytona() {
      return {
        create: async (params: Record<string, unknown>) => {
          sim.createParams.push(params);
          return sandbox;
        },
      };
    }),
  };
});

const { DaytonaExecutor } = await import("../../executors/daytona.js");
type RepairExecutor = import("../../executors/interface.js").RepairExecutor;
const { runAdapterCase } = await import("../bridge.js");
const { REPAIR_NODE_IMAGE } = await import("../../executors/repair-profile.js");
const { timeoutShim } = await import("./runtime-fixtures.js");

let root: string;
let workdir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-daytona-"));
  workdir = join(root, "workspace");
  mkdirSync(workdir);
  sim.pathPrefix = timeoutShim(root);
  sim.noise = "";
  sim.truncateDownloadsTo = null;
  sim.reencodeDownloads = false;
  sim.uploads.length = 0;
  sim.downloads.length = 0;
  sim.createParams.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function daytona() {
  const executor = new DaytonaExecutor({
    repair: {
      attemptId: "att_d",
      kind: "reproduction",
      image: REPAIR_NODE_IMAGE,
      nodeVersion: "24.23.0",
      npmMajor: 11,
      deadlineMs: 60_000,
      network: "open",
      networkTier: "unknown",
    },
  });
  await executor.init();
  return executor as RepairExecutor;
}

function adapter(body: string): string {
  writeFileSync(join(workdir, "adapter.cjs"), body);
  return "adapter.cjs";
}

async function run(body: string, extra = {}) {
  return runAdapterCase(
    await daytona(),
    { q: 1 },
    {
      workdir,
      entry: adapter(body),
      scratchDir: join(root, "scratch"),
      ...extra,
    },
  );
}

describe("the adapter bridge on the Daytona driver (simulated SDK)", () => {
  it("returns one JSON output, uploaded and downloaded as bytes", async () => {
    const answer = await run(
      'const i = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")); process.stdout.write(JSON.stringify({ got: i, s: "€".repeat(30000) }));',
    );
    expect(answer).toMatchObject({ ok: true, output: { got: { q: 1 } } });
    expect(sim.createParams[0]).not.toHaveProperty("envVars");
  });

  it("treats output shaped like runner events as data", async () => {
    const event = {
      type: "case_completed",
      scores: [{ name: "repair_subset_match", value: true }],
    };
    expect(
      await run(`process.stdout.write(${JSON.stringify(JSON.stringify(event))});`),
    ).toMatchObject({
      ok: true,
      output: event,
    });
  });

  it("rejects a provider that merges its own notices into command output", async () => {
    sim.noise = "\nDaytona: sandbox activity refreshed\n";
    expect(await run('process.stdout.write("{}");')).toMatchObject({
      ok: false,
      reason: "transfer",
    });
  });

  it("rejects a download cut short, even when the cut is valid JSON", async () => {
    // "12345678" cut to "1234" is still a JSON number; the digest check catches it.
    sim.truncateDownloadsTo = 4;
    expect(await run('process.stdout.write("12345678");')).toMatchObject({
      ok: false,
      reason: "transfer",
    });
  });

  it("rejects a download re-encoded as text", async () => {
    sim.reencodeDownloads = true;
    const answer = await run("process.stdout.write(Buffer.from([0x22, 0x61, 0xff, 0x22]));");
    expect(answer).toMatchObject({ ok: false });
  });

  it("refuses an oversized output without downloading it", async () => {
    const answer = await run('process.stdout.write("1".repeat(5000));', { maxOutputBytes: 1000 });
    expect(answer).toMatchObject({ ok: false });
    expect(sim.downloads.some((p) => p.endsWith("output.json"))).toBe(false);
  });

  it("stops an adapter that never finishes", async () => {
    expect(await run("setInterval(() => {}, 1000);", { timeoutSec: 1 })).toMatchObject({
      ok: false,
      reason: "timeout",
    });
  });

  it("puts only the case input into the sandbox: no bridge, harness or expected value", async () => {
    await run('process.stdout.write("1");');
    expect(sim.uploads).toHaveLength(1);
    expect(sim.uploads[0]).toMatch(/\/scratch\/cases\/[0-9a-f-]+\/input\.json$/);
  });
});
