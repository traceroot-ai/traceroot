"use client";

import Link from "next/link";
import type { SignalSource } from "@traceroot/core/signals";
import { FIRST_LOOK_NOTICE } from "@traceroot/core/loops/pure";
import { cn } from "@/lib/utils";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { useLayout } from "@/components/layout/layout-context";
import { FoundInRuns } from "@/features/loops/components/found-in-runs";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TonePillButton } from "@/features/alerts/components/tone-pill";

/**
 * What a signal's hits are: the traces a detector found affected, or the example
 * traces a Loop's runs cited (never every trace that had the problem).
 */
export function hitNoun(source: SignalSource): "affected" | "example" {
  return source.kind === "detector" ? "affected" : "example";
}

/**
 * The Signals list's Detector name cell: the detector's name, the Loop that
 * recorded the signal (its hidden detector has no name to show), or that the
 * Loop was deleted.
 */
export function SignalSourceCell({
  projectId,
  source,
  detectorName,
}: {
  projectId: string;
  source: SignalSource;
  detectorName: string | null;
}) {
  switch (source.kind) {
    case "loop": {
      const link = (
        <FoundByLoopLink
          projectId={projectId}
          loop={{ id: source.loopId, name: source.loopName }}
          label={source.loopName}
          onClick={(e) => e.stopPropagation()}
          className="flex max-w-[12rem] items-center gap-1 hover:underline"
        />
      );
      if (!source.bySystem) return link;
      return (
        <div className="flex items-center gap-1.5">
          {link}
          <ByTraceRootPill />
        </div>
      );
    }
    case "deleted_loop":
      return <div className="max-w-[12rem] truncate text-muted-foreground">Deleted loop</div>;
    case "detector":
      return <>{detectorName ?? "—"}</>;
  }
}

/**
 * The signal panel's provenance line: the Loop that recorded the signal and the
 * runs that found it, or that the Loop was deleted. A detector's signal has none.
 */
export function SignalSourceSummary({
  projectId,
  source,
  signalId,
}: {
  projectId: string;
  source: SignalSource;
  signalId: string;
}) {
  switch (source.kind) {
    case "loop": {
      const loop = { id: source.loopId, name: source.loopName };
      return (
        <div className="flex flex-wrap items-center gap-x-1.5 px-3 pb-2.5 text-[12px] text-muted-foreground">
          <FoundByLoopLink
            projectId={projectId}
            loop={loop}
            className="inline-flex max-w-full items-center gap-1 text-foreground hover:underline"
          />
          {source.bySystem && <ByTraceRootPill />}
          <FoundInRuns projectId={projectId} loop={loop} signalId={signalId} />
        </div>
      );
    }
    case "deleted_loop":
      return (
        <p className="px-3 pb-2.5 text-[12px] text-muted-foreground">Found by a deleted loop</p>
      );
    case "detector":
      return null;
  }
}

/** "By TraceRoot" beside a Loop TraceRoot set up; it opens what that means. */
function ByTraceRootPill() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <TonePillButton
          tone="neutral"
          className="shrink-0"
          // The pill sits in a clickable table row; opening the note must not open the signal.
          onClick={(e) => e.stopPropagation()}
        >
          By TraceRoot
        </TonePillButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3" onClick={(e) => e.stopPropagation()}>
        <p className="text-[12px] leading-relaxed text-muted-foreground">{FIRST_LOOK_NOTICE}</p>
      </PopoverContent>
    </Popover>
  );
}

/**
 * "Found by loop <name>" (or the given label), linking to the Loop that recorded a
 * signal; a long name truncates. Where loops are switched off the Loop's page is not
 * found, so the name is plain text.
 */
function FoundByLoopLink({
  projectId,
  loop,
  label = `Found by loop ${loop.name}`,
  className,
  onClick,
}: {
  projectId: string;
  loop: { id: string; name: string };
  label?: string;
  className?: string;
  onClick?: (e: React.MouseEvent) => void;
}) {
  const { loopsEnabled } = useLayout();
  const content = (
    <>
      <DOMAIN_ICONS.loop className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{label}</span>
    </>
  );
  const title = `Found by loop ${loop.name}`;
  const classes = className ?? "inline-flex max-w-full items-center gap-1 hover:underline";
  if (!loopsEnabled) {
    return (
      <span title={title} className={cn(classes, "hover:no-underline")}>
        {content}
      </span>
    );
  }
  return (
    <Link
      href={`/projects/${projectId}/loops/${loop.id}`}
      onClick={onClick}
      title={title}
      className={classes}
    >
      {content}
    </Link>
  );
}
