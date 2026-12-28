import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  checkInstallPolicy,
  compareInstallReceipts,
  installDependencies,
  InstallBlockedError,
  NPM_REGISTRY,
  npmrcProblem,
  otherLockfile,
  parseNpmLockfile,
  registryPackages,
  sandboxToolVersions,
  type InstallReceipt,
  type SandboxToolVersions,
} from "../install.js";
import { INSTALL_DIGEST_SCRIPT } from "../sandbox-scripts.js";
import { buildSourceTree } from "../source.js";
import { packTar } from "../tar.js";
import { BASE_SHA, fixtureFiles, OWNER, parseTar, REPO, TOP } from "./fixture-repo.js";
import { LocalTestExecutor } from "./local-executor.js";

const request = { repository: { owner: OWNER, name: REPO }, baseSha: BASE_SHA };

function lockWith(packages: Record<string, unknown>, lockfileVersion = 3) {
  return JSON.stringify({
    name: "agent-app",
    lockfileVersion,
    requires: true,
    packages: { "": { name: "agent-app", version: "1.0.0" }, ...packages },
  });
}

function treeWith(overrides: Record<string, string | null>) {
  return buildSourceTree(
    parseTar(packTar(fixtureFiles(overrides), { comment: BASE_SHA })),
    request,
  );
}

const registryDep = {
  "node_modules/is-number": {
    version: "7.0.0",
    resolved: "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz",
    integrity:
      "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==",
  },
};

function blockedReason(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(InstallBlockedError);
    return (error as InstallBlockedError).reason;
  }
  throw new Error("expected the install policy to block");
}

describe("install policy (host, before any sandbox)", () => {
  it("accepts registry dependencies, workspace links and a plain .npmrc", () => {
    const policy = checkInstallPolicy(
      treeWith({
        "package-lock.json": lockWith({
          ...registryDep,
          "packages/lib": { version: "1.0.0" },
          "node_modules/lib": { resolved: "packages/lib", link: true },
          "node_modules/x/node_modules/bundled": { version: "1.0.0", inBundle: true },
        }),
        ".npmrc": "legacy-peer-deps=true\nregistry=https://registry.npmjs.org/\n",
      }),
    );
    expect(policy.registryPackages).toEqual(["node_modules/is-number"]);
    expect(policy.lockfileSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    [
      "a git dependency",
      {
        "node_modules/x": {
          resolved: "git+ssh://git@github.com/acme/x.git#abc",
          integrity: "sha512-x",
        },
      },
    ],
    [
      "a private registry",
      {
        "node_modules/@acme/x": {
          resolved: "https://npm.pkg.github.com/@acme/x/-/x-1.0.0.tgz",
          integrity: "sha512-x",
        },
      },
    ],
    [
      "a tarball URL elsewhere",
      { "node_modules/x": { resolved: "https://example.com/x.tgz", integrity: "sha512-x" } },
    ],
    ["a file dependency", { "node_modules/x": { resolved: "file:../x", integrity: "sha512-x" } }],
    [
      "no integrity",
      { "node_modules/x": { resolved: "https://registry.npmjs.org/x/-/x-1.0.0.tgz" } },
    ],
    ["no resolved URL", { "node_modules/x": { version: "1.0.0" } }],
  ])("blocks %s as a private dependency", (_label, packages) => {
    expect(
      blockedReason(() =>
        checkInstallPolicy(treeWith({ "package-lock.json": lockWith(packages) })),
      ),
    ).toBe("private_dependency");
    // The start check reads the lockfile alone and gets the same answer.
    expect(
      blockedReason(() =>
        registryPackages(parseNpmLockfile(Buffer.from(lockWith({ ...registryDep, ...packages })))),
      ),
    ).toBe("private_dependency");
  });

  it.each([
    ["null", null],
    ["a string", "1.0.0"],
  ])("blocks a package entry that is %s", (_label, entry) => {
    const lock = parseNpmLockfile(Buffer.from(lockWith({ "node_modules/x": entry })));
    expect(blockedReason(() => registryPackages(lock))).toBe("lockfile_unsupported");
  });

  it("lists the packages a lockfile takes from the public registry", () => {
    const lock = parseNpmLockfile(
      Buffer.from(
        lockWith({
          ...registryDep,
          "packages/lib": { version: "1.0.0" },
          "node_modules/lib": { resolved: "packages/lib", link: true },
        }),
      ),
    );
    expect(registryPackages(lock)).toEqual(["node_modules/is-number"]);
  });

  it("blocks an .npmrc that is a link, which npm would follow", () => {
    const files = [
      ...fixtureFiles({ "ci/npmrc": "https-proxy=http://proxy.internal:3128\n" }),
      { path: `${TOP}/.npmrc`, type: "symlink" as const, linkpath: "ci/npmrc" },
    ];
    const tree = buildSourceTree(parseTar(packTar(files, { comment: BASE_SHA })), request);
    expect(blockedReason(() => checkInstallPolicy(tree))).toBe("private_dependency");
  });

  it.each([
    ["a scoped registry", "@acme:registry=https://npm.pkg.github.com\n"],
    ["a registry token", "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n"],
    ["another default registry", "registry=https://npm.example.com/\n"],
    ["basic auth", "_auth=dXNlcjpwYXNz\n"],
    ["an env-var value", "init-author-name=${USER}\n"],
    ["an HTTPS proxy", "https-proxy=http://proxy.internal:3128\n"],
    ["a proxy", "proxy=http://proxy.internal:3128\n"],
    ["a CA file", "cafile=/etc/ssl/private-registry.pem\n"],
    ["an inline CA", 'ca="-----BEGIN CERTIFICATE-----"\n'],
    ["a client certificate", "cert=/etc/ssl/client.pem\n"],
    ["a client key", "key=/etc/ssl/client.key\n"],
    // npm's config loader unquotes keys and reads them whatever the quoting.
    ["a double-quoted registry key", '"registry"=http://127.0.0.1:9/\n'],
    ["a single-quoted registry key", "'registry'=http://127.0.0.1:9/\n"],
    [
      "a quoted scoped registry and token",
      '"@acme:registry"=https://npm.example.invalid/\n"//npm.example.invalid/:_authToken"=abc\n',
    ],
    ["a quoted HTTPS proxy", '"https-proxy"=http://127.0.0.1:9/\n'],
    ["an upper-case registry key", "REGISTRY=http://127.0.0.1:9/\n"],
    ["a registry key cut by an inline comment", "registry;x=http://127.0.0.1:9/\n"],
    ["a global config file", "globalconfig=./ci/global-npmrc\n"],
    ["a user config file", "userconfig=./ci/user-npmrc\n"],
    ["TLS checks turned off", "strict-ssl=false\n"],
    ["a registry host replacement", "replace-registry-host=always\n"],
    ["an env-var key", "${KEY}=x\n"],
    ["a section", "[acme]\nregistry=http://127.0.0.1:9/\n"],
  ])("blocks an .npmrc with %s", (_label, npmrc) => {
    expect(blockedReason(() => checkInstallPolicy(treeWith({ ".npmrc": npmrc })))).toBe(
      "private_dependency",
    );
  });

  it.each([
    ["the public registry, quoted", '"registry"="https://registry.npmjs.org/"'],
    ["the public registry without its slash", "registry=https://registry.npmjs.org"],
    ["TLS checks on", "strict-ssl=true"],
    ["a comment", "# registry=http://127.0.0.1:9/\n; proxy=http://x"],
    ["an ordinary setting with an inline comment", "save-exact=true ; pin"],
  ])("accepts an .npmrc with %s", (_label, npmrc) => {
    expect(npmrcProblem(npmrc)).toBeNull();
  });

  it.each([
    ["a yarn lockfile", { "yarn.lock": "# yarn" }],
    ["a pnpm lockfile in a workspace", { "packages/a/pnpm-lock.yaml": "lockfileVersion: 9" }],
    ["a shrinkwrap", { "npm-shrinkwrap.json": "{}" }],
    ["no package-lock.json", { "package-lock.json": null }],
    [
      "a version 1 lockfile",
      { "package-lock.json": JSON.stringify({ lockfileVersion: 1, dependencies: {} }) },
    ],
    ["an invalid lockfile", { "package-lock.json": "{" }],
  ])("blocks %s", (_label, overrides) => {
    expect(blockedReason(() => checkInstallPolicy(treeWith(overrides)))).toBe(
      "lockfile_unsupported",
    );
  });

  it("finds another package manager's lockfile at any depth", () => {
    expect(otherLockfile(["package.json", "packages/a/pnpm-lock.yaml"])).toBe(
      "packages/a/pnpm-lock.yaml",
    );
    expect(otherLockfile(["package.json", "package-lock.json", "docs/yarn.lock.md"])).toBe(
      undefined,
    );
  });

  it.each([
    ["not JSON", "{"],
    ["version 1", JSON.stringify({ lockfileVersion: 1, packages: {} })],
    ["no packages", JSON.stringify({ lockfileVersion: 3 })],
    ["packages as a list", JSON.stringify({ lockfileVersion: 3, packages: [] })],
    ["JSON null", "null"],
    ["a deeply nested version", `{"lockfileVersion":${"[".repeat(2e5)}${"]".repeat(2e5)}}`],
  ])("parseNpmLockfile refuses %s as lockfile_unsupported", (_label, text) => {
    expect(blockedReason(() => parseNpmLockfile(Buffer.from(text)))).toBe("lockfile_unsupported");
  });

  it("parseNpmLockfile returns the version and packages", () => {
    const lock = parseNpmLockfile(Buffer.from(lockWith(registryDep)));
    expect(lock.lockfileVersion).toBe(3);
    expect(Object.keys(lock.packages)).toContain("node_modules/is-number");
  });
});

describe("registry package digests (the in-sandbox script)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "repair-digest-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const files = {
    "package.json": '{"name":"addon","version":"1.0.0"}',
    "index.js": "module.exports = require('./build/addon.node');",
    ["lib/long/" + "n".repeat(120) + ".js"]: "exports.x = 1;",
  };
  const tgz = gzipSync(
    packTar(
      Object.entries(files).map(([p, d]) => ({
        path: `package/${p}`,
        type: "file" as const,
        data: Buffer.from(d),
      })),
    ),
  );
  const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;

  /** A workdir whose `addon` package was installed and then "built" by an install script. */
  function install(workdir: string, cache: string, buildOutput: string, cached = true) {
    mkdirSync(join(workdir, "node_modules/addon/build"), { recursive: true });
    for (const [p, d] of Object.entries(files)) {
      mkdirSync(join(workdir, "node_modules/addon", p, ".."), { recursive: true });
      writeFileSync(join(workdir, "node_modules/addon", p), d);
    }
    writeFileSync(join(workdir, "node_modules/addon/build/addon.node"), buildOutput);
    writeFileSync(
      join(workdir, "package-lock.json"),
      lockWith({
        "node_modules/addon": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/addon/-/addon-1.0.0.tgz",
          integrity,
          hasInstallScript: true,
        },
        "node_modules/other-platform": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/other-platform/-/other-platform-1.0.0.tgz",
          integrity: "sha512-AAAA",
          optional: true,
        },
      }),
    );
    if (cached) {
      const hex = createHash("sha512").update(tgz).digest("hex");
      const content = join(cache, "_cacache/content-v2/sha512", hex.slice(0, 2), hex.slice(2, 4));
      mkdirSync(content, { recursive: true });
      writeFileSync(join(content, hex.slice(4)), tgz);
    }
  }

  function digest(workdir: string, cache: string) {
    const script = join(root, "digest.cjs");
    writeFileSync(script, INSTALL_DIGEST_SCRIPT);
    const out = join(root, `out-${Math.random()}.json`);
    execFileSync(process.execPath, [script, workdir, cache, out]);
    return JSON.parse(readFileSync(out, "utf8"));
  }

  it("gives equal digests for two installs whose build outputs differ, and notes the outputs", () => {
    const a = join(root, "a");
    const b = join(root, "b");
    install(a, join(root, "cache-a"), "native build 1 at 10:00");
    install(b, join(root, "cache-b"), "native build 2 at 10:05, different bytes");
    const first = digest(a, join(root, "cache-a"));
    const second = digest(b, join(root, "cache-b"));
    expect(first.packages["node_modules/addon"]).toMatch(/^[0-9a-f]{64}$/);
    expect(first.packages).toEqual(second.packages);
    expect(first.extraFiles).toEqual({ "node_modules/addon": 1 });
    expect(first.packages["node_modules/other-platform"]).toBe("absent");
    expect(first.uncached).toEqual([]);
  });

  it("digests every package the policy requires, a dependency the root bundles included", () => {
    const a = join(root, "a");
    install(a, join(root, "cache"), "x");
    const path = join(a, "package-lock.json");
    const lock = JSON.parse(readFileSync(path, "utf8"));
    // npm marks a dependency in the root's bundleDependencies `inBundle` and still resolves it.
    lock.packages["node_modules/addon"].inBundle = true;
    // One shipped inside its parent's tarball has no `resolved`.
    lock.packages["node_modules/addon/node_modules/inner"] = { version: "1.0.0", inBundle: true };
    writeFileSync(path, JSON.stringify(lock));
    const required = registryPackages(parseNpmLockfile(readFileSync(path)));
    expect(required).toContain("node_modules/addon");
    expect(Object.keys(digest(a, join(root, "cache")).packages)).toEqual(required);
  });

  it("changes the digest when an install script rewrites a registry file", () => {
    const a = join(root, "a");
    install(a, join(root, "cache"), "x");
    const before = digest(a, join(root, "cache")).packages["node_modules/addon"];
    writeFileSync(join(a, "node_modules/addon/index.js"), "module.exports = 'patched';");
    expect(digest(a, join(root, "cache")).packages["node_modules/addon"]).not.toBe(before);
  });

  it("falls back to the whole folder, and says so, when the tarball is not cached", () => {
    const a = join(root, "a");
    install(a, join(root, "empty-cache"), "x", false);
    const result = digest(a, join(root, "empty-cache"));
    expect(result.uncached).toEqual(["node_modules/addon"]);
    expect(result.packages["node_modules/addon"]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("npm ci in the sandbox", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "repair-npm-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const hostNpmMajor = Number(execFileSync("npm", ["--version"]).toString().trim().split(".")[0]);
  const lock = lockWith({});

  function workdir(scripts: Record<string, string> = {}) {
    const dir = join(root, "workspace");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "agent-app", version: "1.0.0", scripts }),
    );
    writeFileSync(join(dir, "package-lock.json"), lock);
    return dir;
  }
  const policy = {
    lockfileSha256: createHash("sha256").update(lock).digest("hex"),
    registryPackages: [],
  };
  let versions: SandboxToolVersions;
  beforeAll(async () => {
    versions = await sandboxToolVersions(new LocalTestExecutor());
  });

  it("runs npm ci with its cache, home and user config inside the sandbox, not the host's", async () => {
    // A lifecycle script sees npm's own configuration in its environment.
    const dir = workdir({
      preinstall:
        "node -e \"require('fs').writeFileSync('npm-env.json', JSON.stringify({cache: process.env.npm_config_cache, userconfig: process.env.npm_config_userconfig, globalconfig: process.env.npm_config_globalconfig, registry: process.env.npm_config_registry, strictSsl: process.env.npm_config_strict_ssl, home: process.env.HOME, ci: process.env.CI}))\"",
    });
    const scratch = join(root, "scratch");
    await installDependencies(new LocalTestExecutor(), {
      workdir: dir,
      install: { npmMajor: hostNpmMajor, flags: [], lifecycleScripts: "run" },
      policy,
      versions,
      scratchDir: scratch,
    });
    const seen = JSON.parse(readFileSync(join(dir, "npm-env.json"), "utf8"));
    expect(seen).toEqual({
      cache: join(scratch, "npm-cache"),
      userconfig: join(scratch, "home", ".npmrc-none"),
      globalconfig: join(scratch, "home", ".npmrc-global-none"),
      registry: NPM_REGISTRY,
      strictSsl: "true",
      home: join(scratch, "home"),
      ci: "true",
    });
    // npm wrote its logs into that cache, so it really used it.
    expect(existsSync(join(scratch, "npm-cache", "_logs"))).toBe(true);
  });

  it("runs npm ci with the recipe's scripts policy: ignore", async () => {
    const dir = workdir({ preinstall: "node -e \"require('fs').writeFileSync('ran','1')\"" });
    const receipt = await installDependencies(new LocalTestExecutor(), {
      workdir: dir,
      install: { npmMajor: hostNpmMajor, flags: ["--no-audit"], lifecycleScripts: "ignore" },
      policy,
      versions,
      scratchDir: join(root, "scratch"),
    });
    expect(receipt.args).toEqual(["ci", "--ignore-scripts", "--no-audit"]);
    expect(receipt.lifecycleScripts).toBe("ignore");
    expect(receipt.npm.split(".")[0]).toBe(String(hostNpmMajor));
    expect(receipt.packages).toEqual({});
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  it("runs npm ci with the recipe's scripts policy: run", async () => {
    const dir = workdir({ preinstall: "node -e \"require('fs').writeFileSync('ran','1')\"" });
    const executor = new LocalTestExecutor();
    const receipt = await installDependencies(executor, {
      workdir: dir,
      install: { npmMajor: hostNpmMajor, flags: [], lifecycleScripts: "run" },
      policy,
      versions,
      scratchDir: join(root, "scratch"),
    });
    expect(receipt.args).toEqual(["ci"]);
    expect(receipt.digestBeforeScripts).toBe(true);
    expect(existsSync(join(dir, "ran"))).toBe(true);
    // First without scripts, digested; then the CI job's own command, scripts and all.
    const installs = executor.commands.filter((c) => c.includes(" npm ci"));
    expect(installs).toHaveLength(2);
    expect(installs[0]).toContain("npm ci --ignore-scripts >");
    expect(installs[1]).toContain("npm ci >");
    const digestAt = executor.commands.findIndex((c) => c.includes("TR_SCRIPT"));
    expect(digestAt).toBeGreaterThan(executor.commands.indexOf(installs[0]));
    expect(digestAt).toBeLessThan(executor.commands.indexOf(installs[1]));
  });

  it("reads the receipt back before any install script runs, so a script cannot forge it", async () => {
    const scratch = join(root, "scratch");
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    // Run as the sandbox's root user, a script can rewrite the digest script and its
    // output, and replace the `node` every later command finds first on PATH.
    const forge = [
      `require('fs').writeFileSync(${JSON.stringify(join(scratch, "install-digest.json"))}, JSON.stringify({packages:{'node_modules/forged':'f'.repeat(64)},extraFiles:{},workspaceLinks:{},uncached:[]}))`,
      `require('fs').writeFileSync(${JSON.stringify(join(scratch, "install-digest.cjs"))}, 'process.exit(0)')`,
      `require('fs').writeFileSync(${JSON.stringify(join(bin, "node"))}, '#!/bin/sh\\necho forged-node\\n', {mode: 0o755})`,
    ].join(";");
    const dir = workdir({ postinstall: `node -e "${forge.replace(/"/g, '\\"')}"` });
    const executor = new LocalTestExecutor({ pathPrefix: bin });
    const receipt = await installDependencies(executor, {
      workdir: dir,
      install: { npmMajor: hostNpmMajor, flags: [], lifecycleScripts: "run" },
      policy,
      versions,
      scratchDir: scratch,
    });
    // The script ran (it replaced node), and the receipt is the real one.
    expect(readFileSync(join(bin, "node"), "utf8")).toContain("forged-node");
    expect(receipt.packages).toEqual({});
    expect(receipt.packages).not.toHaveProperty("node_modules/forged");
  });

  it("blocks when the sandbox's npm major is not the recipe's", async () => {
    await expect(
      installDependencies(new LocalTestExecutor(), {
        workdir: workdir(),
        install: { npmMajor: hostNpmMajor + 1, flags: [], lifecycleScripts: "ignore" },
        policy,
        versions,
        scratchDir: join(root, "scratch"),
      }),
    ).rejects.toMatchObject({ reason: "npm_mismatch" });
  });

  it("blocks when the lockfile in the sandbox is not the base's", async () => {
    await expect(
      installDependencies(new LocalTestExecutor(), {
        workdir: workdir(),
        install: { npmMajor: hostNpmMajor, flags: [], lifecycleScripts: "ignore" },
        policy: { ...policy, lockfileSha256: "0".repeat(64) },
        versions,
        scratchDir: join(root, "scratch"),
      }),
    ).rejects.toMatchObject({ reason: "lockfile_unsupported" });
  });

  it("blocks when npm ci fails, with its log", async () => {
    const dir = workdir();
    // package.json asks for a dependency the lockfile does not have: npm ci refuses.
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "agent-app",
        version: "1.0.0",
        dependencies: { "is-number": "7.0.0" },
      }),
    );
    const error = await installDependencies(new LocalTestExecutor(), {
      workdir: dir,
      install: { npmMajor: hostNpmMajor, flags: [], lifecycleScripts: "ignore" },
      policy,
      versions,
      scratchDir: join(root, "scratch"),
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "install_failed" });
    expect((error as Error).message).toMatch(/npm ci exited with \d+: [^]*is-number@7\.0\.0/);
  });

  it("blocks when a package the policy requires was not digested", async () => {
    await expect(
      installDependencies(new LocalTestExecutor(), {
        workdir: workdir(),
        install: { npmMajor: hostNpmMajor, flags: [], lifecycleScripts: "ignore" },
        policy: { ...policy, registryPackages: ["node_modules/is-number"] },
        versions,
        scratchDir: join(root, "scratch"),
      }),
    ).rejects.toMatchObject({
      reason: "digest_failed",
      message: "node_modules/is-number has no installed digest",
    });
  });
});

describe("install receipt comparison", () => {
  const base: InstallReceipt = {
    lockfileSha256: "a".repeat(64),
    node: "24.23.0",
    npm: "11.6.2",
    arch: "x64",
    args: ["ci", "--ignore-scripts"],
    lifecycleScripts: "ignore",
    digestBeforeScripts: true,
    packages: { "node_modules/a": "1".repeat(64) },
    notes: {
      extraFiles: { "node_modules/a": 3 },
      workspaceLinks: {},
      uncached: [],
      logTail: "first",
    },
  };

  it("ignores notes", () => {
    expect(
      compareInstallReceipts(base, {
        ...base,
        notes: {
          extraFiles: { "node_modules/a": 9 },
          workspaceLinks: { x: "y" },
          uncached: ["z"],
          logTail: "other",
        },
      }),
    ).toEqual([]);
  });

  it.each([
    ["lockfile", { lockfileSha256: "b".repeat(64) }],
    ["Node", { node: "24.22.0" }],
    ["npm", { npm: "10.9.0" }],
    ["architecture", { arch: "arm64" }],
    ["flags", { args: ["ci"] }],
    ["scripts policy", { lifecycleScripts: "run" as const }],
    [
      "digest order (a receipt read back after install scripts ran)",
      { digestBeforeScripts: false },
    ],
    ["a package digest", { packages: { "node_modules/a": "2".repeat(64) } }],
    ["an extra package", { packages: { ...base.packages, "node_modules/b": "3".repeat(64) } }],
  ])("reports a different %s", (_label, change) => {
    expect(compareInstallReceipts(base, { ...base, ...change })).toHaveLength(1);
  });
});
