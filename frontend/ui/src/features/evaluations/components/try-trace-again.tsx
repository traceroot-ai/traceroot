"use client";

import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Checks again for a result's trace that is missing or failed to load, from the trace panel. */
export function TryTraceAgain({
  trace,
  name,
}: {
  trace: { isFetching: boolean; refetch: () => unknown };
  /** Which trace, for screen readers, where the panel compares two. */
  name?: string;
}) {
  return (
    <Button
      variant="outline"
      className="h-7 shrink-0 gap-1.5 text-[12px]"
      aria-label={name && `Try again: ${name}`}
      disabled={trace.isFetching}
      onClick={() => void trace.refetch()}
    >
      {trace.isFetching && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
      Try again
    </Button>
  );
}
