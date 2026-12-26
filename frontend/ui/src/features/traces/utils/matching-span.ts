import { matchSpans } from "@/lib/eval/span-match";
import type { Span } from "@/types/api";
import { enrichSpansWithPending } from "./index";

/**
 * The span of the next trace that stands for `span` of the one before it, so a viewer
 * moving from trace to trace can keep the span selected. The traces are paired as diff
 * mode pairs two runs of a case (`matchSpans`): a repeated step keeps its place among the
 * steps of its name, and a retried attempt steps aside for the one that ran. Null when the
 * next trace has no counterpart, or when it is of another operation (its root is named or
 * kinded differently): a step of the same name there is another step, not this one.
 */
export function matchingSpan(span: Span, from: Span[], to: Span[]): Span | null {
  // Both shaped as the tree shows them, placeholders for spans not yet arrived included.
  const match = matchSpans(enrichSpansWithPending(from), enrichSpansWithPending(to));
  if (match.pairs.some((pair) => pair.reason.basis === "root")) return null;
  return match.byBaselineId.get(span.span_id)?.candidate ?? null;
}
