/**
 * The repair executor over the real Daytona SDK client, with a local HTTP
 * server standing in for Daytona's API and the sandbox's toolbox. The toolbox
 * stand-in runs each command with the host's shell and streams its output.
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ url: "" }));
vi.mock("@daytonaio/sdk", async (original) => {
  const sdk = await original<typeof import("@daytonaio/sdk")>();
  return {
    ...sdk,
    // The real client, pointed at the local server.
    Daytona: class extends sdk.Daytona {
      constructor() {
        super({ apiKey: "test-key", apiUrl: `${server.url}/api`, target: "us" });
      }
    },
  };
});

const { DaytonaExecutor, MAX_REPAIR_ANSWER_BYTES } = await import("../daytona.js");
const { REPAIR_NODE_IMAGE, REPAIR_NODE_VERSION } = await import("../repair-profile.js");
const { prepareRepairRuntime } = await import("../../repair/runtime.js");
const { DEPLOYMENT_ID, fakeToolchain, mockGithub, recipeArchive, request } =
  await import("../../repair/__tests__/runtime-fixtures.js");

const SETUP = Buffer.from("mkdir -p /workspace").toString("base64");

let root: string;
let http: Server;
/** Folders the toolbox stand-in puts before the system's on PATH. */
let shadow: string;
let sentBytes: number;
/** Commands the toolbox stand-in has started. */
let commands: number;
/** Sandboxes asked for and deleted. */
let creates: number;
let deletes: number;
/** When set, a sandbox is created only once this settles, and its toolbox never answers. */
let creating: Promise<void> | null;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "repair-daytona-"));
  shadow = join(root, "bin");
  mkdirSync(shadow);
  sentBytes = 0;
  commands = 0;
  creates = 0;
  deletes = 0;
  creating = null;
  http = createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (chunk: Buffer) => body.push(chunk));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/sandbox") {
        creates += 1;
        const created = { id: "sbx", state: "started", toolboxProxyUrl: `${server.url}/toolbox` };
        void Promise.resolve(creating).then(() => res.end(JSON.stringify(created)));
        return;
      }
      if (req.method === "DELETE") {
        deletes += 1;
        res.end("{}");
        return;
      }
      if (creating) return;
      const { command } = JSON.parse(Buffer.concat(body).toString("utf8")) as { command: string };
      if (command.includes(SETUP)) {
        res.end(JSON.stringify({ exitCode: 0, result: "" }));
        return;
      }
      const script = join(root, `command-${(commands += 1)}.sh`);
      writeFileSync(script, command);
      const child = spawn("/bin/sh", [script], {
        env: { PATH: `${shadow}:/usr/bin:/bin` },
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      });
      res.on("close", () => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // Already finished.
        }
      });
      // Every command here prints base64, which needs no JSON escapes.
      res.write('{"result":"');
      child.stdout.on("data", (chunk: Buffer) => {
        sentBytes += chunk.length;
        if (!res.write(chunk)) {
          child.stdout.pause();
          res.once("drain", () => child.stdout.resume());
        }
      });
      child.on("close", (code) => res.end(`","exitCode":${code ?? 1}}`));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  server.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterEach(async () => {
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

async function repairSandbox() {
  const executor = new DaytonaExecutor({
    repair: {
      attemptId: "att_1",
      kind: "reproduction",
      image: REPAIR_NODE_IMAGE,
      nodeVersion: REPAIR_NODE_VERSION,
      npmMajor: 11,
      deadlineMs: 60_000,
      network: "open",
      networkTier: "unknown",
      deploymentId: "dep-a",
    },
  });
  await executor.init();
  return executor;
}

describe("a repair sandbox read through the Daytona SDK", () => {
  it("returns a file of several chunks byte for byte, within the answer limit", async () => {
    const path = join(root, "big.bin");
    const file = Buffer.alloc(500 * 1024);
    for (let i = 0; i < file.length; i += 1) file[i] = (i * 31) % 256;
    writeFileSync(path, file);
    const executor = await repairSandbox();
    expect((await executor.readBytes(path, file.length)).equals(file)).toBe(true);
  });

  it("stops reading an endless answer from a replaced command at the limit", async () => {
    writeFileSync(join(shadow, "head"), "#!/bin/sh\nexec cat /dev/zero\n");
    chmodSync(join(shadow, "head"), 0o755);
    const path = join(root, "one-byte");
    writeFileSync(path, "x");
    const executor = await repairSandbox();
    await expect(executor.readBytes(path, 1)).rejects.toThrow(
      `maxContentLength size of ${MAX_REPAIR_ANSWER_BYTES} exceeded`,
    );
    // Only what was already in flight on the connection came after the limit.
    expect(sentBytes).toBeLessThan(MAX_REPAIR_ANSWER_BYTES + 16 * 1024 * 1024);
  });

  it("limits a command's output the same way", async () => {
    const executor = await repairSandbox();
    await expect(executor.exec("cat /dev/zero | base64 | tr -d '\\n'")).rejects.toThrow(
      /maxContentLength/,
    );
  });

  it("ends a command still running when the sandbox is destroyed", async () => {
    const executor = await repairSandbox();
    const running = executor.exec("sleep 30");
    const ended = expect(running).rejects.toThrow(/cancel/i);
    await vi.waitFor(() => expect(commands).toBe(1));
    await executor.destroy();
    // The command itself would take longer than this test may.
    await ended;
  });

  it("deletes a sandbox whose attempt stopped while it was being created, and lets the next go", async () => {
    let created!: () => void;
    creating = new Promise((resolve) => (created = resolve));
    const attempt = (attemptId: string, signal: AbortSignal) => {
      const source = mockGithub(recipeArchive(11));
      const env = { SANDBOX_PROVIDER: "daytona", REPAIR_DEPLOYMENT_ID: DEPLOYMENT_ID };
      const deps = { source, env, toolchainDir: fakeToolchain(join(root, attemptId)) };
      return { source, outcome: prepareRepairRuntime(request({ attemptId }), deps, signal) };
    };
    const stopped = new AbortController();
    const first = attempt("att_1", stopped.signal);
    await vi.waitFor(() => expect(creates).toBe(1), { timeout: 10_000 });
    stopped.abort();
    expect(await first.outcome).toMatchObject({ status: "blocked", reason: "cancelled" });

    const next = new AbortController();
    const second = attempt("att_2", next.signal);
    created();
    await vi.waitFor(() => expect(deletes).toBe(1), { timeout: 10_000 });
    // The first attempt no longer holds the agent's turn, so the next one fetches its base.
    await vi.waitFor(() => expect(second.source.calls).toHaveLength(1), { timeout: 10_000 });
    next.abort();
    expect(await second.outcome).toMatchObject({ status: "blocked", reason: "cancelled" });
  }, 60_000);

  it.each([
    ["a missing path", (dir: string) => join(dir, "none")],
    ["a directory", (dir: string) => dir],
    [
      "a link to a device",
      (dir: string) => {
        symlinkSync("/dev/zero", join(dir, "zero"));
        return join(dir, "zero");
      },
    ],
  ])("fails a read of %s instead of returning nothing", async (_label, make) => {
    const executor = await repairSandbox();
    await expect(executor.readBytes(make(root), 10)).rejects.toThrow(
      /missing or not a regular file/,
    );
  });
});
