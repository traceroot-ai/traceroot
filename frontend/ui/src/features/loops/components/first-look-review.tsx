"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  FIRST_LOOK_COPY,
  firstLookFixPrompt,
  parseReport,
  plainReportText,
  reportItemText,
  reportItemTitle,
  type LoopRunDto,
  type ReportItem,
} from "@traceroot/core/loops/pure";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { CodeBlock } from "@/features/traces/components/GettingStarted/CodeBlock";
import { cn } from "@/lib/utils";

const COPY = FIRST_LOOK_COPY.review;

/** `#fix-3` → "3": the item a First look email's button opened. */
function targetItem(hash: string): string | null {
  return /^#fix-(\d{1,2})$/.exec(hash)?.[1] ?? null;
}

function ReviewItem({
  item,
  loopsUrl,
  targeted,
}: {
  item: ReportItem;
  loopsUrl: string;
  targeted: boolean;
}) {
  const [open, setOpen] = useState(false);
  const prompt = firstLookFixPrompt(item, loopsUrl);
  const body = reportItemText(item);
  return (
    <div
      id={`fix-${item.number}`}
      className={cn(
        "scroll-mt-4 rounded-md border border-border p-3",
        targeted && "border-primary ring-1 ring-primary",
      )}
    >
      <p className="font-medium text-foreground">{reportItemTitle(item)}</p>
      {body && <p className="mt-1 text-muted-foreground">{body}</p>}
      {item.fix.length > 0 && (
        <div className="mt-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12px] font-medium text-foreground">{COPY.fixPromptLabel}</span>
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2"
              aria-expanded={open}
              aria-controls={`fix-${item.number}-prompt`}
              onClick={() => setOpen((v) => !v)}
            >
              <ChevronRight
                className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")}
              />
              {open ? COPY.hideFixPrompt : COPY.showFixPrompt}
            </Button>
            <CopyButton
              value={prompt}
              label={COPY.copyFixPrompt}
              copiedLabel={COPY.copied}
              variant="default"
            />
          </div>
          <p className="mt-1 text-[12px] text-muted-foreground">{COPY.pasteHint}</p>
          {open && (
            <div id={`fix-${item.number}-prompt`} className="mt-2">
              <CodeBlock label={COPY.fixPromptLabel} value={prompt} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A First look run's review on its Loop page: the report's items, each with
 * its fix prompt folded and a button that copies it, the same prompt the
 * email's plain-text part carries. Shown for First look runs only.
 */
export function FirstLookReview({ run, projectId }: { run: LoopRunDto; projectId: string }) {
  const blocks = useMemo(() => parseReport(plainReportText(run.summary)), [run.summary]);
  const [target, setTarget] = useState<string | null>(null);
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
    const item = targetItem(window.location.hash);
    setTarget(item);
    if (item) document.getElementById(`fix-${item}`)?.scrollIntoView({ block: "start" });
  }, [blocks]);

  if (run.trigger !== "first_look" || blocks.length === 0) return null;
  const loopsUrl = `${origin}/projects/${projectId}/loops`;

  return (
    <section aria-label={COPY.title(run.seq)} className="border-b border-border px-4 py-4">
      <h2 className="text-[14px] font-medium text-foreground">{COPY.title(run.seq)}</h2>
      <div className="mt-3 max-w-[90ch] space-y-3">
        {blocks.map((block, i) => {
          switch (block.kind) {
            case "headline":
              return (
                <p key={i} className="font-medium text-foreground">
                  {block.text}
                </p>
              );
            case "heading":
              return null;
            case "item":
              return (
                <ReviewItem
                  key={i}
                  item={block.item}
                  loopsUrl={loopsUrl}
                  targeted={target === block.item.number}
                />
              );
            case "labelled":
              return (
                <p key={i} className="text-foreground">
                  <span className="font-medium">{block.label}:</span> {block.text}
                </p>
              );
            case "paragraph":
              return (
                <p key={i} className="text-muted-foreground">
                  {block.lines.join(" ")}
                </p>
              );
          }
        })}
      </div>
    </section>
  );
}
