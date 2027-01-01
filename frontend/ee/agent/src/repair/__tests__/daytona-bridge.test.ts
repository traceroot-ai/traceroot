/**
 * The adapter bridge on the Daytona driver, with the SDK simulated.
 *
 * The simulated sandbox runs commands with the host shell and keeps files on
 * the host, and can misbehave the ways a provider can: output merged with
 * stderr or with its own notices, reads cut short, bytes re-encoded as text.
 * The bridge must reject each of these instead of returning altered or
 * partial data. These tests do not cover real Daytona behaviour.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sim = vi.hoisted(() => ({
  pathPrefix: "",
  /** A notice the provider adds to the answers of commands on the output file that match. */
  noiseOn: null as RegExp | null,
  truncateReadsTo: null as number | null,
  reencodeReads: false,
  uploads: [] as string[],
  reads: [] as string[],
  bytesRead: 0,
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
          const onOutput = env?.TR_PATH?.endsWith("/output.json") && sim.noiseOn?.test(command);
          const noise = onOutput ? "\nDaytona: sandbox activity refreshed\n" : "";
          child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
          child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
          // A file read: base64 chunks of the file through the sandbox's shell.
          if (env?.TR_FROM !== undefined && env.TR_PATH) {
            sim.reads.push(env.TR_PATH);
            child.on("close", (code) => {
              let data = Buffer.from(out.trim(), "base64");
              if (sim.reencodeReads) data = Buffer.from(data.toString("utf8"), "utf8");
              if (sim.truncateReadsTo !== null) data = data.subarray(0, sim.truncateReadsTo);
              sim.bytesRead += data.length;
              resolve({ exitCode: code ?? 1, result: data.toString("base64") + err + noise });
            });
            return;
          }
          // Daytona returns one `result` string; this one merges stderr and adds its own notice.
          child.on("close", (code) => resolve({ exitCode: code ?? 1, result: out + err + noise }));
        }),
    },
    fs: {
      uploadFile: async (data: Buffer, path: string) => {
        sim.uploads.push(path);
        writeFileSync(path, data);
      },
      downloadFile: async () => {
        throw new Error("the repair driver never downloads whole files");
      },
    },
    refreshActivity: async () => undefined,
    delete: async () => undefined,
    axiosInstance: { defaults: {} },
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
  sim.noiseOn = null;
  sim.truncateReadsTo = null;
  sim.reencodeReads = false;
  sim.uploads.length = 0;
  sim.reads.length = 0;
  sim.bytesRead = 0;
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
      deploymentId: "dep-test",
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

  it.each([
    ["size check", /sha256sum/, /Could not stat .*output\.json/],
    ["read", /head -c/, /Read of .*output\.json failed/],
  ])("rejects a provider notice merged into the output's %s", async (_label, noiseOn, error) => {
    sim.noiseOn = noiseOn;
    expect(await run('process.stdout.write("{}");')).toMatchObject({
      ok: false,
      reason: "transfer",
      error: expect.stringMatching(error),
    });
  });

  it("rejects a read cut short, even when the cut is valid JSON", async () => {
    // "12345678" cut to "1234" is still a JSON number; the digest check catches it.
    sim.truncateReadsTo = 4;
    expect(await run('process.stdout.write("12345678");')).toMatchObject({
      ok: false,
      reason: "transfer",
    });
  });

  it("rejects a read re-encoded as text", async () => {
    sim.reencodeReads = true;
    const answer = await run("process.stdout.write(Buffer.from([0x22, 0x61, 0xff, 0x22]));");
    expect(answer).toMatchObject({ ok: false });
  });

  it("refuses an oversized output without reading it", async () => {
    const answer = await run('process.stdout.write("1".repeat(5000));', { maxOutputBytes: 1000 });
    expect(answer).toMatchObject({ ok: false });
    expect(sim.reads.some((p) => p.endsWith("output.json"))).toBe(false);
  });

  it("reads no more than the measured size plus one byte of an output that grows after it", async () => {
    const executor = await daytona();
    let stats = 0;
    // Grow the output file right after the read's own size check, as a leftover process could.
    const exec = executor.exec.bind(executor);
    executor.exec = async (command, options) => {
      const result = await exec(command, options);
      const path = options?.env?.TR_PATH;
      if (/sha256sum/.test(command) && path?.endsWith("output.json") && ++stats === 2) {
        writeFileSync(path, Buffer.alloc(4 * 1024 * 1024, 0x31), { flag: "a" });
      }
      return result;
    };
    const answer = await runAdapterCase(
      executor,
      { q: 1 },
      { workdir, entry: adapter('process.stdout.write("12");'), scratchDir: join(root, "scratch") },
    );
    expect(stats).toBe(2);
    expect(answer).toMatchObject({ ok: false, reason: "transfer" });
    expect((answer as { error: string }).error).toMatch(/larger than 2 bytes/);
    expect(sim.bytesRead).toBe(3);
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
