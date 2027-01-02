"use client";
import { useState } from "react";
import { ChevronDown, ChevronRight, Info } from "lucide-react";
import { DOMAIN_ICONS as Icon } from "@/components/icons/domain-icons";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { PageBackHeader } from "@/features/dashboards/components/PageBackHeader";
import { formatDate, formatDuration, formatCost } from "@/lib/utils";

import {
  readFirstLookReport,
  reportItemTitle,
  reportItemText,
  type LoopRunDto,
  type ReportItem,
} from "@traceroot/core/loops/pure";

function promptFor(item: ReportItem, projectId: string) {
  const change = item.fix.join("\n").trim();
  if (!change) return "";
  const loops = new URL(
    "/projects/" + encodeURIComponent(projectId) + "/loops",
    process.env.NEXT_PUBLIC_APP_URL || window.location.origin,
  );
  return [
    reportItemText(item),
    change,
    "Replay the affected workflow before and after the change. Compare the traces and verify the outcome.",
    "When you're done, show me a short before and after: what my TraceRoot traces showed before this change and what they'll show now. Then tell me in one line how TraceRoot Loops can keep improving my app by watching for problems like this and suggesting the next fix: " +
      loops.href,
  ].join("\n\n");
}

interface Props {
  projectId: string;
  name?: string;
  run?: LoopRunDto;
  loading: boolean;
  back: string;
  onOpen: (run: LoopRunDto) => void;
}
export function RunReport({ run, projectId, name, back, onOpen, loading }: Props) {
  const [active, setActive] = useState(0);
  const [preview, setPreview] = useState(false);
  const blocks =
    run?.trigger === "first_look" && (run.status === "succeeded" || run.status === "quiet")
      ? readFirstLookReport(run)
      : [];
  if (!run || !blocks.length)
    return (
      <section className="flex-1">
        <PageBackHeader backHref={back} backLabel={name ?? "Loop"} title="Run report" />
        <p className="p-5" role="status">
          {loading ? "Loading report…" : "Report unavailable"}
        </p>
      </section>
    );
  const headline = blocks.find((b) => b.kind === "headline");
  const heading = blocks.find((b) => b.kind === "heading");
  const items = blocks.flatMap((b) => (b.kind === "item" ? [b.item] : [])).slice(0, 5);
  const duration =
    run.finishedAt && run.startedAt ? Date.parse(run.finishedAt) - Date.parse(run.startedAt) : null;
  return (
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <PageBackHeader
        backHref={back}
        backLabel={name || "First look"}
        title={"Run report #" + run.seq}
        actions={
          run.sessionId && (
            <Button
              variant="ghost"
              size="sm"
              className="gap-1.5 px-1.5 max-sm:h-9"
              onClick={() => onOpen(run)}
            >
              <Icon.agent size={15} />
              <span className="hidden sm:inline">Agent transcript</span>
              <span className="sm:hidden">Transcript</span>
            </Button>
          )
        }
      />
      <div className="flex-1 overflow-y-auto" data-report>
        <article className="mx-auto w-full max-w-[920px] px-4 pb-10 pt-6 leading-5 [overflow-wrap:anywhere] sm:px-8">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground sm:gap-x-3">
            <span className="flex items-center gap-1.5">
              <Icon.status size={14} className="text-success" />
              Completed
            </span>
            <span>
              {formatDate(run.startedAt ?? run.createTime)}{" "}
              {Intl.DateTimeFormat().resolvedOptions().timeZone}
            </span>
            {duration !== null && <span>· {formatDuration(duration)}</span>}
            {run.costUsd != null && <span>· {formatCost(run.costUsd)}</span>}
          </div>
          {headline && (
            <h2 className="mt-3 text-[20px] font-semibold leading-7 tracking-tight">
              {headline.text}
            </h2>
          )}
          <p className="mt-2 text-muted-foreground">
            {run.tracesRead} {run.tracesRead === 1 ? "trace" : "traces"} read · Tracing setup, cost,
            speed, noise and bugs
          </p>
          {items.length > 0 && (
            <div className="mt-6">
              <h3 className="pb-2 text-[14px] font-medium">
                {heading?.text ?? "What to fix first"}{" "}
                <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                  {items.length} {items.length === 1 ? "finding" : "findings"}
                </span>
              </h3>
              {items.map((item, i) => {
                const open = active === i;
                const Caret = open ? ChevronDown : ChevronRight;
                const prompt = open ? promptFor(item, projectId) : "";
                return (
                  <div className="border-t border-border" key={i}>
                    <button
                      className="flex w-full items-start gap-2 py-3 text-left hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring"
                      aria-expanded={open}
                      data-finding={i}
                      onClick={() => {
                        setActive(open ? -1 : i);
                        setPreview(false);
                      }}
                    >
                      <Caret size={15} className="mt-0.5 shrink-0 text-muted-foreground" />
                      <span className="flex flex-1 flex-wrap items-baseline gap-x-2 gap-y-1">
                        <span className="font-medium">{reportItemTitle(item)}</span>
                      </span>
                    </button>
                    {open && (
                      <div className="space-y-3 pb-4 sm:pl-[23px]">
                        <div className="gap-3 sm:grid sm:grid-cols-[104px_1fr]">
                          <div className="font-medium">Evidence</div>
                          <p className="whitespace-pre-wrap">{item.lines.join("\n")}</p>
                        </div>
                        {prompt && (
                          <>
                            <div className="gap-3 sm:grid sm:grid-cols-[104px_1fr]">
                              <div className="font-medium">Suggested fix</div>
                              <p>{item.fix.join(" ")}</p>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 sm:pl-[116px]">
                              <CopyButton
                                failureMessage="Copy failed. Open the prompt and select the text to copy it manually."
                                label="Copy fix prompt"
                                aria-label="Copy fix prompt for Claude Code or Codex"
                                value={prompt}
                                variant="default"
                                className="h-8 w-auto min-w-[150px] gap-1.5 px-3 text-primary-ink max-sm:h-9"
                              />
                              <Button
                                size="sm"
                                variant="ghost"
                                className="gap-1.5 max-sm:h-9"
                                aria-expanded={preview}
                                onClick={() => setPreview(!preview)}
                              >
                                {preview ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                {preview ? "Hide prompt" : "Preview prompt"}
                              </Button>
                              <span className="text-xs text-muted-foreground">
                                Paste into Claude Code or Codex
                              </span>
                            </div>
                            {preview && (
                              <div
                                data-preview
                                className="select-text whitespace-pre-wrap rounded-sm bg-muted px-4 py-3 [overflow-wrap:anywhere] sm:ml-[116px]"
                              >
                                {prompt}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="mt-1 space-y-3 data-[empty=true]:mt-6" data-empty={!items.length}>
            {blocks.map((block, i) => {
              if (block.kind !== "paragraph" && block.kind !== "labelled") return null;
              const labelled = block.kind === "labelled";
              const healthy = labelled && block.label === "Looks healthy";
              const Glyph = healthy ? Icon.status : Info;
              return (
                <div key={i} className="flex items-start gap-2 first:border-t first:pt-4">
                  <Glyph
                    className={
                      healthy
                        ? "mt-0.5 shrink-0 text-success"
                        : "mt-0.5 shrink-0 text-muted-foreground"
                    }
                    size={15}
                  />
                  <div className="gap-3 sm:flex">
                    {labelled && <h3 className="w-[104px] shrink-0 font-medium">{block.label}</h3>}
                    <p className="whitespace-pre-wrap text-muted-foreground">
                      {labelled ? block.text : block.lines.join("\n")}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </article>
      </div>
    </section>
  );
}
