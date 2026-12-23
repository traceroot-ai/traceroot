import type { Executor, ExecOptions } from "./interface.js";

/**
 * Sessions deleted while a run was still in flight. The delete releases the
 * run's parked decisions, which resumes it in a microtask, so the run outlives
 * the session row for as long as it takes to narrate its way out.
 */
const deletedSessions = new Set<string>();

export function markSessionDeleted(sessionId: string): void {
  deletedSessions.add(sessionId);
}

/** Drop the mark once the run has settled and the executor is torn down. */
export function clearSessionDeleted(sessionId: string): void {
  deletedSessions.delete(sessionId);
}

export function isSessionDeleted(sessionId: string): boolean {
  return deletedSessions.has(sessionId);
}

export const DELETED_SESSION_SANDBOX_ERROR =
  "This chat session has been deleted; its sandbox is no longer available.";

export const DESTROYED_SANDBOX_ERROR = "This session's sandbox was shut down before it was ready.";

/**
 * Wrap an executor so a deleted session cannot bring a sandbox back.
 *
 * `init` is the only call that creates a container, and it is called lazily by
 * every sandbox tool. A run resumed by the delete's decision release would
 * otherwise re-init one that the service no longer tracks — leaked for the
 * life of the process. Every other call fails on its own against a sandbox
 * that is gone, so only `init` is fenced.
 */
export function fenceExecutorToSession(executor: Executor, sessionId: string): Executor {
  let initializing: Promise<void> | null = null;
  // Teardown can land while the provider is still creating: Docker and smol
  // have no handle to destroy yet, and the delete route stops waiting after a
  // bound. The sandbox that create returns later is tracked by nothing.
  let destroyed = false;
  const refuseIfGone = () => {
    if (isSessionDeleted(sessionId)) throw new Error(DELETED_SESSION_SANDBOX_ERROR);
    if (destroyed) throw new Error(DESTROYED_SANDBOX_ERROR);
  };
  return {
    init: async () => {
      refuseIfGone();
      if (!initializing) {
        initializing = executor
          .init()
          .then(async () => {
            if (!destroyed && !isSessionDeleted(sessionId)) return;
            // Delete the late sandbox, and fail every tool waiting on it.
            await executor.destroy();
            refuseIfGone();
          })
          .finally(() => {
            // Failed initialization must not poison a later tool's retry.
            initializing = null;
          });
      }
      return initializing;
    },
    exec: (command: string, options?: ExecOptions) => executor.exec(command, options),
    getWorkspacePath: () => executor.getWorkspacePath(),
    writeFile: (path: string, content: string) => executor.writeFile(path, content),
    readFile: (path: string) => executor.readFile(path),
    // Providers publish their handles before workspace setup finishes. A later
    // tool must join init rather than use that partially initialized sandbox.
    isReady: () => initializing === null && executor.isReady(),
    destroy: () => {
      destroyed = true;
      return executor.destroy();
    },
    cloneRepo: (url, path, options) => executor.cloneRepo(url, path, options),
    ...(executor.hasNativeGit ? { hasNativeGit: () => executor.hasNativeGit!() } : {}),
  };
}
