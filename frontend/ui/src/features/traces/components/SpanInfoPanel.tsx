"use client";

import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ChevronRight, EyeOff, GitBranch, GitCommitHorizontal, FileCode } from "lucide-react";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { CopyButton } from "@/components/ui/copy-button";
import { formatDuration, formatDate, buildUrlWithFilters } from "@/lib/utils";
import { TokenChip } from "./TokenChip";
import { CostChip } from "./CostChip";
import { SpanStatus } from "@traceroot/core";
import type { TraceDetail } from "@/types/api";
import type { TraceSelection } from "../types";
import {
  getSpanDuration,
  getTraceDuration,
  getTraceTotalCost,
  getTraceTokenUsage,
  getTraceCostBreakdown,
} from "../utils";
import { SpanKindIcon } from "./SpanKindIcon";
import { TraceIOSection } from "./TraceIOValue";
import { splitInternalMetadata } from "../utils/metadata";
import { unionNodeName } from "@/lib/eval/union-tree";
import { DiffStateChip, SpanDiffChips, SpanDiffIO, type SpanInfoDiff } from "./SpanDiffDetail";
import { useSpanIO } from "../hooks";

interface SpanInfoPanelProps {
  projectId: string;
  trace: TraceDetail;
  selection: TraceSelection;
  onClose?: () => void;
  dateFilter?: { id: string; isCustom?: boolean };
  customStartDate?: Date | null;
  customEndDate?: Date | null;
  /**
   * True for the offline-eval reconstructed trace (built from a result's I/O +
   * scores, not real telemetry — see `buildEvalTrace`). Its duration/token/cost
   * fields are fabricated placeholders, not measurements, so those badges are
   * hidden and the panel shows I/O only. Unset in production.
   */
  isEvalShaped?: boolean;
  /**
   * Optional action bar rendered between the header and the content, e.g. the
   * offline-eval "Save as test case" / "Review" buttons. Unset in production, so
   * the standard trace viewer is unaffected.
   */
  spanActions?: ReactNode;
  /**
   * Optional action rendered on the right of the header's title row, vertically
   * centred against the name + timestamp block (e.g. offline-eval's "Save as
   * test case"). Unset in production.
   */
  headerAction?: ReactNode;
  /**
   * Optional extra chips appended to the span-kind / latency badge row (e.g.
   * offline-eval's "Dataset:" chip). Unset in production.
   */
  extraTags?: ReactNode;
  /**
   * Diff mode (the evaluation comparison): the selection beside its counterpart in a
   * baseline trace of the same case. The chips read before → after and say how the span
   * was paired; Input, Output and Metadata show what changed. A span only the baseline has
   * is the selection's span, its values fetched under the baseline's trace. Unset in
   * production.
   */
  diff?: SpanInfoDiff;
  /** Saved labels for the current selection, when offered by the containing view. */
  labels?: ReactNode;
}

/**
 * Right panel showing detailed information about selected trace or span
 */
export function SpanInfoPanel({
  projectId,
  trace,
  selection,
  onClose,
  dateFilter,
  customStartDate,
  customEndDate,
  isEvalShaped,
  spanActions,
  headerAction,
  extraTags,
  diff,
  labels,
}: SpanInfoPanelProps) {
  const router = useRouter();

  const buildUrl = (basePath: string, extraParams?: Record<string, string>) =>
    buildUrlWithFilters(basePath, { dateFilter, customStartDate, customEndDate, extraParams });

  const isTrace = selection.type === "trace";
  // Identity of the current selection. Used to key the I/O renderers so their
  // per-value "expand" state resets when you switch spans/traces (and persists
  // within the same selection, e.g. across live updates).
  const selectionId = isTrace ? trace.trace_id : selection.span.span_id;
  const name = diff?.node ? unionNodeName(diff.node) : isTrace ? trace.name : selection.span.name;
  const kind = isTrace ? "trace" : selection.span.span_kind;
  const duration = isTrace ? getTraceDuration(trace) : getSpanDuration(selection.span);
  const timestamp = isTrace ? trace.trace_start_time : selection.span.span_start_time;
  // Per-span I/O is fetched lazily (the trace skeleton no longer ships it).
  // Trace-level I/O still lives on the trace object and needs no fetch.
  // In diff mode each side's I/O is fetched under its own trace instead, and a reconstructed
  // trace's spans aren't stored anywhere: they carry theirs.
  const selectedSpanId = isTrace || diff || isEvalShaped ? null : selection.span.span_id;
  const { data: spanIO, isLoading: isLoadingIO } = useSpanIO(
    projectId,
    trace.trace_id,
    selectedSpanId,
  );

  // Per-span I/O comes from the lazy fetch, but fall back to whatever the span
  // object itself carries — a provided trace (e.g. an evaluation's reconstructed
  // trace) ships I/O on the span. Production skeleton spans have null here, so normal traces
  // are unchanged (the fetch stays the source).
  const input = isTrace ? trace.input : (spanIO?.input ?? selection.span.input ?? null);
  const output = isTrace ? trace.output : (spanIO?.output ?? selection.span.output ?? null);
  const rawMetadata = isTrace
    ? trace.metadata
    : (spanIO?.metadata ?? selection.span.metadata ?? null);
  const { metadata, redacted } = splitInternalMetadata(rawMetadata);

  // Image references load through the span whose text holds them. Trace input and
  // output are the root span's, so they load through the root span. Trace metadata
  // has no span behind it, and an evaluation's reconstructed trace has no stored
  // spans, so references there stay text.
  const attachmentSpanId = isTrace
    ? trace.spans.find((s) => !s.parent_span_id && !s.pending)?.span_id
    : selection.span.span_id;
  const ioAttachments =
    !isEvalShaped && attachmentSpanId
      ? { projectId, traceId: trace.trace_id, spanId: attachmentSpanId }
      : null;

  // Trace-level aggregates (also the diff baseline source for the trace selection).
  const traceTotalCost = isTrace ? getTraceTotalCost(trace) : null;
  const traceCostDetails = isTrace ? getTraceCostBreakdown(trace) : null;
  const traceTokenUsage = isTrace ? getTraceTokenUsage(trace) : null;

  // Error status
  const hasError = isTrace ? false : selection.span.status === SpanStatus.ERROR;
  const statusMessage = !isTrace ? selection.span.status_message : null;
  const errorType = !isTrace ? selection.span.error_type : "";
  // The trace the selected span ran in, for the repo and commit beside its error: a span
  // only the baseline has ran at the baseline's, not this run's.
  const spanTrace = diff?.node?.state === "removed" ? diff.baseline : trace;

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
  };

  // Show a spinner while a selected span's I/O is in flight; trace-level I/O is
  // already loaded so it never spins.
  // A selected span's I/O is fetched on demand; trace-level I/O is already loaded.
  const ioLoading = !isTrace && isLoadingIO;

  return (
    <div className="h-full overflow-y-auto">
      {/* Header */}
      <div className="sticky top-0 z-10 border-b border-border bg-background px-4 py-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="min-w-0 flex-[1_1_14rem]">
            <div className="mb-1 flex items-center gap-2">
              <SpanKindIcon kind={kind} size="md" selected />
              <h3 className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{name}</h3>
              <CopyButton
                value={isTrace ? trace.trace_id : selection.span.span_id}
                className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                title="Copy ID"
              />
            </div>
            <div className="text-xs text-muted-foreground">{formatDate(timestamp)}</div>
          </div>
          {headerAction && <div className="max-w-full">{headerAction}</div>}
        </div>
        {/* Row 1: LLM related badges */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs">
            <span className="text-muted-foreground">Span kind:</span>
            <span className="font-medium">{kind.toLowerCase()}</span>
          </div>
          {diff?.node && <DiffStateChip node={diff.node} />}
          {extraTags}
          {diff && <SpanDiffChips projectId={projectId} trace={trace} diff={diff} />}
          {!diff && (
            <>
              {/* Duration is fabricated on the offline-eval reconstructed trace (fixed
              placeholder offsets, not a measurement), so it's hidden there. The
              token/cost/git badges below gate on !isEvalShaped for the same reason. */}
              {!isEvalShaped && (
                <div className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs">
                  <DOMAIN_ICONS.latency className="h-3 w-3 text-muted-foreground" />
                  <span className="text-muted-foreground">Latency:</span>
                  <span className="font-medium">{formatDuration(duration)}</span>
                </div>
              )}
              {hasError && (
                <div className="inline-flex items-center gap-1.5 rounded-md bg-danger-soft px-2.5 py-1 text-xs font-medium text-danger">
                  <DOMAIN_ICONS.error className="h-3 w-3" />
                  ERROR
                </div>
              )}
              {isTrace && trace.environment && (
                <div className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs">
                  <span className="text-muted-foreground">Env:</span>
                  <span className="font-medium">{trace.environment}</span>
                </div>
              )}
              {/* Token/cost aggregates are meaningless on the offline-eval reconstructed
              trace (its spans carry no real usage/cost telemetry), so they're hidden
              there — the trace and span variants below all gate on !isEvalShaped. */}
              {!isEvalShaped && isTrace && traceTokenUsage && (
                <TokenChip
                  inputTokens={traceTokenUsage.inputTokens}
                  outputTokens={traceTokenUsage.outputTokens}
                  totalTokens={traceTokenUsage.totalTokens}
                  cacheReadTokens={traceTokenUsage.cacheReadTokens}
                  cacheWriteTokens={traceTokenUsage.cacheWriteTokens}
                  reasoningTokens={traceTokenUsage.reasoningTokens}
                />
              )}
              {!isEvalShaped && isTrace && traceTotalCost != null && (
                <CostChip cost={traceTotalCost} costDetails={traceCostDetails} />
              )}
              {!isTrace && selection.span.model_name && (
                <div className="inline-flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1 text-xs text-primary-ink">
                  <DOMAIN_ICONS.model className="h-3 w-3" />
                  {selection.span.model_name}
                </div>
              )}
              {!isTrace && redacted && (
                <div
                  className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs"
                  title="Your app ran its redaction function on this span before sending it. Anything it removed never reached traceroot."
                >
                  <EyeOff className="h-3 w-3 text-muted-foreground" />
                  <span className="font-medium">Redacted by your app</span>
                </div>
              )}
              {!isEvalShaped && !isTrace && selection.span.total_tokens != null && (
                <TokenChip
                  inputTokens={selection.span.input_tokens}
                  outputTokens={selection.span.output_tokens}
                  totalTokens={selection.span.total_tokens}
                  cacheReadTokens={selection.span.usage_details?.cache_read_tokens}
                  cacheWriteTokens={selection.span.usage_details?.cache_write_tokens}
                  reasoningTokens={selection.span.usage_details?.reasoning_tokens}
                />
              )}
              {!isEvalShaped && !isTrace && (
                <CostChip cost={selection.span.cost} costDetails={selection.span.cost_details} />
              )}
            </>
          )}
        </div>

        {/* Row 2: Git related badges. Always absent on the offline-eval reconstructed
            trace (its spans carry no git_ref/git_repo), but gated explicitly rather
            than relying on that, since "eval-shaped spans show I/O only". */}
        {!isEvalShaped && isTrace && (trace.git_ref || trace.git_repo) && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {trace.git_repo && (
              <a
                href={`https://github.com/${trace.git_repo}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-w-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors hover:bg-muted"
              >
                <GitBranch className="h-3 w-3 shrink-0 text-muted-foreground" />
                <span className="shrink-0 text-muted-foreground">Repo:</span>
                <span className="min-w-0 break-all font-mono font-medium">{trace.git_repo}</span>
              </a>
            )}
            {trace.git_ref && (
              <a
                href={
                  trace.git_repo
                    ? `https://github.com/${trace.git_repo}/commit/${trace.git_ref}`
                    : undefined
                }
                target="_blank"
                rel="noopener noreferrer"
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
                  trace.git_repo ? "cursor-pointer transition-colors hover:bg-muted" : ""
                }`}
                title={trace.git_ref}
              >
                <GitCommitHorizontal className="h-3 w-3 shrink-0 text-muted-foreground" />
                <span className="shrink-0 text-muted-foreground">Ref:</span>
                <span className="font-mono font-medium">{trace.git_ref.substring(0, 7)}</span>
              </a>
            )}
          </div>
        )}

        {/* Row 3: User/Session links */}
        {isTrace && (trace.user_id || trace.session_id) && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {trace.user_id && (
              <button
                type="button"
                onClick={() => {
                  onClose?.();
                  router.push(
                    buildUrl(`/projects/${projectId}/traces`, {
                      user_id: trace.user_id!,
                    }),
                  );
                }}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[2px] border bg-background py-1 pl-2.5 pr-1.5 text-xs transition-colors hover:bg-muted"
              >
                <DOMAIN_ICONS.user className="h-3 w-3 text-muted-foreground" />
                <span className="text-muted-foreground">User:</span>
                <span className="font-medium">{trace.user_id}</span>
                <ChevronRight className="h-3 w-3 text-muted-foreground" />
              </button>
            )}
            {trace.session_id && (
              <button
                type="button"
                onClick={() => {
                  onClose?.();
                  router.push(
                    buildUrl(`/projects/${projectId}/sessions`, {
                      sessionId: trace.session_id!,
                    }),
                  );
                }}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[2px] border bg-background py-1 pl-2.5 pr-1.5 text-xs transition-colors hover:bg-muted"
              >
                <DOMAIN_ICONS.session className="h-3 w-3 text-muted-foreground" />
                <span className="text-muted-foreground">Session:</span>
                <span className="font-medium">{trace.session_id}</span>
                <ChevronRight className="h-3 w-3 text-muted-foreground" />
              </button>
            )}
          </div>
        )}
        {labels}
      </div>

      {/* Optional injected actions (offline-eval); absent in production. */}
      {spanActions && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
          {spanActions}
        </div>
      )}

      {/* Content */}
      <div className="space-y-3 p-4">
        {/* Error box: shown when an ERROR span has a type or a message to show */}
        {hasError && (errorType || statusMessage) && (
          <div className="rounded-md border border-danger-border bg-danger-soft p-3">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-danger">
              <DOMAIN_ICONS.error className="h-3 w-3" />
              Error
            </div>
            {/* Source location info */}
            {!isTrace &&
              (errorType ||
                spanTrace?.git_repo ||
                spanTrace?.git_ref ||
                selection.span.git_source_file) && (
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  {errorType && (
                    <div className="inline-flex min-w-0 items-center gap-1.5 rounded bg-danger-soft px-2 py-0.5 text-xs">
                      <DOMAIN_ICONS.error className="h-3 w-3 shrink-0 text-danger" />
                      <span className="min-w-0 break-all font-mono text-danger">{errorType}</span>
                    </div>
                  )}
                  {spanTrace?.git_repo && (
                    <div className="inline-flex min-w-0 items-center gap-1.5 rounded bg-danger-soft px-2 py-0.5 text-xs">
                      <GitBranch className="h-3 w-3 shrink-0 text-danger" />
                      <span className="min-w-0 break-all font-mono text-danger">
                        {spanTrace.git_repo}
                      </span>
                    </div>
                  )}
                  {spanTrace?.git_ref && (
                    <div className="inline-flex items-center gap-1.5 rounded bg-danger-soft px-2 py-0.5 text-xs">
                      <GitCommitHorizontal className="h-3 w-3 shrink-0 text-danger" />
                      <span className="font-mono text-danger">
                        {spanTrace.git_ref.substring(0, 7)}
                      </span>
                    </div>
                  )}
                  {selection.span.git_source_file && (
                    <div className="inline-flex min-w-0 items-center gap-1.5 rounded bg-danger-soft px-2 py-0.5 text-xs">
                      <FileCode className="h-3 w-3 shrink-0 text-danger" />
                      <span className="min-w-0 break-all font-mono text-danger">
                        {selection.span.git_source_file}
                        {selection.span.git_source_line && (
                          <span className="whitespace-nowrap">
                            :{selection.span.git_source_line}
                          </span>
                        )}
                      </span>
                    </div>
                  )}
                </div>
              )}
            {statusMessage && (
              <p className="whitespace-pre-wrap break-all font-mono text-xs text-danger">
                {statusMessage}
              </p>
            )}
          </div>
        )}

        {/* Input / Output / Metadata — the normal value view with a header format
            switcher. The key resets per-value state when a different span/trace is
            selected. */}
        {diff ? (
          <SpanDiffIO projectId={projectId} trace={trace} diff={diff} selectionId={selectionId} />
        ) : (
          <>
            <TraceIOSection
              key={`${selectionId}:input`}
              title="Input"
              content={input}
              loading={ioLoading}
              onCopy={input ? () => copyToClipboard(input) : undefined}
              attachmentSource={ioAttachments}
              externalMedia={!isTrace}
            />
            <TraceIOSection
              key={`${selectionId}:output`}
              title="Output"
              content={output}
              loading={ioLoading}
              onCopy={output ? () => copyToClipboard(output) : undefined}
              attachmentSource={ioAttachments}
              externalMedia={!isTrace}
            />
            <TraceIOSection
              key={`${selectionId}:metadata`}
              title="Metadata"
              content={metadata}
              loading={ioLoading}
              onCopy={metadata ? () => copyToClipboard(metadata) : undefined}
              attachmentSource={isTrace ? null : ioAttachments}
            />
          </>
        )}
      </div>
    </div>
  );
}
