/**
 * Run by runtime-memory.test.ts in its own process, so the memory it reports is
 * the preparations' alone: prepares two attempts at once from the archive file
 * it is given, into sandboxes that keep only digests. At each upload it collects
 * garbage and records the buffers still in use, which depends on what the code
 * holds and not on the machine.
 *
 * Usage: node --expose-gc --import tsx two-preparations.ts <archive.tar.gz> <folder>
 */
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { ExecOptions, ExecResult } from "../../executors/interface.js";
import { manifestDigest, sha256Hex, type ManifestItem } from "../manifest.js";
import { prepareRepairRuntime } from "../runtime.js";
import { parseTar } from "./fixture-repo.js";
import { LocalTestExecutor } from "./local-executor.js";
import { DEPLOYMENT_ID, fakeToolchain, request } from "./runtime-fixtures.js";

const [archive, folder] = process.argv.slice(2);
let peakBytes = 0;

/** A sandbox that checks every upload and then forgets it. */
class DigestingExecutor extends LocalTestExecutor {
  readonly items: ManifestItem[] = [];
  private readonly files = new Map<string, Buffer>();

  override async writeBytes(path: string, data: Buffer): Promise<void> {
    this.files.set(path, Buffer.from(`${data.length}\n${sha256Hex(data)}\n`));
    if (!path.endsWith(".tar")) return;
    // Let another attempt go as far as it can before measuring.
    await new Promise((resolve) => setTimeout(resolve, 50));
    globalThis.gc!();
    peakBytes = Math.max(peakBytes, process.memoryUsage().arrayBuffers);
    for (const { path: name, type, mode, data: bytes } of parseTar(data, { maxEntries: 1e6 })
      .entries) {
      if (type !== "file") continue;
      const executable = (mode & 0o100) !== 0;
      this.items.push({ path: name, kind: "file", executable, digestOrTarget: sha256Hex(bytes!) });
    }
  }

  override async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    const ok = (stdout = "") => ({ stdout, stderr: "", code: 0 });
    if (command.startsWith("node --version")) return ok(`${process.version}\n11.0.0\narm64\n`);
    if (!command.includes("sha256sum <")) return ok();
    const path = options!.env!.TR_PATH;
    if (path.endsWith(".manifest.json")) {
      const manifest = await this.readBytes();
      return ok(`${manifest.length}\n${sha256Hex(manifest)}\n`);
    }
    // Anything else read back is missing, which ends the attempt after its upload.
    const stat = this.files.get(path);
    return stat ? ok(stat.toString()) : { stdout: "", stderr: "", code: 3 };
  }

  override async readBytes(): Promise<Buffer> {
    return Buffer.from(JSON.stringify(manifestDigest(this.items)));
  }
}

const toolchainDir = fakeToolchain(folder);
const attempts = await Promise.all(
  ["att_1", "att_2"].map(async (attemptId) => {
    const executor = new DigestingExecutor();
    const outcome = await prepareRepairRuntime(request({ attemptId }), {
      source: {
        token: async () => "ghs_x",
        fetch: (async () =>
          new Response(Readable.toWeb(createReadStream(archive)) as ReadableStream)) as never,
      },
      env: { SANDBOX_PROVIDER: "docker", REPAIR_DEPLOYMENT_ID: DEPLOYMENT_ID },
      toolchainDir,
      profile: { nodeVersion: process.versions.node, npmMajor: 11 },
      createExecutor: () => executor,
    });
    return { ...outcome, runtime: undefined, uploadedFiles: executor.items.length };
  }),
);
console.log(JSON.stringify({ peakBytes, attempts }));
