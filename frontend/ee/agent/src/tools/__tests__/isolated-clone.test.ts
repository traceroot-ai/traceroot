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
  it("reports cleanup failure without dropping the other cleanup operation", async () => {
    const { cloneInWorker } = await import("../isolated-clone.js");
    const privateWorker = worker();
    const session = worker();
    vi.mocked(privateWorker.destroy).mockRejectedValue(new Error("private cleanup details"));
    await expect(cloneInWorker(session, () => privateWorker, "u", "d", {})).rejects.toThrow(
      "Clone cleanup was not confirmed",
    );
    expect(session.exec).toHaveBeenCalled();
  });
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
