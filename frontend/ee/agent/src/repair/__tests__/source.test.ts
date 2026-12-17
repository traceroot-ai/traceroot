import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { packTar, type PackEntry } from "../tar.js";
import { RepairBlocked } from "../blocked.js";
import { readBounded } from "../github-http.js";
import { InstallBlockedError } from "../install.js";
import {
  acquireBaseSource,
  buildSourceTree,
  DEFAULT_SOURCE_LIMITS,
  exportAttributeProblem,
  SourceBlockedError,
  type SourceDeps,
  type SourceRequest,
} from "../source.js";
import {
  baselineCasesPath,
  isRecipePath,
  npmCiArgs,
  parseRecipeConfig,
  RecipeConfigError,
} from "../recipe.js";
import {
  BASE_SHA,
  fixtureFiles,
  githubArchive,
  HEALTHY_MARKER,
  OWNER,
  parseTar,
  RECIPE,
  REPO,
  TOP,
} from "./fixture-repo.js";

const request: SourceRequest = { repository: { owner: OWNER, name: REPO }, baseSha: BASE_SHA };
const TOKEN = "ghs_hostonlytoken0000000000000000000000";

function tree(entries: PackEntry[] = fixtureFiles(), comment = BASE_SHA) {
  return buildSourceTree(parseTar(packTar(entries, { comment })), request);
}

function blocked(fn: () => unknown, reason: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SourceBlockedError);
    expect((error as SourceBlockedError).reason).toBe(reason);
    return error as SourceBlockedError;
  }
  throw new Error(`expected a ${reason} block`);
}

describe("building the sandbox tree from a base archive", () => {
  it("keeps source, drops recipe files and local runs, and leaves no expected value behind", () => {
    const result = tree();
    const paths = result.entries.map((e) => e.path);
    expect(paths).toContain("src/router.mjs");
    expect(paths).toContain("repair/adapter.mjs");
    expect(paths).toContain("package-lock.json");
    expect(paths).toContain(".github/workflows/repair-gate.yml");
    for (const gone of [
      ".traceroot/repair.json",
      RECIPE.harness,
      RECIPE.healthyDataset,
      RECIPE.baseline.run,
      RECIPE.baseline.cases,
      ".traceroot/eval/runs/old.json",
    ]) {
      expect(paths).not.toContain(gone);
      expect(result.stripped).toContain(gone);
    }
    // A candidate searching the uploaded tree for the healthy expected values finds none.
    const packed = packTar(result.entries);
    expect(packed.includes(Buffer.from(HEALTHY_MARKER))).toBe(false);
    expect(result.recipe.entry).toBe("repair/adapter.mjs");
    expect(result.file("evals/healthy.jsonl")?.toString()).toContain(HEALTHY_MARKER);
    expect(result.file("src/binary.dat")?.equals(Buffer.from([0, 1, 0, 0xff, 0]))).toBe(true);
    expect(result.manifest.count).toBe(result.entries.filter((e) => e.type !== "directory").length);
  });

  it("keeps a /proc/self/environ link as a link with its target unchanged", () => {
    const entries = [
      ...fixtureFiles(),
      { path: `${TOP}/src/env`, type: "symlink" as const, linkpath: "/proc/self/environ" },
    ];
    const link = tree(entries).entries.find((e) => e.path === "src/env")!;
    expect(link).toEqual({ path: "src/env", type: "symlink", linkpath: "/proc/self/environ" });
    expect(link).not.toHaveProperty("data");
  });

  it.each([
    ["a .. segment", `${TOP}/src/../../etc/passwd`],
    ["a leading ..", `../${TOP}/x`],
    ["an absolute path", `/etc/passwd`],
    ["a path outside the archive folder", `other-folder/x`],
    ["a . segment", `${TOP}/./x`],
  ])("refuses %s", (_label, path) => {
    blocked(
      () => tree([...fixtureFiles(), { path, type: "file", data: Buffer.from("x") }]),
      "unsafe_entry",
    );
  });

  /** Append raw headers (as another tar writer would make them) before the archive's end blocks. */
  function withRawEntries(headers: Array<{ path: string; typeflag: string }>): Buffer {
    const packed = packTar(fixtureFiles(), { comment: BASE_SHA });
    const body = packed.subarray(0, packed.length - 1024);
    const blocks = headers.map(({ path, typeflag }) => {
      const block = Buffer.alloc(512);
      block.write(path, 0, 100, "latin1");
      block.write("0000644\0", 100, "latin1");
      block.write("00000000000\0", 124, "latin1");
      block.write(typeflag, 156, "latin1");
      block.write("ustar\u000000", 257, "latin1");
      block.fill(0x20, 148, 156);
      let sum = 0;
      for (const byte of block) sum += byte;
      block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
      return block;
    });
    return Buffer.concat([body, ...blocks, Buffer.alloc(1024)]);
  }

  it.each([
    ["a character device", "3"],
    ["a block device", "4"],
    ["a FIFO", "6"],
  ])("refuses %s", (_label, typeflag) => {
    const error = blocked(
      () =>
        buildSourceTree(parseTar(withRawEntries([{ path: `${TOP}/src/dev`, typeflag }])), request),
      "unsafe_entry",
    );
    expect(error.message).toMatch(new RegExp(`type ${typeflag}\\)`));
  });

  it("refuses a path over 1,024 bytes with the default limits", () => {
    const longest = `${TOP}/src/${"x".repeat(1024 - "src/".length)}`;
    const ok = tree([...fixtureFiles(), { path: longest, type: "file", data: Buffer.from("x") }]);
    expect(ok.entries.some((e) => Buffer.byteLength(e.path) === 1024)).toBe(true);
    const error = blocked(
      () =>
        tree([...fixtureFiles(), { path: `${longest}y`, type: "file", data: Buffer.from("x") }]),
      "unsafe_entry",
    );
    expect(error.message).toMatch(/too long/);
  });

  it("refuses a hard link", () => {
    blocked(
      () =>
        tree([
          ...fixtureFiles(),
          { path: `${TOP}/src/h`, type: "hardlink", linkpath: `${TOP}/src/router.mjs` },
        ]),
      "unsafe_entry",
    );
  });

  it("refuses an entry that goes through a link, in either order", () => {
    const link = { path: `${TOP}/src/up`, type: "symlink" as const, linkpath: "/etc" };
    const through = { path: `${TOP}/src/up/passwd`, type: "file" as const, data: Buffer.from("x") };
    blocked(() => tree([...fixtureFiles(), link, through]), "unsafe_entry");
    blocked(() => tree([...fixtureFiles(), through, link]), "unsafe_entry");
  });

  it("allows a path whose name only starts like a link's", () => {
    const link = { path: `${TOP}/src/up`, type: "symlink" as const, linkpath: "/etc" };
    const beside = ["src/up-date.mjs", "src/up.mjs", "src/up2/a.mjs"].map((path) => ({
      path: `${TOP}/${path}`,
      type: "file" as const,
      data: Buffer.from("x"),
    }));
    expect(tree([...fixtureFiles(), link, ...beside]).entries.map((e) => e.path)).toEqual(
      expect.arrayContaining(["src/up", "src/up-date.mjs", "src/up.mjs", "src/up2/a.mjs"]),
    );
  });

  // One event loop serves every attempt and chat. Comparing each path with each
  // link, or looking up each of its folders, takes about 20 seconds here.
  it.each([
    [
      "60,000 links",
      () =>
        Array.from({ length: 60_000 }, (_, i) => ({
          path: `${TOP}/links/l${i}`,
          type: "symlink" as const,
          linkpath: "x",
        })),
    ],
    [
      "a link and 20,000 files 500 folders deep",
      () => [
        { path: `${TOP}/a-link`, type: "symlink" as const, linkpath: "x" },
        ...Array.from({ length: 20_000 }, (_, i) => ({
          path: `${TOP}/${i}/${"a/".repeat(498)}f`,
          type: "file" as const,
          data: Buffer.alloc(0),
        })),
      ],
    ],
  ])(
    "checks %s for paths through links without stalling",
    (_label, entries) => {
      const all: PackEntry[] = [...fixtureFiles(), ...entries()];
      const parsed = {
        entries: all.map((e) => ({ ...e, typeflag: "", mode: 0o644 })),
        globalHeaders: { comment: BASE_SHA },
      };
      const started = performance.now();
      expect(buildSourceTree(parsed, request).manifest.count).toBeGreaterThan(20_000);
      expect(performance.now() - started).toBeLessThan(10_000);
    },
    60_000,
  );

  it("refuses a duplicate path", () => {
    const dup = { path: `${TOP}/src/router.mjs`, type: "file" as const, data: Buffer.from("x") };
    blocked(() => tree([...fixtureFiles(), dup]), "unsafe_entry");
  });

  it.each([
    ["export-ignore on a path", "tests/** export-ignore\n"],
    ["export-subst on a path", "src/version.js export-subst\n"],
    ["export-subst with a value", "*.js text export-subst=1\n"],
    ["export-ignore inside a macro", "[attr]noexport export-ignore\n"],
  ])("blocks a base whose .gitattributes sets %s", (_label, text) => {
    const error = blocked(
      () => tree(fixtureFiles({ "packages/a/.gitattributes": text })),
      "export_attributes",
    );
    expect(error.message).toMatch(/packages\/a\/\.gitattributes/);
  });

  it.each([
    ["ordinary attributes", "*.sh text eol=lf\n*.png binary\n"],
    ["an unset export-ignore", "docs/** -export-ignore\n"],
    ["an unspecified export-subst", "src/** !export-subst\n"],
    ["a comment", "# tests/** export-ignore\n"],
  ])("accepts a .gitattributes with %s", (_label, text) => {
    expect(exportAttributeProblem(text)).toBeNull();
    expect(tree(fixtureFiles({ ".gitattributes": text })).baseSha).toBe(BASE_SHA);
  });

  it("drops .git anywhere in the tree", () => {
    const result = tree([
      ...fixtureFiles(),
      { path: `${TOP}/.git/config`, type: "file", data: Buffer.from("[credential]") },
      { path: `${TOP}/vendor/lib/.git`, type: "file", data: Buffer.from("gitdir: x") },
    ]);
    expect(result.entries.some((e) => e.path.split("/").includes(".git"))).toBe(false);
  });

  it("blocks a base whose commit is not the pinned one", () => {
    blocked(() => tree(fixtureFiles(), "f".repeat(40)), "wrong_base");
    blocked(() => buildSourceTree(parseTar(packTar(fixtureFiles())), request), "wrong_base");
  });

  it("blocks an archive of another repository", () => {
    const other = fixtureFiles().map((e) => ({
      ...e,
      path: e.path.replace(TOP, "evil-agent-app-0123456"),
    }));
    blocked(() => tree(other), "wrong_repository");
  });

  it("blocks an archive folder that names another commit", () => {
    const other = fixtureFiles().map((e) => ({
      ...e,
      path: e.path.replace(TOP, `${OWNER}-${REPO}-fffffff`),
    }));
    blocked(() => tree(other), "wrong_base");
  });

  it("blocks a missing or invalid recipe, and recipe files that are links", () => {
    blocked(() => tree(fixtureFiles({ ".traceroot/repair.json": null })), "recipe_invalid");
    blocked(
      () =>
        tree(fixtureFiles({ ".traceroot/repair.json": JSON.stringify({ ...RECIPE, extra: 1 }) })),
      "recipe_invalid",
    );
    blocked(() => tree(fixtureFiles({ "evals/healthy.jsonl": null })), "recipe_invalid");
    // A dataset that is a link would leave its real content in the tree.
    const linked = [
      ...fixtureFiles({ "evals/healthy.jsonl": null }),
      {
        path: `${TOP}/evals/healthy.jsonl`,
        type: "symlink" as const,
        linkpath: "../src/data.jsonl",
      },
    ];
    blocked(() => tree(linked), "unsafe_entry");
  });

  it("reads a real git archive, global header included", () => {
    const root = mkdtempSync(join(tmpdir(), "repair-git-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo);
      for (const entry of fixtureFiles()) {
        const rel = entry.path.slice(TOP.length + 1);
        if (!rel) continue;
        if (entry.type === "directory") mkdirSync(join(repo, rel), { recursive: true });
        else writeFileSync(join(repo, rel), entry.data!);
      }
      symlinkSync("/proc/self/environ", join(repo, "src", "env"));
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repo, env }).toString().trim();
      git("init", "-q");
      git("add", "-A");
      git("commit", "-q", "-m", "fixture");
      const sha = git("rev-parse", "HEAD");
      const prefix = `${OWNER}-${REPO}-${sha.slice(0, 7)}/`;
      const archive = execFileSync("git", ["archive", "--format=tar", `--prefix=${prefix}`, sha], {
        cwd: repo,
        env,
      });
      const result = buildSourceTree(parseTar(archive), { ...request, baseSha: sha });
      expect(result.entries.find((e) => e.path === "src/env")).toEqual({
        path: "src/env",
        type: "symlink",
        linkpath: "/proc/self/environ",
      });
      expect(result.entries.some((e) => e.path === RECIPE.healthyDataset)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("downloading the base from GitHub", () => {
  function deps(
    responses: Record<string, () => Response>,
  ): SourceDeps & { calls: [string, RequestInit][] } {
    const calls: [string, RequestInit][] = [];
    return {
      calls,
      token: vi.fn(async () => TOKEN),
      fetch: (async (url: string, init: RequestInit) => {
        calls.push([url, init]);
        const make = responses[url];
        return make ? make() : new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    };
  }
  const tarballUrl = `https://api.github.com/repos/${OWNER}/${REPO}/tarball/${BASE_SHA}`;

  it("fetches the pinned commit with the host token and builds the tree", async () => {
    const d = deps({ [tarballUrl]: () => new Response(new Uint8Array(githubArchive())) });
    const result = await acquireBaseSource(request, d);
    expect(result.baseSha).toBe(BASE_SHA);
    const [url, init] = d.calls[0];
    expect(url).toBe(tarballUrl);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    // The token is a host credential: it is in no file that goes to the sandbox.
    expect(packTar(result.entries).includes(Buffer.from(TOKEN))).toBe(false);
  });

  it("checks the pinned repository id before downloading", async () => {
    const repoUrl = `https://api.github.com/repos/${OWNER}/${REPO}`;
    const ok = deps({
      [repoUrl]: () => Response.json({ id: 42 }),
      [tarballUrl]: () => new Response(new Uint8Array(githubArchive())),
    });
    await expect(
      acquireBaseSource({ ...request, repository: { owner: OWNER, name: REPO, id: 42 } }, ok),
    ).resolves.toBeTruthy();
    const moved = deps({ [repoUrl]: () => Response.json({ id: 7 }) });
    await expect(
      acquireBaseSource({ ...request, repository: { owner: OWNER, name: REPO, id: 42 } }, moved),
    ).rejects.toMatchObject({ reason: "wrong_repository" });
    expect(moved.calls.map(([u]) => u)).toEqual([repoUrl]);
  });

  it("blocks on a failed download, an oversized archive and a gzip bomb", async () => {
    await expect(acquireBaseSource(request, deps({}))).rejects.toMatchObject({
      reason: "fetch_failed",
    });
    const big = deps({ [tarballUrl]: () => new Response(new Uint8Array(4096).fill(1)) });
    await expect(
      acquireBaseSource(request, big, {
        maxArchiveBytes: 1024,
        maxExpandedBytes: 1 << 20,
        maxEntries: 100,
        maxPathBytes: 1024,
      }),
    ).rejects.toMatchObject({ reason: "too_large" });
    const bomb = deps({
      [tarballUrl]: () => new Response(new Uint8Array(gzipSync(Buffer.alloc(8 << 20)))),
    });
    await expect(
      acquireBaseSource(request, bomb, {
        maxArchiveBytes: 1 << 20,
        maxExpandedBytes: 1 << 20,
        maxEntries: 100,
        maxPathBytes: 1024,
      }),
    ).rejects.toMatchObject({ reason: "too_large" });
  });

  it("refuses an archive with more entries than the limit, which defaults to 100,000", async () => {
    expect(DEFAULT_SOURCE_LIMITS.maxEntries).toBe(100_000);
    expect(DEFAULT_SOURCE_LIMITS.maxPathBytes).toBe(1024);
    const count = fixtureFiles().length;
    const d = deps({ [tarballUrl]: () => new Response(new Uint8Array(githubArchive())) });
    const within = (maxEntries: number) =>
      acquireBaseSource(request, d, { ...DEFAULT_SOURCE_LIMITS, maxEntries });
    await expect(within(count - 1)).rejects.toMatchObject({
      reason: "unsafe_entry",
      message: expect.stringMatching(/more than \d+ entries/),
    });
    await expect(within(count)).resolves.toMatchObject({ baseSha: BASE_SHA });
  });

  it.each([
    ["is not gzip", Buffer.from("<html>rate limited</html>"), "fetch_failed"],
    ["is cut short", githubArchive().subarray(0, 600), "fetch_failed"],
    ["holds something other than a tar", gzipSync(Buffer.alloc(2048, 0x41)), "unsafe_entry"],
  ])("blocks an archive that %s", async (_label, body, reason) => {
    const d = deps({ [tarballUrl]: () => new Response(new Uint8Array(body)) });
    await expect(acquireBaseSource(request, d)).rejects.toMatchObject({ reason });
  });

  it("blocks as fetch_failed when GitHub cannot be reached or the body breaks off", async () => {
    const d = deps({
      [tarballUrl]: () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(acquireBaseSource(request, d)).rejects.toMatchObject({
      reason: "fetch_failed",
      message: expect.stringContaining("fetch failed"),
    });
    const broken = deps({
      [tarballUrl]: () =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(new Uint8Array(githubArchive().subarray(0, 64)));
              stream.error(new TypeError("terminated"));
            },
          }),
        ),
    });
    await expect(acquireBaseSource(request, broken)).rejects.toMatchObject({
      reason: "fetch_failed",
    });
  });

  it("passes the attempt's signal to the download and ends when it aborts", async () => {
    const controller = new AbortController();
    const d = deps({});
    d.fetch = (async (url: string, init: RequestInit) => {
      d.calls.push([url, init]);
      // The start of an archive that never ends until the signal aborts it.
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new Uint8Array(githubArchive().subarray(0, 64)));
            init.signal?.addEventListener("abort", () => stream.error(init.signal?.reason));
          },
        }),
      );
    }) as unknown as typeof fetch;
    const pending = acquireBaseSource(request, d, DEFAULT_SOURCE_LIMITS, controller.signal);
    await vi.waitFor(() => expect(d.calls).toHaveLength(1));
    controller.abort(new Error("attempt deadline"));
    await expect(pending).rejects.toThrow(/attempt deadline/);
    expect(d.calls[0][1].signal).toBe(controller.signal);
  });

  it("bounds the repository lookup with its own timeout as well as the attempt's signal", async () => {
    const repoUrl = `https://api.github.com/repos/${OWNER}/${REPO}`;
    const controller = new AbortController();
    const d = deps({
      [repoUrl]: () => Response.json({ id: 42 }),
      [tarballUrl]: () => new Response(new Uint8Array(githubArchive())),
    });
    await acquireBaseSource(
      { ...request, repository: { owner: OWNER, name: REPO, id: 42 } },
      d,
      DEFAULT_SOURCE_LIMITS,
      controller.signal,
    );
    const lookupSignal = d.calls[0][1].signal!;
    expect(lookupSignal).not.toBe(controller.signal);
    expect(lookupSignal.aborted).toBe(false);
    controller.abort();
    expect(lookupSignal.aborted).toBe(true);
  });

  it("refuses a malformed base SHA or repository name before any request", async () => {
    const d = deps({});
    await expect(acquireBaseSource({ ...request, baseSha: "main" }, d)).rejects.toMatchObject({
      reason: "wrong_base",
    });
    await expect(
      acquireBaseSource({ ...request, repository: { owner: "../x", name: REPO } }, d),
    ).rejects.toMatchObject({ reason: "wrong_repository" });
    expect(d.calls).toHaveLength(0);
  });
});

describe("recipe config", () => {
  const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

  it("parses the fixture recipe and builds the npm ci arguments", () => {
    const recipe = parseRecipeConfig(bytes(RECIPE));
    expect(npmCiArgs(recipe.install)).toEqual(["ci", "--ignore-scripts"]);
    expect(
      npmCiArgs({ ...recipe.install, lifecycleScripts: "run", flags: ["--legacy-peer-deps"] }),
    ).toEqual(["ci", "--legacy-peer-deps"]);
  });

  it.each([
    ["an unknown field", { ...RECIPE, provider: "openai" }],
    ["a missing field", { ...RECIPE, workflow: undefined }],
    ["another version", { ...RECIPE, version: 2 }],
    ["the repository root as a source root", { ...RECIPE, sourceRoots: ["."] }],
    ["no source roots", { ...RECIPE, sourceRoots: [] }],
    ["the workflows as a source root", { ...RECIPE, sourceRoots: ["src", ".github"] }],
    ["a folder of workflows as a source root", { ...RECIPE, sourceRoots: [".github/workflows"] }],
    ["the recipe's folder as a source root", { ...RECIPE, sourceRoots: [".traceroot"] }],
    ["a source root holding the harness and dataset", { ...RECIPE, sourceRoots: ["evals"] }],
    ["a source root holding the baseline pair", { ...RECIPE, sourceRoots: ["evals/baseline"] }],
    ["the baseline run as a source root", { ...RECIPE, sourceRoots: ["evals/baseline/run.json"] }],
    ["the harness as a source root", { ...RECIPE, sourceRoots: [RECIPE.harness] }],
    ["a source root holding the adapter", { ...RECIPE, sourceRoots: ["repair"] }],
    ["a source root below the adapter's path", { ...RECIPE, sourceRoots: [`${RECIPE.entry}/x`] }],
    ["package.json as a source root", { ...RECIPE, sourceRoots: ["package.json"] }],
    ["the lockfile as a source root", { ...RECIPE, sourceRoots: ["package-lock.json"] }],
    ["node_modules as a source root", { ...RECIPE, sourceRoots: ["node_modules"] }],
    ["node_modules beside the harness", { ...RECIPE, sourceRoots: ["evals/node_modules"] }],
    ["a package in a node_modules", { ...RECIPE, sourceRoots: ["evals/Node_Modules/@scope"] }],
    ["a traversal entry", { ...RECIPE, entry: "../x.mjs" }],
    ["an absolute dataset", { ...RECIPE, healthyDataset: "/data.jsonl" }],
    ["a workflow outside .github/workflows", { ...RECIPE, workflow: "ci.yml" }],
    [
      "a registry flag",
      { ...RECIPE, install: { ...RECIPE.install, flags: ["--registry=https://x"] } },
    ],
    [
      "--ignore-scripts as a flag",
      { ...RECIPE, install: { ...RECIPE.install, flags: ["--ignore-scripts"] } },
    ],
    [
      "an unknown scripts policy",
      { ...RECIPE, install: { ...RECIPE.install, lifecycleScripts: "some" } },
    ],
    ["an unknown install field", { ...RECIPE, install: { ...RECIPE.install, env: {} } }],
    ["an empty check name", { ...RECIPE, requiredCheck: " " }],
  ])("refuses %s", (_label, value) => {
    expect(() => parseRecipeConfig(bytes(value))).toThrow(RecipeConfigError);
  });

  it("allows source roots whose names only start like a fixed path", () => {
    const sourceRoots = [
      "src",
      "evals-lib",
      "repair/lib",
      ".github-tools",
      "package.json.d",
      "src/node_modules-lib",
    ];
    expect(parseRecipeConfig(bytes({ ...RECIPE, sourceRoots })).sourceRoots).toEqual(sourceRoots);
  });

  it.each([
    [
      "a harness path with shell syntax",
      { ...RECIPE, harness: "evals/repair-harness-v1.eval.ts||true" },
    ],
    [
      "a baseline run with a pipe",
      { ...RECIPE, baseline: { run: "evals/run.json|true", cases: "evals/run.cases.jsonl|true" } },
    ],
    ["a dataset with a space", { ...RECIPE, healthyDataset: "evals/healthy set.jsonl" }],
    ["an entry with a dollar sign", { ...RECIPE, entry: "repair/$X.mjs" }],
    ["a path that reads as a flag", { ...RECIPE, healthyDataset: "--gate" }],
    ["a backslash", { ...RECIPE, entry: "repair\\adapter.mjs" }],
    ["a path over 512 characters", { ...RECIPE, entry: `${"a/".repeat(256)}x.mjs` }],
    [
      "a baseline cases file the gate does not read",
      {
        ...RECIPE,
        baseline: { run: "evals/baseline/run.json", cases: "evals/reviewed/cases.jsonl" },
      },
    ],
    [
      "a baseline run that is not a .json file",
      {
        ...RECIPE,
        baseline: { run: "evals/baseline/run.jsonc", cases: "evals/baseline/run.cases.jsonl" },
      },
    ],
    [
      "a baseline run that is a cases file",
      {
        ...RECIPE,
        baseline: { run: "evals/run.cases.json", cases: "evals/run.cases.cases.jsonl" },
      },
    ],
  ])("refuses %s", (_label, value) => {
    expect(() => parseRecipeConfig(bytes(value))).toThrow(RecipeConfigError);
  });

  it("names the cases file the gate reads beside a run", () => {
    expect(baselineCasesPath("evals/baseline/run.json")).toBe("evals/baseline/run.cases.jsonl");
    expect(baselineCasesPath("run.jsonc")).toBeNull();
    expect(baselineCasesPath("run.cases.json")).toBeNull();
    expect(isRecipePath("packages/@acme/lib/src")).toBe(true);
    expect(isRecipePath("evals/c++/run.json")).toBe(true);
    expect(isRecipePath("evals/run;rm.json")).toBe(false);
  });

  it("refuses a deeply nested version without running out of stack", () => {
    const text = `${"[".repeat(30_000)}${"]".repeat(30_000)}`;
    const config = JSON.stringify(RECIPE).replace('"version":1', `"version":${text}`);
    expect(() => parseRecipeConfig(Buffer.from(config))).toThrow(RecipeConfigError);
  });

  it("refuses non-JSON and oversized configs", () => {
    expect(() => parseRecipeConfig(Buffer.from("{"))).toThrow(RecipeConfigError);
    expect(() => parseRecipeConfig(Buffer.alloc(70 * 1024, 0x20))).toThrow(/larger than/);
  });
});

describe("shared error and HTTP basics", () => {
  it("source and install blocks are both repair blocks with a reason", () => {
    const source = new SourceBlockedError("too_large", "x");
    const install = new InstallBlockedError("install_failed", "y");
    expect(source).toBeInstanceOf(RepairBlocked);
    expect(install).toBeInstanceOf(RepairBlocked);
    expect([source.name, source.reason, install.name, install.reason]).toEqual([
      "SourceBlockedError",
      "too_large",
      "InstallBlockedError",
      "install_failed",
    ]);
  });

  it("readBounded cancels the stream past the limit and throws the caller's error", async () => {
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        pulls += 1;
        stream.enqueue(new Uint8Array(400));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readBounded(body, 1000, () => new Error("too big"))).rejects.toThrow("too big");
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(4);
    const small = new Response(Buffer.from("abc")).body!;
    expect((await readBounded(small, 3, () => new Error("x"))).toString()).toBe("abc");
  });

  it("keeps the default caps within the agent's memory", () => {
    expect(DEFAULT_SOURCE_LIMITS.maxArchiveBytes).toBe(64 * 1024 * 1024);
    expect(DEFAULT_SOURCE_LIMITS.maxExpandedBytes).toBe(128 * 1024 * 1024);
  });
});
