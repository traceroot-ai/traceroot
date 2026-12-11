"use client";

import { useId, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * A collapsible box of the span detail panel in diff mode: the same chrome as the panel's
 * Input / Output / Metadata boxes. The title is the toggle; the box is a region named by
 * it.
 */
export function DiffBox({
  title,
  defaultOpen = true,
  flush = false,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  /** The body runs to the box's edges (a table with its own cell padding). */
  flush?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const titleId = useId();
  return (
    <section
      data-diff-box
      aria-labelledby={titleId}
      className="overflow-hidden rounded-md border border-border"
    >
      <div className="flex w-full items-center justify-between gap-2 border-b border-border px-2.5 py-1.5 transition-colors hover:bg-muted">
        <button
          id={titleId}
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
          )}
          <span className="text-xs font-medium text-foreground">{title}</span>
        </button>
      </div>
      {open && (
        <div className={cn("bg-background text-[12px]", !flush && "px-2.5 py-2")}>{children}</div>
      )}
    </section>
  );
}
