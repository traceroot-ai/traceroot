import { describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { packTar, type PackEntry } from "../clone-tar.js";
import { validateCloneArchive } from "../isolated-clone.js";
import type { Executor } from "../../executors/interface.js";

const dirs: PackEntry[] = [
  { path: "repository", type: "directory" },
  { path: "repository/.git", type: "directory" },
];
const archive = (extra: PackEntry[] = []) => gzipSync(packTar([...dirs, ...extra]));
const worker = () =>
  ({
    init: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
    getWorkspacePath: () => "/workspace",
    exec: vi.fn(async () => ({ stdout: "", stderr: "", code: 0 })),
    cloneRepo: vi.fn(async () => {
      throw new Error("clone refused");
    }),
  }) as unknown as Executor;

describe("clone archive boundary", () => {
  it("supports cancellation while validating or compressing an archive", async () => {
    await expect(validateCloneArchive(archive(), AbortSignal.abort())).rejects.toThrow();
    const controller = new AbortController();
    const result = validateCloneArchive(
      archive([
        { path: "repository/large", type: "file", data: Buffer.alloc(8 * 1024 * 1024, 42) },
      ]),
      controller.signal,
    );
    const rejected = expect(result).rejects.toThrow();
    setImmediate(() => controller.abort());
    await rejected;
  });
  it("preserves Git metadata, executable files and inert symbolic links", async () => {
    await expect(
      validateCloneArchive(
        archive([
          {
            path: "repository/.git/HEAD",
            type: "file",
            data: Buffer.from("ref: refs/heads/main\n"),
          },
          { path: "repository/run", type: "file", executable: true, data: Buffer.from("exit 0") },
          { path: "repository/link", type: "symlink", linkpath: "/etc/passwd" },
        ]),
      ),
    ).resolves.toBeInstanceOf(Buffer);
  });
  it.each(["/absolute", "repository/../outside", "elsewhere/file", "repository/./file"])(
    "rejects unsafe path %s",
    async (path) => {
      await expect(
        validateCloneArchive(archive([{ path, type: "file", data: Buffer.from("x") }])),
      ).rejects.toThrow(/Unsafe/);
    },
  );
  it.each([false, true])(
    "refuses paths through a symbolic link in either order: %s",
    async (reverse) => {
      const entries: PackEntry[] = [
        { path: "repository/link", type: "symlink", linkpath: "/tmp" },
        { path: "repository/link/file", type: "file", data: Buffer.from("x") },
      ];
      await expect(
        validateCloneArchive(archive(reverse ? entries.reverse() : entries)),
      ).rejects.toThrow(/link/);
    },
  );
  it("bounds long PAX paths and ancestor depth before walking parents", async () => {
    await expect(
      validateCloneArchive(
        archive([{ path: "repository/" + "x".repeat(1025), type: "file", data: Buffer.from("x") }]),
      ),
    ).rejects.toThrow(/1024 bytes/);
    await expect(
      validateCloneArchive(
        archive([
          { path: "repository/" + "a/".repeat(128) + "x", type: "file", data: Buffer.from("x") },
        ]),
      ),
    ).rejects.toThrow(/128 components/);
  });
  it("refuses hard links, duplicate entries and missing Git metadata", async () => {
    await expect(
      validateCloneArchive(
        archive([{ path: "repository/hard", type: "hardlink", linkpath: "repository/.git/HEAD" }]),
      ),
    ).rejects.toThrow(/entry/);
    await expect(
      validateCloneArchive(archive([{ path: "repository", type: "directory" }])),
    ).rejects.toThrow(/entry/);
    await expect(validateCloneArchive(gzipSync(packTar([])))).rejects.toThrow(/Git directory/);
  });
  it("rejects compressed data beyond the transfer limit and broken gzip", async () => {
    await expect(validateCloneArchive(Buffer.alloc(32 * 1024 * 1024 + 1))).rejects.toThrow(
      /32 MiB/,
    );
    await expect(validateCloneArchive(Buffer.from("invalid"))).rejects.toThrow();
  });
});

describe("private clone worker ownership", () => {
  it("refuses reuse of the session executor", async () => {
    const { cloneInWorker } = await import("../isolated-clone.js");
    const session = worker();
    await expect(cloneInWorker(session, () => session, "u", "d", {})).rejects.toThrow(/isolated/);
    expect(session.init).not.toHaveBeenCalled();
  });
  it("never allocates a worker for an already cancelled request", async () => {
    const { cloneInWorker } = await import("../isolated-clone.js");
    const create = vi.fn(worker);
    await expect(
      cloneInWorker(worker(), create, "u", "d", {}, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
  it("attempts worker and session cleanup after synchronous initialization failure", async () => {
    const { cloneInWorker } = await import("../isolated-clone.js");
    const privateWorker = worker();
    const session = worker();
    vi.mocked(privateWorker.init).mockImplementation(() => {
      throw new Error("init refused");
    });
    await expect(cloneInWorker(session, () => privateWorker, "u", "d", {})).rejects.toThrow(
      /init refused/,
    );
    expect(privateWorker.destroy).toHaveBeenCalled();
    expect(session.exec).toHaveBeenCalledWith(expect.stringContaining("rm -rf"), expect.anything());
  });
  it("preserves the primary clone failure when cleanup also fails", async () => {
    const { cloneInWorker } = await import("../isolated-clone.js");
    const privateWorker = worker();
    const session = worker();
    vi.mocked(privateWorker.destroy).mockRejectedValue(new Error("private cleanup details"));
    await expect(cloneInWorker(session, () => privateWorker, "u", "d", {})).rejects.toThrow(
      "clone refused",
    );
    expect(session.exec).toHaveBeenCalled();
  });
  it.each(["worker", "staging"])(
    "reports %s cleanup as a warning after publication",
    async (which) => {
      const { cloneInWorker } = await import("../isolated-clone.js");
      const privateWorker = worker();
      const session = worker();
      const source = archive();
      vi.mocked(privateWorker.cloneRepo).mockResolvedValue(undefined);
      vi.mocked(privateWorker.exec).mockImplementation(async (command) => ({
        stdout: command.startsWith("du ")
          ? "1"
          : command.startsWith("wc ")
            ? String(source.length)
            : "",
        stderr: "",
        code: 0,
      }));
      privateWorker.readFile = vi.fn(async () => source.toString("base64"));
      session.writeFile = vi.fn(async () => {});
      let published = false;
      vi.mocked(session.exec).mockImplementation(async (command) => {
        if (command.includes("&& mv ")) published = true;
        return {
          stdout: "",
          stderr: "",
          code: which === "staging" && command.startsWith("rm ") ? 1 : 0,
        };
      });
      if (which === "worker")
        vi.mocked(privateWorker.destroy).mockRejectedValue(new Error("cleanup details"));
      const result = await cloneInWorker(session, () => privateWorker, "u", "d", {});
      expect(published).toBe(true);
      expect(result).toEqual({ cleanupWarning: "Clone cleanup was not confirmed" });
      expect(privateWorker.destroy).toHaveBeenCalled();
      expect(session.exec).toHaveBeenCalledWith(
        expect.stringContaining("rm -rf"),
        expect.anything(),
      );
    },
  );
  it("reclaims late initialization after cancellation", async () => {
    const { cloneInWorker } = await import("../isolated-clone.js");
    const privateWorker = worker();
    let finish!: () => void;
    vi.mocked(privateWorker.init).mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const controller = new AbortController();
    const operation = cloneInWorker(worker(), () => privateWorker, "u", "d", {}, controller.signal);
    const rejected = expect(operation).rejects.toThrow();
    await vi.waitFor(() => expect(privateWorker.init).toHaveBeenCalled());
    controller.abort();
    await rejected;
    finish();
    await vi.waitFor(() => expect(privateWorker.destroy).toHaveBeenCalledTimes(2));
  });
  it("aborts active work at shutdown and rejects future workers", async () => {
    const { cloneInWorker, closeCloneWorkers } = await import("../isolated-clone.js");
    const privateWorker = worker();
    vi.mocked(privateWorker.cloneRepo).mockReturnValue(new Promise(() => {}));
    const operation = cloneInWorker(worker(), () => privateWorker, "u", "d", {});
    const rejected = expect(operation).rejects.toThrow(/shutting down/);
    await vi.waitFor(() => expect(privateWorker.cloneRepo).toHaveBeenCalled());
    await closeCloneWorkers();
    await rejected;
    const create = vi.fn(worker);
    await expect(cloneInWorker(worker(), create, "u", "d", {})).rejects.toThrow(/shutting down/);
    expect(create).not.toHaveBeenCalled();
    expect(privateWorker.destroy).toHaveBeenCalled();
  });
});
