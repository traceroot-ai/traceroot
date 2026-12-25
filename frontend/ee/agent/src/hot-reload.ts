import { createCleanup } from "./cleanup.js";

/**
 * Reload safety for the dev runner.
 *
 * `vite-node --watch` re-executes the entry module in the SAME process on
 * every source edit — it does not fork a new one. Anything the previous
 * execution left bound to the process (the HTTP listener, signal handlers)
 * therefore survives the reload. A listener that is never closed makes the
 * next `serve()` throw `EADDRINUSE`, the reload dies, and the process keeps
 * answering requests from the snapshot it booted with: edits stop reaching
 * anything that talks to the service, silently.
 *
 * The previous execution's state has to outlive the module instance, so it
 * hangs off a `globalThis` slot rather than a module-level binding.
 */

/** The slice of a node/hono server this module needs, so tests can pass a fake. */
export interface ReloadableListener {
  close(callback?: (error?: Error) => void): void;
  /** http.Server only; keep-alive sockets otherwise hold `close` open. */
  closeAllConnections?: () => void;
}

/** The slice of the sandbox registry this module needs to tear every executor down. */
export interface ExecutorPool {
  destroyAll(): Promise<void>;
}

interface HotState {
  listener?: ReloadableListener;
  signalHandlers?: Array<[NodeJS.Signals, () => void]>;
  executors?: ExecutorPool;
  stopLoopConsumer?: () => Promise<void>;
  stopRepairReclaimer?: () => void;
  cleanup?: () => Promise<void>;
  closing?: Promise<void>;
}

const SLOT = "__traceRootAgentHotState";

function hotState(): HotState {
  const carrier = globalThis as typeof globalThis & { [SLOT]?: HotState };
  return (carrier[SLOT] ??= {});
}

/** Hand the live listener to the next execution of this module. */
export function rememberListener(listener: ReloadableListener): void {
  hotState().listener = listener;
}

/**
 * Hand the live executors to the next execution, so a reload tears down the
 * sandbox containers the previous module instance would otherwise orphan.
 */
export function rememberExecutors(executors: ExecutorPool): void {
  hotState().executors = executors;
}

/** Hand the repair reclaimer's stop function to the next execution, so reloads do not stack its timer. */
export function rememberRepairReclaimer(stop: () => void): void {
  hotState().stopRepairReclaimer = stop;
}

/** Retain this module generation's full cleanup, including private workers. */
export function rememberCleanup(cleanup: () => Promise<void>): void {
  hotState().cleanup = cleanup;
}

export function rememberLoopConsumer(stop: () => Promise<void>): void {
  hotState().stopLoopConsumer = stop;
}

/**
 * Tear down what the previous execution left running: its repair reclaimer and
 * sandbox executors, then the listener holding the port, if any.
 *
 * Resolves once the old listener is down. A close that fails is logged loudly
 * rather than swallowed: the alternative is a stale server still bound to the
 * port while the new code believes it is serving.
 */
export function closePreviousListener(): Promise<void> {
  const state = hotState();
  if (state.closing) return state.closing;
  // Capture this generation before awaiting anything. A new listener may be
  // registered while the old generation's cleanup is still settling.
  const { stopRepairReclaimer, stopLoopConsumer, executors, cleanup, listener: previous } = state;
  state.stopRepairReclaimer = undefined;
  stopRepairReclaimer?.();
  state.stopLoopConsumer = undefined;
  state.executors = undefined;
  state.cleanup = undefined;
  state.listener = undefined;
  const closing = Promise.resolve().then(async () => {
    const drain =
      cleanup ??
      createCleanup({
        consumer: () => stopLoopConsumer?.() ?? Promise.resolve(),
        executors: () => executors?.destroyAll() ?? Promise.resolve(),
      });
    await Promise.resolve()
      .then(drain)
      .catch((error: unknown) => {
        console.error("[Agent] Failed to destroy the previous execution's executors:", error);
      });
    if (!previous) return;
    await new Promise<void>((resolve) => {
      previous.closeAllConnections?.();
      previous.close((error) => {
        if (error) {
          console.error(
            "[Agent] Failed to close the previous listener — this process may still be serving stale code on the old port:",
            error,
          );
        }
        resolve();
      });
    });
  });
  state.closing = closing;
  void closing
    .finally(() => {
      if (state.closing === closing) state.closing = undefined;
    })
    .catch(() => {});
  return closing;
}

/**
 * Register process signal handlers, replacing the ones a previous execution
 * left behind. Re-running the module would otherwise stack a new handler per
 * reload, so one Ctrl-C would fan out to every generation's shutdown.
 */
export function registerSignalHandlers(
  signals: readonly NodeJS.Signals[],
  onSignal: (signal: NodeJS.Signals) => void,
): void {
  const state = hotState();
  for (const [signal, handler] of state.signalHandlers ?? []) {
    process.off(signal, handler);
  }
  const handlers = signals.map((signal): [NodeJS.Signals, () => void] => [
    signal,
    () => onSignal(signal),
  ]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  state.signalHandlers = handlers;
}
