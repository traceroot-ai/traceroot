"use client";

import * as React from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Checks again for a result's trace that is missing or failed to load, from the trace panel. */
export function TryTraceAgain({
  trace,
  name,
  focusAfter,
}: {
  trace: { isFetching: boolean; refetch: () => unknown };
  /** Which trace, for screen readers, where the panel compares two. */
  name?: string;
  /** Where focus goes if the button goes away while it has it, as when the trace arrives. */
  focusAfter?: React.RefObject<HTMLElement | null>;
}) {
  const ref = React.useRef<HTMLButtonElement>(null);
  // Runs before the button leaves the page, while it still has focus.
  React.useLayoutEffect(() => {
    const button = ref.current;
    // Its element as it is when the button goes, which may not be in place yet on mount.
    const target = focusAfter;
    return () => {
      if (button && button === document.activeElement) target?.current?.focus();
    };
  }, [focusAfter]);
  return (
    <Button
      ref={ref}
      variant="outline"
      className="h-7 shrink-0 gap-1.5 text-[12px] aria-disabled:pointer-events-none aria-disabled:opacity-50"
      aria-label={name && `Try again: ${name}`}
      // Marked, not disabled, while it checks: a browser moves focus off a disabled button.
      aria-disabled={trace.isFetching || undefined}
      onClick={() => {
        if (!trace.isFetching) void trace.refetch();
      }}
    >
      {trace.isFetching && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
      Try again
    </Button>
  );
}
