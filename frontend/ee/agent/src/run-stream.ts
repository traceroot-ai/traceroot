import type { Agent } from "@earendil-works/pi-agent-core";
import { runAgent, type AgentEventHandler } from "./agent.js";
import { clearSessionDeleted } from "./executors/deleted-session-fence.js";
import {
  AGENT_SHUTDOWN_SKIP_REASON,
  CLIENT_DISCONNECTED_SKIP_REASON,
  pendingDecisions,
  RUN_ENDED_SKIP_REASON,
  RUN_ERROR_SKIP_REASON,
  type PendingDecisions,
} from "./pending-decisions.js";
import { StreamPersister } from "./stream-persister.js";
import { UsageAccumulator } from "./usage-accumulator.js";
import {
  stampTraceStatus,
  type SessionManager,
  type TokenUsageData,
  type TurnAttribution,
} from "./session.js";
import { withAgentTrace, currentToolSpanIds, type AgentTraceMeta } from "./self-trace.js";
import { publicErrorMessage } from "@traceroot/core/public-error";
import { endedWithoutReason, NO_REASON_ERROR, sanitizeEventErrors } from "./forwarded-errors.js";

/**
 * The slice of hono's SSEStreamingApi the run needs — kept structural so
 * tests can drive the stream lifecycle without a real HTTP response.
 */
export interface AgentRunStream {
  writeSSE(message: { data: string; event?: string }): Promise<unknown> | unknown;
  write(input: string): Promise<unknown> | unknown;
  onAbort(callback: () => void | Promise<void>): void;
}

export interface RunStreamOptions {
  agent: Agent;
  message: string;
  sessionId: string;
  /** The requesting user who can answer confirmation cards (empty when unattended). */
  channelUserId: string;
  isByok: boolean;
  sessionManager: Pick<SessionManager, "appendMessage">;
  /**
   * Who and what this turn is, stamped on every row the run persists (the
   * assistant segments and the tool steps) — computed once by the route, so a
   * turn reads as one attributed unit.
   */
  attribution: TurnAttribution;
  /**
   * The turn's self-trace: when set, the run is wrapped in withAgentTrace
   * (root span, deterministic trace id, tool steps stamped with their span
   * ids) and the stream ends with a `trace` frame carrying the outcome.
   * Absent, the run is not traced and persists exactly what it always did.
   */
  trace?: AgentTraceMeta;
  /** Decision registry override for tests; defaults to the service singleton. */
  decisions?: PendingDecisions;
}

export interface RunStreamResult {
  error: string | null;
  usage?: TokenUsageData;
}

export { NO_REASON_ERROR };

/** Sessions with a run in flight — one prompt per session at a time. */
const activeRuns = new Set<string>();

/**
 * Claimed sessions the shutdown drain aborted. pi's abort() only reaches a
 * prompt already under way, so a run claimed but not yet started reads this
 * instead and ends at once rather than starting a turn the exit will cut off.
 */
const drainedRuns = new Set<string>();

/** False once shutdown begins: no new turn may start from then on. */
let acceptingRuns = true;

export function setAcceptingRuns(accepting: boolean): void {
  acceptingRuns = accepting;
}

export function isAcceptingRuns(): boolean {
  return acceptingRuns;
}

/**
 * Claim a session for a run; false when one is already in flight. The route
 * claims BEFORE persisting the user row or touching the cached agent, and
 * runAgentStream releases the claim when the run settles: a rival prompt on
 * a parked session would otherwise register a last-wins channel and, when
 * pi rejects the overlapping prompt, release the first run's healthy
 * proposal on its error path.
 */
export function claimRun(sessionId: string): boolean {
  if (activeRuns.has(sessionId)) return false;
  activeRuns.add(sessionId);
  return true;
}

export function releaseRun(sessionId: string): void {
  activeRuns.delete(sessionId);
  drainedRuns.delete(sessionId);
  // The run is over, so the fence it was raised against has nothing left to
  // stop. Dropping it here — not in the delete route — is what bounds it: a
  // run that outlived the route's wait still releases its own mark.
  clearSessionDeleted(sessionId);
  const waiters = runSettledWaiters.get(sessionId);
  if (waiters === undefined) return;
  runSettledWaiters.delete(sessionId);
  for (const wake of waiters) wake();
}

/** Callbacks waiting on a session's run to settle, woken by releaseRun. */
const runSettledWaiters = new Map<string, Set<() => void>>();

/**
 * Resolve once no run is in flight for this session — immediately when none
 * is. Session teardown waits on this before destroying the executor: a run
 * resumed by the teardown's own decision release is still executing tools,
 * and tearing its sandbox down underneath it leaves the sandbox it re-creates
 * untracked.
 */
/** How long a delete waits for a run to settle before tearing down anyway. */
export const RUN_SETTLE_TIMEOUT_MS = 10_000;

export function waitForRunToSettle(
  sessionId: string,
  timeoutMs: number = RUN_SETTLE_TIMEOUT_MS,
): Promise<boolean> {
  if (!activeRuns.has(sessionId)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const waiters = runSettledWaiters.get(sessionId) ?? new Set<() => void>();
    runSettledWaiters.set(sessionId, waiters);
    // Bounded on purpose: the session row is already gone by the time anyone
    // waits here, so a run that never settles must not hang the request. The
    // wait buys the executor teardown a quiet moment, it does not guarantee one.
    const finish = (settled: boolean) => {
      clearTimeout(timer);
      waiters.delete(wake);
      // A timeout leaves nobody waiting, and releaseRun may never come for
      // this session — drop the empty set rather than keep it for the life
      // of the process.
      if (waiters.size === 0) runSettledWaiters.delete(sessionId);
      resolve(settled);
    };
    const wake = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    waiters.add(wake);
  });
}

/**
 * Abort every in-flight run and wait for them to settle, so each one reaches
 * persister.finish and writes its usage row before the process exits — a
 * turn cut off by exit never bills its tokens. The waits run concurrently,
 * so the whole drain shares one timeoutMs window. False when any timed out.
 */
export async function drainActiveRuns(
  abort: (sessionId: string) => void,
  timeoutMs: number = RUN_SETTLE_TIMEOUT_MS,
  decisions: PendingDecisions = pendingDecisions,
): Promise<boolean> {
  const sessionIds = [...activeRuns];
  if (sessionIds.length === 0) return true;
  for (const sessionId of sessionIds) {
    drainedRuns.add(sessionId);
    // One session failing to abort must not leave the rest running, nor skip
    // its own release: a parked call can never be decided now.
    try {
      abort(sessionId);
    } catch (error) {
      console.error(`[Agent] Failed to abort run for session ${sessionId}:`, error);
    }
    try {
      decisions.releaseSession(sessionId, AGENT_SHUTDOWN_SKIP_REASON);
      // Without a channel, a confirm-class call proposed after this release
      // fails closed at once instead of parking past the drain's deadline.
      const channel = decisions.channelFor(sessionId);
      if (channel) decisions.unregisterChannel(sessionId, channel);
    } catch (error) {
      console.error(`[Agent] Failed to release decisions for session ${sessionId}:`, error);
    }
  }
  const settled = await Promise.all(sessionIds.map((id) => waitForRunToSettle(id, timeoutMs)));
  return settled.every(Boolean);
}

/**
 * Run one agent prompt into an SSE stream: forward events, persist the run,
 * and host the confirmation channel that lets the write-policy hook park
 * confirm-class tool calls on this stream. Releases the caller's run claim
 * (see claimRun) once the run settles.
 *
 * The parking release paths owned here: a run error, run completion, and a
 * client disconnect (stream abort) each resolve any still-parked decisions
 * as skip, so the turn can finish narrating instead of hanging forever.
 *
 * Resolves with how the run ended, for a caller with no stream reader (the
 * Loop run route): the sanitised error (the run's own, thrown or caught by the
 * SDK's run loop, else a model call that ended with stopReason "error"), and
 * the turn's token usage as persisted.
 */
export async function runAgentStream(
  stream: AgentRunStream,
  options: RunStreamOptions,
): Promise<RunStreamResult> {
  const { agent, message, sessionId, decisions = pendingDecisions } = options;

  const append = (
    role: string,
    content: string,
    metadata?: Record<string, unknown>,
    tokenUsage?: TokenUsageData,
  ) =>
    options.sessionManager.appendMessage(role, content, options.attribution, metadata, tokenUsage);
  // Accumulates token usage across all message_end events (tool-use loops)
  const usageAccumulator = new UsageAccumulator();
  let loggedFirstUpdate = false;
  let modelError: string | null = null;
  // A failure the agent SDK caught inside its run loop (see agent_end below).
  let loopFailure: Error | undefined;
  let usage: TokenUsageData | undefined;

  // The write-policy hook parks confirm-class calls against this channel:
  // pending cards ride the same SSE stream as the run's other events, and
  // keepalive comments stop intermediaries from idle-closing it while the
  // agent silently waits on the user.
  const channel = {
    userId: options.channelUserId,
    emit: (event: { type: string }) =>
      void stream.writeSSE({ event: event.type, data: JSON.stringify(event) }),
    keepalive: () => void stream.write(`: parked, awaiting a decision\n\n`),
  };
  decisions.registerChannel(sessionId, channel);
  stream.onAbort(() => {
    decisions.releaseSession(sessionId, CLIENT_DISCONNECTED_SKIP_REASON);
    // The turn keeps running after the client is gone: with the channel torn
    // down, a confirm-class call proposed later fails closed at once instead
    // of parking against the dead stream until the decision timeout.
    decisions.unregisterChannel(sessionId, channel);
  });

  // Runs the agent and resolves with the persister that mirrored the run into
  // AIMessage rows (text segments, tool steps) so reloaded history matches
  // what the live stream rendered, plus the error the run resolved with, if
  // any. The persister is built inside the run because withAgentTrace's
  // scope is only live in here: it stamps each tool_step row with the OTel
  // span id the instrumentation reported for that tool call. Its capture
  // budget is its OWN fresh accumulator — deliberately NOT the span budget
  // (currentCaptureState(), charged by agent.ts's captureToolIo callback):
  // the same tool event is policy-transformed once for the span sink and once
  // for the row sink, and each sink is bounded by perRunBytes on its own.
  const run = () =>
    new Promise<{ persister: StreamPersister; error?: Error }>((resolve) => {
      const persister = new StreamPersister(append, { toolSpanIds: currentToolSpanIds });
      const handler: AgentEventHandler = {
        onEvent: (event) => {
          let outbound = event;
          if (event.type === "message_update") {
            // Log only the very first message_update for debugging
            if (!loggedFirstUpdate) {
              loggedFirstUpdate = true;
              console.log(`[Agent] First message_update:`, JSON.stringify(event).slice(0, 500));
            }
          } else if (event.type !== "message_start") {
            // Skip noisy message_start, log other event types
            console.log(`[Agent] Event: ${event.type}`);
          }
          // Log error details from message_end
          if (event.type === "message_end") {
            const msg = (event as any).message;
            console.log(
              `[Agent] message_end:`,
              JSON.stringify({
                model: msg?.model,
                provider: msg?.provider,
                usage: msg?.usage,
                stopReason: msg?.stopReason,
              }).slice(0, 500),
            );
            if (msg?.stopReason === "error") {
              console.error(`[Agent] API error:`, msg.errorMessage || "unknown");
              if (endedWithoutReason(msg)) {
                outbound = { ...event, message: { ...msg, errorMessage: NO_REASON_ERROR } };
              }
              modelError = publicErrorMessage(
                new Error((outbound as { message: typeof msg }).message.errorMessage),
              );
            }
          }
          // pi-agent-core catches a throw inside its run loop (the model stream
          // cannot be opened, the key lookup rejects) and ends the run with an
          // agent_end whose last message is the failure, rather than rejecting
          // prompt(). That is the run's error, reported in onDone like a thrown
          // one. Not when a model call already ended in an error: its
          // message_end reported it, and the agent_end after it carries the same
          // message (first error wins). An aborted run (stopReason "aborted":
          // a deleted session, a Loop run stopped at its deadline) is no error.
          if (event.type === "agent_end" && modelError === null) {
            const last = event.messages.at(-1);
            if (last && "stopReason" in last && last.stopReason === "error") {
              loopFailure = new Error(last.errorMessage ?? "");
            }
          }
          // A declined proposal's blocked result leaves the loop with empty
          // details (the block path only carries text) — stamp the recorded
          // decline onto the surfaced result so the panel and reloaded
          // history can label the outcome without inference.
          if (event.type === "tool_execution_end") {
            const declined = decisions.takeDecline(sessionId, event.toolCallId);
            if (declined !== undefined) {
              outbound = { ...event, result: { ...event.result, details: declined } };
            }
          }

          // The browser gets a copy where a failed model call's raw error text
          // (provider detail, stack frames) is replaced by the same public
          // text the run's error frame and a reload carry. Every event that
          // carries the failed message is covered, not only message_end. The
          // persister and the usage accumulator read the unsanitised outbound:
          // the persister sanitises once itself (the same function on the same
          // input, so a reload equals the chat) and nothing is sanitised twice.
          // A reply the provider ended without a reason gets NO_REASON_ERROR on
          // every event, as message_end above. A failure inside the run loop is
          // not a reply: its agent_end keeps the text its error frame shows.
          const wire = sanitizeEventErrors(outbound, { explainNoReason: !loopFailure });

          // Forward all events to the frontend
          stream.writeSSE({
            event: wire.type,
            data: JSON.stringify(wire),
          });

          // Mirror the event into token totals and durable rows
          usageAccumulator.onEvent(outbound);
          persister.onEvent(outbound);
        },
        onError: async (error) => {
          // Everything here is best-effort cleanup, and resolve() is what lets
          // the caller's finally release the run claim and unregister the
          // channel. A throw on any of it would strand this session in
          // activeRuns, 409-ing every later prompt for the life of the
          // process — so the resolve is owed unconditionally. The catch is
          // owed too: runAgent invokes this handler without awaiting it, so
          // anything escaping here is an unhandled rejection, which Node may
          // take the whole process down for.
          try {
            // Log the full error server-side; the raw provider/agent message
            // can carry internal detail (connection strings, stack frames)
            // and this SSE frame reaches the browser, so only a sanitised
            // form goes out over it.
            console.error(`[Agent] ERROR:`, error);
            // A dead run can never deliver a decision — unpark before anything else.
            decisions.releaseSession(sessionId, RUN_ERROR_SKIP_REASON);
            // Awaited so the terminal event is flushed before the stream closes.
            await stream.writeSSE({
              event: "error",
              data: JSON.stringify({ message: publicErrorMessage(error) }),
            });
            // A durable error marker, so reloaded history shows the failure
            // instead of a silent non-answer; the rows themselves are
            // flushed once, below, whatever the outcome.
            persister.recordError(error.message);
          } catch (cleanupError) {
            console.error("[Agent] Error while reporting a failed run:", cleanupError);
          } finally {
            // Resolve, not reject: the run happened and its rows persist below.
            // The error still marks the root span so the trace reads as failed.
            resolve({ persister, error });
          }
        },
        onDone: async () => {
          // prompt() resolved, but the run failed inside the SDK's loop.
          if (loopFailure) return handler.onError(loopFailure);
          try {
            // Backstop: a completed run must leave nothing parked behind.
            decisions.releaseSession(sessionId, RUN_ENDED_SKIP_REASON);
          } catch (cleanupError) {
            console.error("[Agent] Error while completing a run:", cleanupError);
          } finally {
            resolve({ persister });
          }
        },
      };
      if (drainedRuns.has(sessionId)) {
        void handler.onError(new Error("The agent service shut down before this turn started."));
      } else {
        runAgent(agent, message, handler, options.attribution.turnKind);
      }
    });

  try {
    const outcome = options.trace
      ? await withAgentTrace(options.trace, run, {
          recordOutput: ({ persister }) => persister.finalText() || undefined,
          // The root span's exception and status message are read by anyone
          // who can open the trace, so the raw provider/agent error stays in
          // the server log and only the sanitised form the SSE frame carries
          // is recorded here.
          runError: ({ error }) => (error ? new Error(publicErrorMessage(error)) : undefined),
          // A user is waiting on a chat/followup turn: its `done` must not
          // sit behind the trace upload (process-wide queue, 30 s timeout).
          // The row lands as `pending` and is stamped once the flush settles.
          // An RCA has nobody waiting and the worker reads the final status
          // from the trace frame, so it keeps awaiting the upload.
          flush: options.trace.kind === "rca" ? "await" : "defer",
        })
      : { value: await run(), trace: "disabled" as const };
    const { persister, error } = outcome.value;

    // Flush the trailing text segment (or the usage-only / error row) —
    // stamped with this turn's trace outcome — and wait for all rows to
    // land, with the usage accumulated so far so a failed run's tokens still
    // count toward the run meters. Runs once here, after the run resolves,
    // rather than inside onDone/onError. Same contract as the handlers: the
    // release in the finally below is owed even if the flush throws.
    try {
      const tokenUsage = await usageAccumulator.toTokenUsage(options.isByok);
      usage = tokenUsage;
      // When tracing is off, pass no trace argument at all: finish()'s
      // `!trace` gate must see undefined, not a present-but-inert object, or a
      // tool-only turn with the flag off would gain an extra empty assistant
      // row that main never writes (byte-identical row set with the flag off).
      const storedUsage = await persister.finish(
        tokenUsage,
        outcome.trace === "disabled" || !options.trace
          ? undefined
          : { traceId: options.trace.traceId, status: outcome.trace },
      );
      // The frame is sent whenever a trace was asked for, `disabled` included:
      // the worker reads the execution's trace status from it, and a missing
      // frame means the run never reached this point, not that tracing was
      // off — without it every RCA on a service with the flag off recorded
      // `failed` (cubic, 2026-09-16).
      if (options.trace) {
        await stream.writeSSE({
          event: "trace",
          data: JSON.stringify({ status: outcome.trace, traceId: options.trace.traceId }),
        });
      }
      // The usage the final row stores, whenever it stores one (0 in, 0 out and $0
      // included), so the live footer shows what a reload shows. message_end carries
      // one call's stream cost, which is 0 for a model with a long-context tier: that
      // cost exists only once the turn is priced, above.
      if (storedUsage) {
        await stream.writeSSE({
          event: "usage",
          data: JSON.stringify({
            inputTokens: storedUsage.inputTokens,
            outputTokens: storedUsage.outputTokens,
            cost: storedUsage.cost,
            ...(storedUsage.totalTokens != null ? { totalTokens: storedUsage.totalTokens } : {}),
          }),
        });
      }
      if (!error) {
        console.log(`[Agent] Done. Run persisted for session ${sessionId}`);
        // Awaited so the terminal event is flushed before the stream closes.
        await stream.writeSSE({ event: "done", data: "{}" });
      }
    } catch (cleanupError) {
      console.error("[Agent] Error while completing a run:", cleanupError);
    }
    // Deferred flush: the turn is over for the user; settle the row's status
    // in the background. Not awaited — the finally below releases the run.
    if (outcome.flushed) {
      const rowId = persister.finalSegmentId();
      void outcome.flushed.then((status) => {
        if (!rowId) return;
        return stampTraceStatus(rowId, status).catch((err: unknown) => {
          console.error(`[Agent] Could not record trace status for session ${sessionId}:`, err);
        });
      });
    }
    return { error: error ? publicErrorMessage(error) : modelError, usage };
  } finally {
    decisions.unregisterChannel(sessionId, channel);
    releaseRun(sessionId);
  }
}
