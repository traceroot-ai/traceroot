"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { ChevronRight, ExternalLink, Eye, EyeOff } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { AlertSeverityBadge } from "@/features/alerts/components/alert-severity-badge";
import { DashboardPreview } from "./dashboard-preview";
import { CHART_TILE_ASPECT } from "./preview-constants";
import {
  resourceTypeWords,
  type ChangePreview,
  type DetectorPrompt,
  type ReceiptRow,
  type ResourceCardBody,
  type ResourceCardModel,
} from "../lib/resource-card";

// Loaded dynamically because the preview pulls in the dashboards renderers —
// and with them recharts — while this card sits in the assistant panel, which
// every page's layout mounts. A static import would drag the charting library
// into the shared layout chunk; the dynamic edge keeps it in its own chunk,
// fetched only when a widget card actually has a chart to draw. The loading
// placeholder mirrors the preview's aspect frame so the transcript doesn't
// jump when the module arrives.
const WidgetChartPreview = dynamic(
  () => import("./widget-chart-preview").then((mod) => mod.WidgetChartPreview),
  {
    ssr: false,
    loading: () => <div className="min-w-0" style={{ aspectRatio: CHART_TILE_ASPECT }} />,
  },
);

// The alert chart pulls in recharts the same way, so it takes the same edge.
const AlertChartPreview = dynamic(
  () => import("./alert-chart-preview").then((mod) => mod.AlertChartPreview),
  {
    ssr: false,
    loading: () => <div className="min-w-0" style={{ aspectRatio: CHART_TILE_ASPECT }} />,
  },
);

/**
 * The card for a resource the agent created, changed or deleted (or, marked
 * proposed, one it wants to), shown in the transcript where the plain tool
 * line would otherwise be.
 *
 * The card IS the bubble: the resource itself — a widget's chart, a
 * dashboard scaled down, a detector's prompt, an alert's chart — comes first, and one footer row
 * names it. The footer's title opens a definition panel with what the card
 * would otherwise have to say up front (the spec chips, a description), so
 * the picture is never pushed down by its own caption. Nothing here decides
 * anything: a proposal's create/skip lives in the composer, not the card. The
 * panel is also the narrowest surface in the app, so the footer truncates and
 * the body wraps — nothing is allowed to set the card's width.
 */

function Chips({ chips }: { chips: string[] }) {
  if (chips.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {chips.map((chip, index) => (
        // Keyed by index: chips are model-supplied text and can repeat (two
        // identical trigger conditions), and the list never reorders.
        // Badges are single-line by default; a spec value can be long enough
        // to need two, and wrapping beats widening the panel.
        <Badge key={index} variant="outline" className="whitespace-normal [overflow-wrap:anywhere]">
          {chip}
        </Badge>
      ))}
    </div>
  );
}

/**
 * A custom prompt long enough to need the clamp. Measured on the text rather
 * than the layout — a line-count/length heuristic agrees closely enough with
 * the rendered height for a "Show more" affordance, and it works before paint.
 */
const PROMPT_CLAMP_LINES = 6;
const PROMPT_CLAMP_CHARS = 400;

function promptNeedsClamp(text: string): boolean {
  return text.split("\n").length > PROMPT_CLAMP_LINES || text.length > PROMPT_CLAMP_CHARS;
}

/**
 * The prompt is what a detector IS, so the card shows it: the call's own
 * instructions in a monospace block — clamped to a few lines behind a
 * Show more toggle when long — or one line naming the standard template
 * prompt the call adopted by omitting its own.
 */
function DetectorPromptBlock({ prompt }: { prompt: DetectorPrompt }) {
  const [expanded, setExpanded] = useState(false);
  if (prompt.kind === "standard") {
    return (
      <p className="text-[12px] text-muted-foreground">
        Uses the standard {prompt.templateLabel} prompt
      </p>
    );
  }
  const clampable = promptNeedsClamp(prompt.text);
  const promptClasses = [
    "whitespace-pre-wrap break-words rounded-sm bg-muted px-1.5 py-1 font-mono text-[12px] leading-relaxed text-foreground/80 [overflow-wrap:anywhere]",
    clampable && !expanded ? "line-clamp-6" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="space-y-0.5">
      <pre className={promptClasses}>{prompt.text}</pre>
      {clampable && (
        <button
          type="button"
          className="text-[12px] font-medium text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** Label/value rows: a project or test case receipt's body, or an alert read's facts. */
function ReceiptRows({ rows }: { rows: ReceiptRow[] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[12px]">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="text-muted-foreground/70">{row.label}</dt>
          <dd
            className={cn(
              "min-w-0 break-words font-mono text-[12px] text-foreground/70 [overflow-wrap:anywhere]",
              row.verbatim && "whitespace-pre-wrap",
            )}
          >
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** What an edit card pictures beside its change chips, if anything. */
function changePreview(preview: ChangePreview, resourceId: string): ReactNode {
  switch (preview.kind) {
    case "widget":
      return (
        <WidgetChartPreview
          projectId={preview.chart.projectId}
          widgetId={resourceId}
          spec={preview.chart.spec}
          rangeId={preview.chart.range.id}
          bounds={preview.chart.bounds}
        />
      );
    case "alert":
      return <AlertChartPreview chart={preview.chart} />;
    case "prompt":
      return <DetectorPromptBlock prompt={preview.prompt} />;
  }
}

/**
 * The body: the resource itself, or null when there is nothing to picture —
 * a widget with no chart to draw, a detector with no prompt to show, a
 * dashboard with no tiles, an alert with no runnable rule, an empty
 * receipt. The chips that describe a widget, detector or alert are not
 * body; they live in the definition panel. An edit's change chips ARE its
 * body — the changes are what the user judges — under whatever it can
 * picture of them; a delete's body is the reason the model gave, quoted, and
 * what goes with the resource.
 */
function cardBody(body: ResourceCardBody, resourceId: string): ReactNode | null {
  switch (body.kind) {
    case "changes":
      if (body.preview === null && body.chips.length === 0) return null;
      return (
        <div className="space-y-1.5">
          {body.preview !== null && changePreview(body.preview, resourceId)}
          <Chips chips={body.chips} />
        </div>
      );
    case "delete":
      return (
        <div className="space-y-0.5 text-[12px]">
          <p className="break-words italic text-foreground/80 [overflow-wrap:anywhere]">
            {`“${body.reason}”`}
          </p>
          {body.cascade !== null && <p className="text-muted-foreground">{body.cascade}</p>}
        </div>
      );
    case "widget":
      if (body.chart === null) return null;
      return (
        <WidgetChartPreview
          projectId={body.chart.projectId}
          widgetId={resourceId}
          spec={body.chart.spec}
          rangeId={body.chart.range.id}
          bounds={body.chart.bounds}
        />
      );
    case "notice":
      // A read that did not answer the widget — a feed, or a reason it
      // failed — says so in one line instead of drawing a broken chart.
      return (
        <p className="break-words text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
          {body.text}
        </p>
      );
    case "detector":
      return body.prompt === null ? null : <DetectorPromptBlock prompt={body.prompt} />;
    case "alert":
      // The chart the alert form previews — the rule over the page's window
      // with the threshold across it — is what the user judges.
      return body.chart === null ? null : <AlertChartPreview chart={body.chart} />;
    case "receipt":
      return body.rows.length === 0 ? null : <ReceiptRows rows={body.rows} />;
    case "dashboard":
      // With no tiles — the transcript created no widgets, or the dashboard
      // was reused and its placements are unknowable — there is nothing to
      // shrink, and the card stands on its footer (plus the description a
      // reused one carries, in the definition panel). The preview's frame is
      // light and imports statically; its tile bodies load dynamically.
      return body.tiles.length === 0 ? null : <DashboardPreview tiles={body.tiles} />;
  }
}

/** True when the body is a picture the footer can hide: a chart or a dashboard. */
function hasPreview(body: ResourceCardBody): boolean {
  return (
    (body.kind === "widget" && body.chart !== null) ||
    (body.kind === "alert" && body.chart !== null) ||
    (body.kind === "dashboard" && body.tiles.length > 0) ||
    (body.kind === "changes" && body.preview !== null && body.preview.kind !== "prompt")
  );
}

/**
 * The chips a widget, detector or alert is defined by, and the ones a delete
 * shows of the resource it would remove; a receipt or dashboard has none,
 * and an edit's chips are its body rather than its definition.
 */
function definitionChips(body: ResourceCardBody): string[] {
  return body.kind === "widget" ||
    body.kind === "detector" ||
    body.kind === "alert" ||
    body.kind === "delete" ||
    body.kind === "notice"
    ? body.chips
    : [];
}

/** How the footer badges each outcome. */
const OUTCOME_LABELS: Record<NonNullable<ResourceCardModel["outcome"]>, string> = {
  updated: "Updated",
  deleted: "Deleted",
  saved: "Saved",
  already_saved: "Already saved",
};

const iconActionClasses =
  "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-muted hover:text-foreground";

export function ResourceCard({
  model,
  proposed = false,
}: {
  model: ResourceCardModel;
  /** True on the card of a write the agent has proposed but not run: the
   *  footer meta says so, since the card is otherwise the receipt's twin. */
  proposed?: boolean;
}) {
  const [definitionOpen, setDefinitionOpen] = useState(model.definitionOpen === true);
  const [previewHidden, setPreviewHidden] = useState(false);

  const body = cardBody(model.body, model.resourceId);
  const previewable = hasPreview(model.body);
  const bodyShown = body !== null && !(previewable && previewHidden);

  const chips = definitionChips(model.body);
  const facts = model.facts ?? [];
  const hasDefinition = chips.length > 0 || facts.length > 0 || model.description !== undefined;

  const meta = (proposed ? ["Proposed", ...model.meta] : model.meta).join(" · ");
  const previewLabel = previewHidden ? "Show preview" : "Hide preview";

  return (
    <Card
      className={cn(
        "max-w-full overflow-hidden bg-card",
        model.destructive === true ? "border-destructive" : "border-border",
      )}
    >
      {bodyShown && <div className="px-2.5 py-2">{body}</div>}

      <div
        className={cn(
          "flex items-center gap-1.5 px-2.5 py-1",
          bodyShown && "border-t border-border",
        )}
      >
        {hasDefinition ? (
          <button
            type="button"
            aria-expanded={definitionOpen}
            onClick={() => setDefinitionOpen((open) => !open)}
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1 text-left text-xs font-medium hover:opacity-80",
              model.destructive === true ? "text-destructive" : "text-foreground",
            )}
          >
            <ChevronRight
              className={cn(
                "h-3 w-3 shrink-0 text-muted-foreground/60 transition-transform duration-200",
                definitionOpen && "rotate-90",
              )}
            />
            <span className="truncate">{model.title}</span>
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {model.title}
          </span>
        )}
        {/* A fresh create needs no badge — the card itself is the receipt. A
            reused row is the one surprising outcome, so only that gets labeled;
            an update or delete receipt says which it is. A test case's card
            is titled by its dataset, so its receipt says Saved — or Already
            saved, its own words for the reused answer. */}
        {!model.created && model.outcome === undefined && (
          <Badge variant="default" className="shrink-0">
            Reused
          </Badge>
        )}
        {model.outcome !== undefined && (
          <Badge
            variant={model.outcome === "already_saved" ? "default" : "outline"}
            className="shrink-0"
          >
            {OUTCOME_LABELS[model.outcome]}
          </Badge>
        )}
        {/* An alert's state, as the alerts page badges it. A create proposal
            never carries one — its rule has no state yet — but an edit of a
            live alert does, so the user sees what the edit's reset clears. */}
        {model.badge !== undefined && <AlertSeverityBadge {...model.badge} />}
        <span className="min-w-0 max-w-[45%] truncate text-[12px] text-muted-foreground/70">
          {meta}
        </span>
        {(model.href !== null || previewable) && (
          <TooltipProvider delayDuration={150}>
            <div className="flex shrink-0 items-center">
              {model.href !== null && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Link
                      href={model.href}
                      aria-label={
                        // A test case has no page of its own: its link opens
                        // the dataset that holds it, so it is named for that page.
                        model.resourceType === "test_case"
                          ? "Open dataset"
                          : `Open ${resourceTypeWords(model.resourceType)}`
                      }
                      className={iconActionClasses}
                    >
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  </TooltipTrigger>
                  <TooltipContent side="top">Open</TooltipContent>
                </Tooltip>
              )}
              {previewable && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={previewLabel}
                      className={cn(iconActionClasses, "p-0")}
                      onClick={() => setPreviewHidden((hidden) => !hidden)}
                    >
                      {previewHidden ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{previewLabel}</TooltipContent>
                </Tooltip>
              )}
            </div>
          </TooltipProvider>
        )}
      </div>

      {hasDefinition && definitionOpen && (
        <div className="space-y-1.5 border-t border-border px-2.5 py-2">
          {model.description !== undefined && (
            <p className="break-words text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
              {model.description}
            </p>
          )}
          <Chips chips={chips} />
          {facts.length > 0 && <ReceiptRows rows={facts} />}
        </div>
      )}
    </Card>
  );
}
