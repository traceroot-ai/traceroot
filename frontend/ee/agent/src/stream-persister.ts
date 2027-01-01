import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { applyCapturePolicy } from "@traceroot/core/capture-policy";
import { publicErrorMessage } from "@traceroot/core/public-error";
import { persistedCaptureInput } from "./capture-input.js";
import type { TokenUsageData } from "./session.js";
import type { AgentTraceOutcome } from "./self-trace.js";

/**
 * How the persister writes a row — injected so it is testable. The route binds
 * the turn's attribution into it; the persister never decides attribution.
 */
export type AppendMessageFn = (
  role: string,
  content: string,
  metadata?: Record<string, unknown>,
  tokenUsage?: TokenUsageData,
) => Promise<unknown>;

/**
 * Mirrors a run's agent events into durable AIMessage rows so reloaded
 * history matches what the live stream rendered:
 *
 * - assistant text is flushed as a segment row at every tool boundary (and at
 *   run end), preserving text → tool → text interleaving;
 * - each tool call becomes a `tool_step` row whose metadata carries the args
 *   captured at start and the result/isError from end — rows land in
 *   tool_execution_start order (what the live panel showed), not completion
 *   order, so parallel tool calls do not reorder on reload;
 * - args and results go through the capture policy (@traceroot/core/capture-policy):
 *   redacted, allow-listed output kept, bounded per step and per run; a
 *   structured value is capped leaf by leaf so a result's small `details`
 *   stay intact beside a large `content`, and what is cut is marked on the
 *   row (`truncated`, `withheld`, `outputBytes`); a read the panel cards
 *   keeps its card `details` alone (see persistedCaptureInput), so reload
 *   draws the card the live stream drew;
 * - thinking deltas go to segment metadata, never into content;
 * - a failed run persists its error message as `runError` on the final
 *   segment's metadata, so reload shows the failure the live stream showed;
 * - the run's token usage is attached to the final text segment.
 *
 * Inserts are chained: the SSE event callback is synchronous, so naive
 * fire-and-forget writes could land out of order and scramble history. A
 * failed insert is logged and skipped — later rows still persist.
 */
/** A tool result's size as the capture policy measures it: its text, or its JSON. */
function resultBytes(result: unknown): number {
  try {
    const text = typeof result === "string" ? result : (JSON.stringify(result) ?? "");
    return Buffer.byteLength(text, "utf8");
  } catch {
    return 0;
  }
}

/**
 * A cost at the precision the row stores it (cost_usd is Decimal(10, 6)), so the
 * live usage event carries the number a reload reads back.
 */
function storedCost(cost: number): number {
  return Math.round(cost * 1e6) / 1e6;
}

export interface StreamPersisterOptions {
  /**
   * The capture-policy budget to charge (see applyCapturePolicy). Deliberately
   * NOT the accumulator the SDK's captureToolIo hook charges for spans (see
   * self-trace.ts's currentCaptureState): the same tool event is
   * policy-transformed once for the span and once for this row, and each sink
   * needs its own perRunBytes budget — sharing one would halve each sink's
   * effective cap and double-charge every payload. Pass an explicit state only
   * to give the persister a budget scoped to something other than "one
   * fresh state per run" (e.g. tests asserting on a known accumulator);
   * omitted, the persister allocates its own fresh one.
   */
  state?: { spentBytes: number };
  /**
   * Resolves the OTel span id the instrumentation reported for each tool
   * call (by toolCallId), so a tool_step row can point at its span.
   */
  toolSpanIds?: () => Map<string, string> | undefined;
}

export class StreamPersister {
  private chain: Promise<unknown> = Promise.resolve();
  private text = "";
  private thinking = "";
  /** The most recent non-empty text segment — the answer the root span records as its output. */
  private lastText = "";
  private runError: string | undefined;
  /** Whether the run produced anything at all (text, thinking, or a tool step) — see finish. */
  private produced = false;
  /** args by toolCallId, captured at tool_execution_start (end events lack args) */
  private pendingToolArgs = new Map<string, Record<string, unknown>>();
  private readonly captureState: { spentBytes: number };
  /** toolCallIds in tool_execution_start order — the order rows must persist in */
  private toolStartOrder: string[] = [];
  /** finished tool rows buffered until every earlier-started tool has finished */
  private completedToolRows = new Map<string, Record<string, unknown>>();

  constructor(
    private readonly append: AppendMessageFn,
    private readonly options: StreamPersisterOptions = {},
  ) {
    this.captureState = options.state ?? { spentBytes: 0 };
  }

  onEvent(event: AgentEvent): void {
    if (event.type === "message_update") {
      const delta = event.assistantMessageEvent as { type?: string; delta?: string };
      if (delta?.type === "text_delta" && delta.delta) {
        this.text += delta.delta;
        this.produced = true;
      }
      if (delta?.type === "thinking_delta" && delta.delta) {
        this.thinking += delta.delta;
        this.produced = true;
      }
      return;
    }

    if (event.type === "message_end") {
      const message = (event as { message?: { stopReason?: string; errorMessage?: string } })
        .message;
      if (message?.stopReason === "error") {
        this.recordError(message.errorMessage ?? "");
      }
      return;
    }

    if (event.type === "tool_execution_start") {
      this.produced = true;
      this.pendingToolArgs.set(event.toolCallId, event.args ?? {});
      this.toolStartOrder.push(event.toolCallId);
      this.flushTextSegment();
      return;
    }

    if (event.type === "tool_execution_end") {
      const args = this.pendingToolArgs.get(event.toolCallId) ?? {};
      this.pendingToolArgs.delete(event.toolCallId);
      const input = persistedCaptureInput(event.toolName, args, event.result);
      const captured = applyCapturePolicy(input, this.captureState);
      const spanId = this.options.toolSpanIds?.()?.get(event.toolCallId);
      this.completedToolRows.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: captured.args,
        ...(captured.result !== undefined ? { result: captured.result } : {}),
        // What the tool returned, not the card details a read keeps of it.
        outputBytes:
          input.result === event.result ? captured.outputBytes : resultBytes(event.result),
        ...(captured.truncated ? { truncated: true } : {}),
        ...(captured.withheld ? { withheld: captured.withheld } : {}),
        ...(spanId ? { spanId } : {}),
        isError: event.isError,
      });
      this.flushCompletedToolRows();
    }
  }

  /** The final assistant text so far (trailing unflushed text, else the last flushed segment). */
  finalText(): string {
    return this.text || this.lastText;
  }

  /**
   * Record a run-level failure so it persists with the final segment. The
   * first recorded message wins: a message_end's specific API error beats the
   * generic run-failed wrapper that follows it. What is stored is the same
   * sanitised text the live chat shows (publicErrorMessage): a reload shows
   * it verbatim, so the raw provider or agent message must not reach it.
   */
  recordError(message: string): void {
    this.runError ??= publicErrorMessage(message);
  }

  /**
   * Flush the trailing text segment (with the run's usage and trace outcome) and wait for
   * all inserts. Resolves with the usage the final row stored: none when it stores none
   * or its insert failed.
   */
  async finish(
    tokenUsage?: TokenUsageData,
    trace?: { traceId: string; status: AgentTraceOutcome },
  ): Promise<TokenUsageData | undefined> {
    // A tool that started but never ended (the run died mid-call) has no row;
    // drain the completed ones past it so they still land in start order.
    for (const toolCallId of this.toolStartOrder) {
      const row = this.completedToolRows.get(toolCallId);
      if (row) this.enqueue("tool_step", "", row);
    }
    this.toolStartOrder = [];
    this.completedToolRows.clear();
    this.pendingToolArgs.clear();
    // A run that died before its first completion (bad key, 401/429) reports
    // a model with zero tokens: persisting that usage would meter a run the
    // user never got. Tool-only and errored runs that did consume tokens stay
    // billable, as does a text-producing run whose provider omitted usage.
    // A positive cost is consumption too — a provider can price a turn
    // without reporting a token split, and dropping it would meter that run
    // at nothing.
    const consumedNothing =
      tokenUsage !== undefined &&
      tokenUsage.inputTokens === 0 &&
      tokenUsage.outputTokens === 0 &&
      tokenUsage.cost === 0;
    const stored =
      !tokenUsage || (consumedNothing && !this.produced)
        ? undefined
        : { ...tokenUsage, cost: storedCost(tokenUsage.cost) };
    const landed = this.flushTextSegment(stored, trace);
    await this.chain;
    return (await landed) ? stored : undefined;
  }

  /** Enqueue finished tool rows from the head of the start order — a row waits
   *  until every tool started before it has finished, so persisted order is
   *  start order even when parallel calls complete out of order. */
  private flushCompletedToolRows(): void {
    while (this.toolStartOrder.length > 0) {
      const head = this.toolStartOrder[0];
      const row = this.completedToolRows.get(head);
      if (!row) return;
      this.completedToolRows.delete(head);
      this.toolStartOrder.shift();
      this.enqueue("tool_step", "", row);
    }
  }

  /** Resolves with whether the segment's row landed; undefined when there was nothing to write. */
  private flushTextSegment(
    tokenUsage?: TokenUsageData,
    trace?: { traceId: string; status: AgentTraceOutcome },
  ): Promise<boolean> | undefined {
    // A run can end at a tool boundary with no trailing text; its usage (and
    // trace outcome) must still land in a row, else they escape run counting
    // and the trace link this feature exists for. Likewise a failed run must
    // leave its error marker even with no text.
    if (!this.text && !this.thinking && !tokenUsage && !trace && !this.runError) return undefined;
    const content = this.text;
    const thinking = this.thinking;
    const runError = this.runError;
    if (content) this.lastText = content;
    this.text = "";
    this.thinking = "";
    this.runError = undefined;
    const metadata = {
      ...(thinking ? { thinking } : {}),
      // The cumulative session total only exists in stream events — persist it
      // with the final segment so the reloaded usage footer can show it.
      ...(tokenUsage?.totalTokens != null ? { totalTokens: tokenUsage.totalTokens } : {}),
      ...(trace ? { traceId: trace.traceId, traceStatus: trace.status } : {}),
      // A failed run reloads as an error bubble instead of a silent no-answer.
      ...(runError ? { runError } : {}),
    };
    return this.enqueue(
      "assistant",
      content,
      Object.keys(metadata).length > 0 ? metadata : undefined,
      tokenUsage,
    );
  }

  /** The id of the last assistant row written, for a trace status stamped after the turn. */
  private lastAssistantRowId: string | undefined;

  /** The row the run's trace status lives on: the final assistant segment, once it has landed. */
  finalSegmentId(): string | undefined {
    return this.lastAssistantRowId;
  }

  /** Resolves with whether this row landed; a failed insert never rejects the chain. */
  private enqueue(
    role: string,
    content: string,
    metadata?: Record<string, unknown>,
    tokenUsage?: TokenUsageData,
  ): Promise<boolean> {
    const landed = this.chain
      .then(async () => {
        const row = (await this.append(role, content, metadata, tokenUsage)) as
          | { id?: unknown }
          | null
          | undefined;
        if (role === "assistant" && typeof row?.id === "string") this.lastAssistantRowId = row.id;
        return true;
      })
      .catch((error) => {
        console.error(`[Agent] Failed to persist ${role} message:`, error);
        return false;
      });
    this.chain = landed;
    return landed;
  }
}
