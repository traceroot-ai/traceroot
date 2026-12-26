import { matchSpans } from "@/lib/eval/span-match";
import type { Span } from "@/types/api";
import { enrichSpansWithPending } from "./index";

/**
 * The span of the next trace that stands for `span` of the one before it, so a viewer
 * moving from trace to trace can keep the span selected. The traces are paired as diff
 * mode pairs two runs of a case (`matchSpans`): the roots stand for each other even when
 * named differently (a reconstructed result's root is named after its case), a repeated
 * step keeps its place among the steps of its name, and a retried attempt steps aside for
 * the one that ran. Null when the next trace has no counterpart, or only the placeholder
 * of one that hasn't arrived: a selection holds the span it was given, so it would keep
 * showing the placeholder once the real span lands.
 */
export function matchingSpan(span: Span, from: Span[], to: Span[]): Span | null {
  // Both shaped as the tree shows them, so a span under a missing parent sits where it
  // does there.
  const match = matchSpans(enrichSpansWithPending(from), enrichSpansWithPending(to));
  const counterpart = match.byBaselineId.get(span.span_id)?.candidate;
  return counterpart && !counterpart.pending ? counterpart : null;
}
