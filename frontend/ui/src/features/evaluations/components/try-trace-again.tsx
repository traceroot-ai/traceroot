"use client";

import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Checks again for a result's missing trace, from the trace panel's header. */
export function TryTraceAgain({
  trace,
}: {
  trace: { isFetching: boolean; refetch: () => unknown };
}) {
  return (
    <Button
      variant="outline"
      className="h-7 shrink-0 gap-1.5 text-[12px]"
      disabled={trace.isFetching}
      onClick={() => void trace.refetch()}
    >
      {trace.isFetching && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
      Try again
    </Button>
  );
}
