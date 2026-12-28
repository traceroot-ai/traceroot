import { ShieldAlert } from "lucide-react";

export const REPAIR_RISK_DOCS_URL =
  "https://traceroot.ai/docs/evals/repairs#security-and-the-sandbox-network";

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
          Repair sandboxes can reach GitHub, and how far their network reaches beyond that depends
          on the sandbox provider. The original case comes from this trace, and the model that makes
          the change reads it. A trace carrying planted instructions could steer that model to send
          your repository&apos;s source out of the sandbox.
        </p>
        <p>
          Start repairs only from traces whose content you trust. While the sandbox can reach
          GitHub, TraceRoot makes no change for your repository: the attempt reproduces the failure
          and stops as blocked before the model runs.
        </p>
        <a
          href={REPAIR_RISK_DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="w-fit text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          Read about the sandbox network
        </a>
      </div>
    </div>
  );
}
