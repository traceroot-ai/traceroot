import { Buffer } from "node:buffer";
import process from "node:process";
import console from "node:console";
import { it } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, symlink, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cloneInWorker, closeCloneWorkers } from "../isolated-clone.js";
import { buildCloneCommand } from "../../executors/git-clone-command.js";

it.skipIf(process.platform !== "linux")(
  "preserves Git identity and isolation through real Linux transfer",
  async () => {
    const run = promisify(execFile);
    const SECRET = "dummy-placement-only";
    const base = await mkdtemp(join(tmpdir(), "proof-"));
    const env = {
      PATH: process.env.PATH,
      HOME: base,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    };
    const git = (...args) => run("git", args, { env, maxBuffer: 200000 });
    const makeExecutor = (root, vars) => ({
      init: async () => {},
      isReady: () => true,
      getWorkspacePath: () => root,
      exec: async (command, options = {}) => {
        try {
          const r = await run("/bin/sh", ["-c", command], {
            env: { ...env, ...vars, ...options.env },
          });
          return { stdout: r.stdout, stderr: r.stderr, code: 0 };
        } catch (e) {
          return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: e.code ?? 1 };
        }
      },
      writeFile: (path, text) => writeFile(path, text),
      readFile: (path) => readFile(path, "utf8"),
      destroy: async () => {},
    });
    try {
      const origin = join(base, "origin");
      await mkdir(origin);
      await git("init", "-b", "main", origin);
      await writeFile(join(origin, "a"), "one");
      await writeFile(join(origin, "run.sh"), "#!/bin/sh\ntrue\n");
      await chmod(join(origin, "run.sh"), 0o755);
      await symlink("a", join(origin, "link"));
      // The repository asks for a filter that the session's own config defines.
      const filtered = join(base, "filter-ran");
      const sessionConfig = join(base, "session-gitconfig");
      await writeFile(join(origin, ".gitattributes"), "a filter=probe\n");
      await writeFile(
        sessionConfig,
        `[filter "probe"]\n\tsmudge = "touch '${filtered}'; cat"\n\tclean = cat\n`,
      );
      await git("-C", origin, "add", ".");
      await git("-C", origin, "commit", "-m", "first");
      const first = (await git("-C", origin, "rev-parse", "HEAD")).stdout.trim();
      await writeFile(join(origin, "a"), "two");
      await git("-C", origin, "commit", "-am", "second");
      const second = (await git("-C", origin, "rev-parse", "HEAD")).stdout.trim();
      await git("-C", origin, "branch", "feature");
      // A commit that no branch contains, as after a squash merge.
      await git("-C", origin, "checkout", "-b", "merged", first);
      await writeFile(join(origin, "a"), "three");
      await git("-C", origin, "commit", "-am", "third");
      const orphan = (await git("-C", origin, "rev-parse", "HEAD")).stdout.trim();
      await git("-C", origin, "checkout", "main");
      await git("-C", origin, "branch", "-D", "merged");
      // GitHub serves any commit by its full SHA.
      await git("-C", origin, "config", "uploadpack.allowAnySHA1InWant", "true");
      const short = first.slice(0, 10);
      const expected = new Map([
        [first, first],
        [short, first],
        [orphan, orphan],
      ]);
      for (const ref of [undefined, "feature", first, short, orphan]) {
        const id = ref ?? "default";
        let archived = "";
        const wr = join(base, "worker-" + id),
          sr = join(base, "session-" + id);
        await mkdir(wr);
        await mkdir(sr);
        const calls = [];
        let destroyed = false;
        const make = (root, isWorker) => ({
          init: async () => {},
          isReady: () => true,
          getWorkspacePath: () => root,
          exec: async (command, options = {}) => {
            if (!isWorker) calls.push([command, options]);
            try {
              const r = await run("/bin/sh", ["-c", command], {
                env: {
                  ...env,
                  ...(isWorker ? {} : { GIT_CONFIG_GLOBAL: sessionConfig }),
                  ...options.env,
                },
                maxBuffer: 2000000,
              });
              if (isWorker && command.startsWith("tar "))
                archived = (await run("tar", ["-tzf", options.env.ARCHIVE])).stdout;
              return { stdout: r.stdout, stderr: r.stderr, code: 0 };
            } catch (e) {
              return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: e.code ?? 1 };
            }
          },
          writeFile: async (path, text) => {
            if (!isWorker) calls.push([path, text]);
            await writeFile(path, text);
          },
          readFile: async (path) => readFile(path, "utf8"),
          cloneRepo: async (url, dest, options) => {
            assert(isWorker);
            assert.equal(options.password, SECRET);
            const clone = buildCloneCommand({ url: "file://" + origin, dest, ref: options.ref });
            await run("/bin/sh", ["-c", clone.command], { env: { ...env, ...clone.env } });
            await git("-C", dest, "config", "remote.origin.url", url);
          },
          destroy: async () => {
            if (isWorker) destroyed = true;
          },
        });
        const session = make(sr, false),
          worker = make(wr, true),
          dest = join(sr, "repo");
        await cloneInWorker(session, () => worker, "https://github.com/acme/repo.git", dest, {
          ref,
          password: SECRET,
        });
        assert(destroyed);
        assert(!JSON.stringify(calls).includes(SECRET));
        assert.equal(
          (await git("-C", dest, "rev-parse", "HEAD")).stdout.trim(),
          expected.get(ref) ?? second,
        );
        // The files are checked out in the session, not sent a second time.
        const names = archived.trim().split("\n");
        assert(names.length > 1);
        await assert.rejects(access(filtered));
        assert(names.every((name) => name.startsWith("repository/.git/")));
        assert.equal(await readFile(join(dest, "run.sh"), "utf8"), "#!/bin/sh\ntrue\n");
        assert.equal((await git("-C", dest, "status", "--porcelain")).stdout, "");
        assert.equal(
          (await git("-C", dest, "config", "remote.origin.url")).stdout.trim(),
          "https://github.com/acme/repo.git",
        );
        assert.equal(
          (await git("-C", dest, "rev-parse", "--is-shallow-repository")).stdout.trim(),
          ref === short ? "false" : "true",
        );
        assert.match((await git("-C", dest, "ls-files", "-s", "run.sh")).stdout, /^100755/);
        assert.match((await git("-C", dest, "ls-files", "-s", "link")).stdout, /^120000/);
        await writeFile(join(dest, "a"), "edited");
        assert.match((await git("-C", dest, "diff")).stdout, /edited/);
        console.log(
          JSON.stringify({
            ref: ref ?? "default",
            identity: true,
            shallow: ref !== short,
            clean: true,
            executable: true,
            symlink: true,
            diff: true,
            secretPlacement: true,
            sessionCalls: calls.length,
          }),
        );
        if (ref === undefined)
          for (const mode of ["silent-empty", "corrupt"]) {
            const bad = make(sr, false);
            bad.writeFile = async (path, text) => {
              const bytes = Buffer.from(text, "base64");
              if (mode === "corrupt") bytes[0] ^= 1;
              await writeFile(path, mode === "silent-empty" ? "" : bytes.toString("base64"));
            };
            const target = join(sr, "bad-" + mode);
            await assert.rejects(
              cloneInWorker(bad, () => make(wr, true), "https://github.com/acme/repo.git", target, {
                password: SECRET,
              }),
              /transfer command failed/,
            );
            await assert.rejects(access(target));
            console.log(mode + ":rejected-before-import");
          }
      }
      // Installing Git in a session can fail. The files must still arrive.
      const bare = join(base, "bare"),
        bareWorker = join(base, "bare-worker"),
        bin = join(base, "bin-without-git");
      for (const dir of [bare, bareWorker, bin]) await mkdir(dir);
      for (const tool of "base64 cut gzip mkdir mv rm sha256sum tar tr wc".split(" "))
        await symlink(
          (await run("/bin/sh", ["-c", `command -v ${tool}`], { env })).stdout.trim(),
          join(bin, tool),
        );
      const withoutGit = makeExecutor(bare, { PATH: bin });
      const worker = makeExecutor(bareWorker, {});
      worker.cloneRepo = async (_url, dest) => {
        await git("clone", "--depth", "1", "file://" + origin, dest);
      };
      assert.notEqual((await withoutGit.exec("command -v git")).code, 0);
      const plain = join(bare, "repo");
      await cloneInWorker(withoutGit, () => worker, "https://github.com/acme/repo.git", plain, {});
      assert.equal(await readFile(join(plain, "a"), "utf8"), "two");
      assert.equal((await git("-C", plain, "rev-parse", "HEAD")).stdout.trim(), second);
      assert.equal((await git("-C", plain, "status", "--porcelain")).stdout, "");
      // Actual Linux argv handling of the selected upload size, with headroom.
      const text = Buffer.alloc(64 * 1024).toString("base64");
      await run("/bin/sh", ["-c", `printf '%s' '${text}' > /dev/null`], { env });
      console.log("Linux87KiBargv:pass");
      await closeCloneWorkers();
      let invoked = false;
      await assert.rejects(
        cloneInWorker(
          {},
          () => {
            invoked = true;
            return {};
          },
          "u",
          "d",
          {},
        ),
      );
      assert(!invoked);
      console.log("shutdownRejectsNewWorker:pass");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
  30_000,
);
