import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HARNESS_ALLOWLIST,
  harnessVersionForDigest,
  toolchainPreflight,
  TOOLCHAIN_LOCKFILE_SHA256,
  TOOLCHAIN_PINS,
  verifyHarnessFile,
} from "../harness-allowlist.js";

const spawnSpy = vi.fn();
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      spawnSpy(...args);
      return actual.spawn(...args);
    },
  };
});

// The harness imports the SDK from its own folder: the toolchain's copy when it
// is installed, otherwise whatever resolves above it. Both are replaced, so this
// unit test never depends on which SDK is installed where.
const sdk = vi.hoisted(() => {
  const constructed: Array<Record<string, unknown>> = [];
  return {
    constructed,
    module: () => ({
      Evaluation: class {
        constructor(options: Record<string, unknown>) {
          constructed.push(options);
        }
      },
      // Records what the harness adds; the real class is checked in host-runner.test.ts.
      Dataset: class {
        readonly added: Array<{ input: unknown; opts: Record<string, unknown> }> = [];
        constructor(readonly name: string) {}
        add(input: unknown, opts: Record<string, unknown>) {
          this.added.push({ input, opts });
        }
      },
      scorer: (fn: unknown, meta: unknown) => Object.assign(fn as object, { meta }),
    }),
  };
});
vi.mock("@traceroot-ai/traceroot", () => sdk.module());
vi.mock("../../../repair-toolchain/node_modules/@traceroot-ai/traceroot/dist/index.js", () =>
  sdk.module(),
);
const constructed = sdk.constructed;

const TOOLCHAIN = join(dirname(fileURLToPath(import.meta.url)), "../../../repair-toolchain");
const HARNESS = join(TOOLCHAIN, "harness/repair-harness-v1.eval.ts");

type HarnessModule = {
  subsetMatch: (expected: unknown, actual: unknown) => boolean;
  parseAdapterOutput: (bytes: Buffer) => unknown;
  readCases: (path: string) => unknown[];
  HARNESS_VERSION: string;
};

let root: string;
let casesPath: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-harness-"));
  casesPath = join(root, "cases.jsonl");
  writeFileSync(casesPath, '{"id":"c1","input":{"q":1},"expected":{"tool":"a"}}\n');
  constructed.length = 0;
  spawnSpy.mockClear();
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function loadHarness(env: Record<string, string | undefined>): Promise<HarnessModule> {
  for (const name of [
    "TRACEROOT_REPAIR_MODE",
    "TRACEROOT_REPAIR_ENTRY",
    "TRACEROOT_REPAIR_BRIDGE_DIR",
    "TRACEROOT_REPAIR_CASES",
  ]) {
    vi.stubEnv(name, env[name]);
  }
  return (await import(HARNESS)) as HarnessModule;
}

async function bridgeHarness() {
  const bridge = join(root, "bridge");
  mkdirSync(join(bridge, "requests"), { recursive: true });
  mkdirSync(join(bridge, "responses"), { recursive: true });
  const mod = await loadHarness({
    TRACEROOT_REPAIR_MODE: "bridge",
    TRACEROOT_REPAIR_BRIDGE_DIR: bridge,
    TRACEROOT_REPAIR_CASES: casesPath,
  });
  return { mod, bridge, options: constructed[0] };
}

describe("harness transport is explicit", () => {
  it("refuses to load with no mode", async () => {
    await expect(loadHarness({ TRACEROOT_REPAIR_CASES: casesPath })).rejects.toThrow(
      /TRACEROOT_REPAIR_MODE/,
    );
    expect(constructed).toHaveLength(0);
  });

  it("refuses an unknown mode", async () => {
    await expect(
      loadHarness({ TRACEROOT_REPAIR_MODE: "auto", TRACEROOT_REPAIR_CASES: casesPath }),
    ).rejects.toThrow(/"local" or "bridge"/);
  });

  it("in bridge mode without the bridge folder, never spawns the adapter locally", async () => {
    await expect(
      loadHarness({
        TRACEROOT_REPAIR_MODE: "bridge",
        TRACEROOT_REPAIR_ENTRY: "adapter.mjs",
        TRACEROOT_REPAIR_CASES: casesPath,
      }),
    ).rejects.toThrow(/needs TRACEROOT_REPAIR_BRIDGE_DIR/);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(constructed).toHaveLength(0);
  });

  it("in local mode needs the entry", async () => {
    await expect(
      loadHarness({ TRACEROOT_REPAIR_MODE: "local", TRACEROOT_REPAIR_CASES: casesPath }),
    ).rejects.toThrow(/needs TRACEROOT_REPAIR_ENTRY/);
  });
});

describe("one evaluation with one fixed scorer", () => {
  it("declares one versioned boolean scorer and runs cases one at a time", async () => {
    const { options } = await bridgeHarness();
    expect(constructed).toHaveLength(1);
    expect(options.maxConcurrency).toBe(1);
    const scorers = options.scorers as Array<{ meta: Record<string, unknown> }>;
    expect(scorers).toHaveLength(1);
    expect(scorers[0].meta).toEqual({
      name: "repair_subset_match",
      version: "1",
      valueType: "boolean",
    });
    // A local dataset with a fixed name, and nothing on a case but its id, input and expected value.
    const dataset = options.dataset as { name: string; added: unknown[] };
    expect(dataset.name).toBe("traceroot-repair-cases");
    expect(dataset.added).toEqual([
      { input: { q: 1 }, opts: { expected: { tool: "a" }, id: "c1" } },
    ]);
  });

  it("sends only the case input over the bridge and returns the host's output", async () => {
    const { bridge, options } = await bridgeHarness();
    const task = options.task as (input: unknown) => Promise<unknown>;
    const pending = task({ q: 1 });
    const request = join(bridge, "requests", "000001.json");
    for (let i = 0; i < 100 && !existsSync(request); i += 1)
      await new Promise((r) => setTimeout(r, 10));
    expect(JSON.parse(readFileSync(request, "utf8"))).toEqual({
      version: 1,
      id: "000001",
      input: { q: 1 },
    });
    expect(readdirSync(join(bridge, "requests"))).toEqual(["000001.json"]);
    writeFileSync(
      join(bridge, "responses", "000001.json"),
      JSON.stringify({ id: "000001", ok: true, output: { tool: "a" } }),
    );
    await expect(pending).resolves.toEqual({ tool: "a" });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("turns a failed or mismatched bridge response into a task error", async () => {
    const { bridge, options } = await bridgeHarness();
    const task = options.task as (input: unknown) => Promise<unknown>;
    writeFileSync(
      join(bridge, "responses", "000001.json"),
      JSON.stringify({ id: "000001", ok: false, error: "exit 1" }),
    );
    await expect(task({})).rejects.toThrow(/adapter failed: exit 1/);
    writeFileSync(
      join(bridge, "responses", "000002.json"),
      JSON.stringify({ id: "999999", ok: true, output: 1 }),
    );
    await expect(task({})).rejects.toThrow(/not for case 000002/);
    writeFileSync(
      join(bridge, "responses", "000003.json"),
      '{"id":"000003","ok":true,"output":{"id":9007199254740993}}',
    );
    await expect(task({})).rejects.toThrow(/cannot carry exactly/);
  });

  it("runs the adapter as `node <entry> <input-file>` in local mode, stdout to a file", async () => {
    const adapter = join(root, "adapter.mjs");
    writeFileSync(
      adapter,
      'import{readFileSync}from"node:fs";const i=JSON.parse(readFileSync(process.argv[2],"utf8"));' +
        'console.error("noise on stderr");process.stdout.write(JSON.stringify({got:i,env:Object.keys(process.env).sort()}));',
    );
    vi.stubEnv("TRACEROOT_API_KEY", "tr-secret-should-not-reach");
    await loadHarness({
      TRACEROOT_REPAIR_MODE: "local",
      TRACEROOT_REPAIR_ENTRY: adapter,
      TRACEROOT_REPAIR_CASES: casesPath,
    });
    const task = constructed[0].task as (
      input: unknown,
    ) => Promise<{ got: unknown; env: string[] }>;
    const out = await task({ q: 2 });
    expect(out.got).toEqual({ q: 2 });
    expect(out.env.filter((k) => !k.startsWith("__CF"))).toEqual(["HOME", "PATH", "TMPDIR"]);
  });

  it("stops an adapter that never stops writing in local mode, long before its time limit", async () => {
    const adapter = join(root, "endless.cjs");
    writeFileSync(
      adapter,
      'const fs = require("node:fs"); const b = Buffer.alloc(65536, 120); for (;;) fs.writeSync(1, b);',
    );
    await loadHarness({
      TRACEROOT_REPAIR_MODE: "local",
      TRACEROOT_REPAIR_ENTRY: adapter,
      TRACEROOT_REPAIR_CASES: casesPath,
      TRACEROOT_REPAIR_CASE_TIMEOUT_MS: "60000",
    });
    const task = constructed[0].task as (input: unknown) => Promise<unknown>;
    await expect(task({})).rejects.toThrow(/wrote more than 1048576 bytes/);
  }, 20_000);

  it("makes an adapter that removes its own output file a failed case, not a failed run", async () => {
    const adapter = join(root, "tidy.cjs");
    writeFileSync(
      adapter,
      'const fs = require("node:fs"); fs.writeSync(1, "{}"); fs.rmSync(process.env.TMPDIR + "/output.json"); setTimeout(() => {}, 500);',
    );
    await loadHarness({
      TRACEROOT_REPAIR_MODE: "local",
      TRACEROOT_REPAIR_ENTRY: adapter,
      TRACEROOT_REPAIR_CASES: casesPath,
    });
    const task = constructed[0].task as (input: unknown) => Promise<unknown>;
    await expect(task({})).rejects.toThrow(/ENOENT/);
  }, 20_000);
});

describe("subset-match scorer", () => {
  let match: HarnessModule["subsetMatch"];
  beforeEach(async () => {
    match = (await bridgeHarness()).mod.subsetMatch;
  });
  const json = (text: string) => JSON.parse(text) as unknown;

  it("matches own keys and ignores extra actual keys", () => {
    expect(match(json('{"tool":"a"}'), json('{"tool":"a","args":{}}'))).toBe(true);
    expect(
      match(json('{"tool":"a","args":{"id":1}}'), json('{"tool":"a","args":{"id":1,"x":2}}')),
    ).toBe(true);
    expect(match(json('{"tool":"a"}'), json('{"tool":"b"}'))).toBe(false);
    expect(match(json('{"tool":"a"}'), json("{}"))).toBe(false);
  });

  it("never counts inherited or prototype keys", () => {
    expect(match(json('{"toString":"x"}'), json("{}"))).toBe(false);
    expect(match(json('{"constructor":{}}'), json('{"a":1}'))).toBe(false);
    expect(match(json('{"__proto__":{"admin":true}}'), json('{"a":1}'))).toBe(false);
    expect(match(json('{"__proto__":{"admin":true}}'), json('{"__proto__":{"admin":true}}'))).toBe(
      true,
    );
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it("compares arrays by length and position", () => {
    expect(match(json("[1,2]"), json("[1,2]"))).toBe(true);
    expect(match(json("[1,2]"), json("[2,1]"))).toBe(false);
    expect(match(json("[1]"), json("[1,2]"))).toBe(false);
    expect(match(json('[{"a":1}]'), json('[{"a":1,"b":2}]'))).toBe(true);
    expect(match(json('{"a":[1]}'), json('{"a":{"0":1}}'))).toBe(false);
  });

  it("compares primitives strictly", () => {
    expect(match(1, 1)).toBe(true);
    expect(match(1, "1")).toBe(false);
    expect(match(true, 1)).toBe(false);
    expect(match(null, null)).toBe(true);
    expect(match(json('{"a":null}'), json("{}"))).toBe(false);
  });

  it("refuses an empty expected and bounds depth", () => {
    expect(() => match({}, { a: 1 })).toThrow(/empty/);
    expect(() => match([], [])).toThrow(/empty/);
    expect(() => match(undefined, 1)).toThrow(/empty/);
    let deep: unknown = 1;
    for (let i = 0; i < 40; i += 1) deep = { d: deep };
    expect(() => match(deep, deep)).toThrow(/deeper than 32/);
  });
});

describe("adapter output and cases", () => {
  let mod: HarnessModule;
  beforeEach(async () => {
    mod = (await bridgeHarness()).mod;
  });

  it("accepts exactly one JSON document, including one shaped like runner events", () => {
    const event =
      '{"type":"case_completed","scores":[{"name":"repair_subset_match","value":true}]}';
    expect(mod.parseAdapterOutput(Buffer.from(event))).toEqual(JSON.parse(event));
    expect(() => mod.parseAdapterOutput(Buffer.from('{"a":1}\n{"b":2}'))).toThrow();
    expect(() => mod.parseAdapterOutput(Buffer.from(""))).toThrow(/nothing/);
    expect(() => mod.parseAdapterOutput(Buffer.from([0x7b, 0xff, 0x7d]))).toThrow();
    expect(() => mod.parseAdapterOutput(Buffer.alloc(1024 * 1024 + 1, 0x20))).toThrow(/more than/);
  });

  it.each([
    ["an integer beyond 2^53", '{"id":9007199254740993}'],
    ["2^53 itself", '{"id":9007199254740992}'],
    ["a negative integer beyond 2^53", "[-9007199254740993]"],
    ["a number that parses to Infinity", '{"v":1e400}'],
    ["one that parses to -Infinity", '{"v":-1e400}'],
    ["one too small for a double", '{"v":1e-400}'],
    ["a small fraction that parses to zero", `{"v":-0.${"0".repeat(330)}1}`],
    ["a large exponent form", "[1e16]"],
  ])("refuses output with %s, which would compare equal to another number", (_label, text) => {
    expect(() => mod.parseAdapterOutput(Buffer.from(text))).toThrow(/cannot carry exactly/);
  });

  it("keeps numbers JSON carries exactly, and digits inside strings", () => {
    const text =
      '{"max":9007199254740991,"min":-9007199254740991,"f":1.5,"e":1e3,"z":[0,-0,0.0,0e5,0.0e-400],"tiny":5e-324,"s":"9007199254740993 \\" 1e400 1e-400"}';
    expect(mod.parseAdapterOutput(Buffer.from(text))).toEqual(JSON.parse(text));
  });

  it("scans a long string without running out of stack", () => {
    const text = JSON.stringify({ s: 'x\\"'.repeat(6 * 1024 * 1024), n: 1 });
    writeFileSync(casesPath, `{"id":"a","input":${text},"expected":{"ok":true}}\n`);
    expect(mod.readCases(casesPath)).toHaveLength(1);
    writeFileSync(casesPath, `{"id":"a","input":${text},"expected":{"id":9007199254740993}}\n`);
    expect(() => mod.readCases(casesPath)).toThrow(/cannot carry exactly/);
  });

  it("refuses a case whose expected or input holds a number JSON cannot carry exactly", () => {
    writeFileSync(casesPath, '{"id":"a","input":1,"expected":{"id":9007199254740993}}\n');
    expect(() => mod.readCases(casesPath)).toThrow(/Line 1 .* cannot carry exactly/);
    writeFileSync(casesPath, '{"id":"a","input":{"v":1e400},"expected":{"ok":true}}\n');
    expect(() => mod.readCases(casesPath)).toThrow(/cannot carry exactly/);
  });

  it("refuses duplicate ids and cases without input or expected", () => {
    const write = (text: string) => {
      writeFileSync(casesPath, text);
      return () => mod.readCases(casesPath);
    };
    expect(write('{"id":"a","input":1,"expected":1}\n{"id":"a","input":1,"expected":1}\n')).toThrow(
      /unique/,
    );
    expect(write('{"id":"a","input":1}\n')).toThrow(/input and expected/);
    expect(write("\n")).toThrow(/no cases/);
    expect(write("[1]\n")).toThrow(/not an object/);
  });
});

describe("harness allowlist and toolchain", () => {
  it("the committed harness is allowlisted version 1, byte for byte", async () => {
    const digest = createHash("sha256").update(readFileSync(HARNESS)).digest("hex");
    expect(digest).toBe(HARNESS_ALLOWLIST["1"].sha256);
    expect(harnessVersionForDigest(digest)).toBe("1");
    expect(harnessVersionForDigest("0".repeat(64))).toBeNull();
    await expect(verifyHarnessFile(TOOLCHAIN, "1")).resolves.toMatchObject({ version: "1" });
  });

  it("refuses an edited harness copy and an unknown version", async () => {
    const copy = join(root, "toolchain");
    mkdirSync(join(copy, "harness"), { recursive: true });
    writeFileSync(
      join(copy, HARNESS_ALLOWLIST["1"].file),
      readFileSync(HARNESS, "utf8") + "\n// edited\n",
    );
    await expect(verifyHarnessFile(copy, "1")).rejects.toThrow(/is not harness version 1/);
    await expect(verifyHarnessFile(TOOLCHAIN, "2")).rejects.toThrow(/not allowlisted/);
  });

  it("pins the toolchain's lockfile to the exact CLI, SDK and tsx", () => {
    const lock = JSON.parse(readFileSync(join(TOOLCHAIN, "package-lock.json"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(TOOLCHAIN, "package.json"), "utf8"));
    for (const [name, version] of Object.entries(TOOLCHAIN_PINS)) {
      expect(manifest.dependencies[name]).toBe(version);
      expect(lock.packages[`node_modules/${name}`].version).toBe(version);
    }
    for (const [key, meta] of Object.entries(
      lock.packages as Record<string, { resolved?: string }>,
    )) {
      if (key !== "") expect(meta.resolved?.startsWith("https://registry.npmjs.org/")).toBe(true);
    }
  });

  it("preflights the installed toolchain versions and records the lockfile digest", async () => {
    const fake = join(root, "fake-toolchain");
    mkdirSync(fake);
    writeFileSync(join(fake, "package-lock.json"), "{}");
    for (const [name, version] of Object.entries(TOOLCHAIN_PINS)) {
      mkdirSync(join(fake, "node_modules", name), { recursive: true });
      writeFileSync(
        join(fake, "node_modules", name, "package.json"),
        JSON.stringify({ name, version }),
      );
    }
    const fakeLock = createHash("sha256").update("{}").digest("hex");
    const receipt = await toolchainPreflight(fake, fakeLock);
    expect(receipt.versions).toEqual(TOOLCHAIN_PINS);
    expect(receipt.lockfileSha256).toBe(fakeLock);
    // The pinned digest is the committed toolchain lockfile's, not this one.
    await expect(toolchainPreflight(fake)).rejects.toThrow(/lockfile .* is not the pinned one/);
    writeFileSync(join(fake, "package-lock.json"), "{ }");
    await expect(toolchainPreflight(fake, fakeLock)).rejects.toThrow(/not the pinned one/);
    writeFileSync(join(fake, "package-lock.json"), "{}");
    writeFileSync(
      join(fake, "node_modules/tsx/package.json"),
      JSON.stringify({ name: "tsx", version: "4.22.0" }),
    );
    await expect(toolchainPreflight(fake, fakeLock)).rejects.toThrow(/tsx 4.22.0 is installed/);
    await expect(toolchainPreflight(join(root, "missing"))).rejects.toThrow(
      /No toolchain lockfile/,
    );
    rmSync(join(fake, "node_modules", "traceroot-cli"), { recursive: true, force: true });
    await expect(toolchainPreflight(fake, fakeLock)).rejects.toThrow(
      /traceroot-cli is not installed/,
    );
  });

  it("pins the committed toolchain lockfile's digest", () => {
    const digest = createHash("sha256")
      .update(readFileSync(join(TOOLCHAIN, "package-lock.json")))
      .digest("hex");
    expect(digest).toBe(TOOLCHAIN_LOCKFILE_SHA256);
  });
});
