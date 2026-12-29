import type { BeforeToolCallContext, BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import { REGISTRY, type RegistryEntry } from "@traceroot-ai/tools";
import {
  ParkRefusedError,
  pendingDecisions,
  revisionReason,
  userSkipReason,
  type ParkApprovalClass,
  type PendingDecisions,
} from "../pending-decisions.js";

/** The name→policy slice of a registry entry the hook needs. */
type PolicyCarrier = Pick<RegistryEntry, "name" | "policy">;

export const APPROVAL_REQUIRED_REASON =
  "This operation requires a person's approval, and nobody is attending this session to give it. It was not performed.";

export const CONFIRMATION_UNAVAILABLE_REASON =
  "This operation asks the user to confirm before it runs, and no confirmation flow is available here. It was not performed.";

export interface WritePolicyHookOptions {
  /** The conversation session the hook's agent belongs to. */
  sessionId?: string;
  /** Decision registry override for tests; defaults to the service singleton. */
  decisions?: PendingDecisions;
}

/**
 * Build a beforeToolCall hook enforcing the registry's write policies.
 *
 * Policy gate: only tools whose registry entry carries `approvalClass:
 * "none"` may execute unconditionally. `"confirm"` writes (creates and
 * updates) PARK: in an attended session (the live run's channel carries a
 * userId) the hook emits a `confirmation_pending` SSE event and waits for
 * the user's decision — create lets the call run unchanged, skip/revise
 * decline it with a reason the model narrates, and every release path (run
 * error, run end, client disconnect, session deletion, timeout) resolves the
 * wait as a skip so a parked call can never hold the turn open forever, and
 * a park past the registry's bounds fails closed with the reason. An
 * unattended/system session has nobody to ask, so confirm executes as
 * "none"; a confirm call with no live channel at all fails closed.
 *
 * `"approval"` writes (deletes) park the same way on an attended session,
 * with the event marked so the panel draws the destructive card, and a
 * revise settles as a skip — a delete is never re-proposed from typed
 * changes. Everywhere else they fail closed: an unattended session, or no
 * channel at all, blocks with the approval reason. An RCA or system session
 * never deletes. Any other approval class (including unknown future ones)
 * is blocked the same way. Tools without a policy entry (read tools,
 * sandbox tools, github tools — anything not a registry write) proceed
 * untouched. Once the run is aborted, no tool of any kind starts. The hook
 * never throws.
 */
export function createWritePolicyHook(
  entries: readonly PolicyCarrier[] = REGISTRY,
  options: WritePolicyHookOptions = {},
): (
  context: BeforeToolCallContext,
  signal?: AbortSignal,
) => Promise<BeforeToolCallResult | undefined> {
  const policies = new Map(
    entries.flatMap((entry) => (entry.policy ? [[entry.name, entry.policy] as const] : [])),
  );

  return async (context, signal) => {
    // The loop still starts the rest of a batch after an abort, which can come
    // from a deadline or budget as well as the user.
    if (signal?.aborted) {
      return { block: true, reason: "The run was stopped. The call was not performed." };
    }
    const policy = policies.get(context.toolCall.name);
    if (policy === undefined || policy.approvalClass === "none") {
      return undefined;
    }
    if (policy.approvalClass === "confirm" || policy.approvalClass === "approval") {
      return awaitDecision(context, options, policy.approvalClass);
    }
    return { block: true, reason: APPROVAL_REQUIRED_REASON };
  };
}

/** Park a confirm- or approval-class call until the user decides (see createWritePolicyHook). */
async function awaitDecision(
  context: BeforeToolCallContext,
  options: WritePolicyHookOptions,
  approvalClass: ParkApprovalClass,
): Promise<BeforeToolCallResult | undefined> {
  const decisions = options.decisions ?? pendingDecisions;
  const channel = options.sessionId ? decisions.channelFor(options.sessionId) : undefined;
  if (!channel) {
    return {
      block: true,
      reason:
        approvalClass === "approval" ? APPROVAL_REQUIRED_REASON : CONFIRMATION_UNAVAILABLE_REASON,
    };
  }
  if (!channel.userId) {
    // Unattended/system session: nobody is there to decide. A confirm runs
    // as "none"; an approval (a delete) fails closed instead.
    return approvalClass === "approval"
      ? { block: true, reason: APPROVAL_REQUIRED_REASON }
      : undefined;
  }

  const toolName = context.toolCall.name;
  let parked: ReturnType<PendingDecisions["park"]>;
  try {
    parked = decisions.park({
      sessionId: options.sessionId!,
      toolCallId: context.toolCall.id,
      toolName,
      args: context.args,
      approvalClass,
    });
  } catch (error) {
    // Over a parking bound: fail closed with the registry's own reason, so
    // the tool result says the proposal was not parked and why.
    if (error instanceof ParkRefusedError) return { block: true, reason: error.reason };
    throw error;
  }
  const { decisionId, outcome } = parked;
  try {
    channel.emit({
      type: "confirmation_pending",
      decisionId,
      toolCallId: context.toolCall.id,
      toolName,
      args: context.args,
      approvalClass,
    });
  } catch (error) {
    // The user can never see a card we failed to send — release the parked
    // promise immediately instead of waiting out the timeout backstop.
    console.error(`[Agent] Failed to emit confirmation_pending for ${toolName}:`, error);
    decisions.releaseDecision(decisionId, CONFIRMATION_UNAVAILABLE_REASON);
  }

  const decision = await outcome;
  if (decision.action === "create") {
    return undefined;
  }
  if (decision.action === "revise") {
    // The registry already settles a revise on an approval park as a skip;
    // this guard keeps the hook honest should a revise ever reach it.
    return approvalClass === "approval"
      ? { block: true, reason: userSkipReason(toolName) }
      : { block: true, reason: revisionReason(decision.text) };
  }
  return { block: true, reason: decision.reason };
}
