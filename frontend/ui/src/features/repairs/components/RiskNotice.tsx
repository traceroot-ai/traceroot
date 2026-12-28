import { ShieldAlert } from "lucide-react";

/** What a member should know before starting a repair; shown beside the start button. */
export function RiskNotice() {
  return (
    <div
      role="note"
      aria-label="Repair risk"
      className="flex gap-2 rounded border border-warning-border bg-warning-soft p-3 text-[12px] text-foreground"
    >
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <div className="flex flex-col gap-1">
        <p>
          Repair sandboxes can reach GitHub: <code>github.com</code>, <code>*.github.com</code> and{" "}
          <code>*.githubusercontent.com</code>. The original case comes from this trace, and the
          model that makes the change reads it. A trace carrying planted instructions could steer
          that model to send your repository&apos;s source to those hosts.
        </p>
        <p>
          Start repairs only from traces whose content you trust. While the sandbox can reach
          GitHub, TraceRoot makes no change for repositories other than this deployment&apos;s own
          test fixtures: those attempts stop as blocked before the model runs.
        </p>
      </div>
    </div>
  );
}
