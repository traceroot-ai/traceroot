/** What a result's rebuilt trace says it is, in the trace panel's tags: rebuilt because the
 *  result emitted no telemetry, or because the trace it reported is `missing`. */
export function ReconstructedTraceTag({ missing = false }: { missing?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-warning-border bg-warning-soft px-2.5 py-1 text-xs text-warning">
      {missing
        ? "Reconstructed — this result's trace has expired or isn't ingested yet"
        : "Reconstructed — no telemetry was emitted for this result"}
    </span>
  );
}
