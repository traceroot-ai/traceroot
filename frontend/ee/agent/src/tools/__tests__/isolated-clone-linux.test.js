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
    try {
      const origin = join(base, "origin");
      await mkdir(origin);
      await git("init", "-b", "main", origin);
      await writeFile(join(origin, "a"), "one");
      await writeFile(join(origin, "run.sh"), "#!/bin/sh\ntrue\n");
      await chmod(join(origin, "run.sh"), 0o755);
      await symlink("a", join(origin, "link"));
      await git("-C", origin, "add", ".");
      await git("-C", origin, "commit", "-m", "first");
      const first = (await git("-C", origin, "rev-parse", "HEAD")).stdout.trim();
      await writeFile(join(origin, "a"), "two");
      await git("-C", origin, "commit", "-am", "second");
      const second = (await git("-C", origin, "rev-parse", "HEAD")).stdout.trim();
      await git("-C", origin, "branch", "feature");
      for (const ref of [undefined, "feature", first]) {
        const id = String(ref ?? "default").slice(0, 10);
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
                env: { ...env, ...options.env },
                maxBuffer: 2000000,
              });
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
            let args = ["clone", "--no-hardlinks"];
            if (!options.ref || !/^[0-9a-f]{7,40}$/.test(options.ref)) {
              args.push("--depth", "1");
              if (options.ref) args.push("--branch", options.ref);
            }
            await git(...args, "--", "file://" + origin, dest);
            if (options.ref && /^[0-9a-f]{7,40}$/.test(options.ref))
              await git("-C", dest, "checkout", options.ref);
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
          ref === first ? first : second,
        );
        assert.equal((await git("-C", dest, "status", "--porcelain")).stdout, "");
        assert.equal(
          (await git("-C", dest, "config", "remote.origin.url")).stdout.trim(),
          "https://github.com/acme/repo.git",
        );
        assert.equal(
          (await git("-C", dest, "rev-parse", "--is-shallow-repository")).stdout.trim(),
          ref === first ? "false" : "true",
        );
        assert.match((await git("-C", dest, "ls-files", "-s", "run.sh")).stdout, /^100755/);
        assert.match((await git("-C", dest, "ls-files", "-s", "link")).stdout, /^120000/);
        await writeFile(join(dest, "a"), "edited");
        assert.match((await git("-C", dest, "diff")).stdout, /edited/);
        console.log(
          JSON.stringify({
            ref: ref ?? "default",
            identity: true,
            shallow: ref !== first,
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
