import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import type { ScorerMethod, ScorerSource } from "./types";

export const sourceLabel = (source: ScorerSource) => (source === "sdk" ? "SDK" : "Detector");
export const methodLabel = (method: ScorerMethod) =>
  ({ code: "Code", llm_judge: "LLM judge", mixed: "Mixed", unknown: "Not reported" })[method];

export function ScorerMethodBadge({ method }: { method: ScorerMethod }) {
  return <Badge variant="outline">{methodLabel(method)}</Badge>;
}

export function ScorerNotice({
  children,
  warning = false,
}: {
  children: ReactNode;
  warning?: boolean;
}) {
  return (
    <div
      className={`border-b px-4 py-2 text-[12px] ${warning ? "border-warning-border bg-warning-soft text-warning" : "border-border bg-muted/40 text-muted-foreground"}`}
    >
      {children}
    </div>
  );
}

export function ScorerEmpty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-12 text-center text-[13px] text-muted-foreground">{children}</div>;
}

export function ReportedValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 border-b border-border py-3 sm:grid-cols-[150px_minmax(0,1fr)]">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

export function ScorerCode({ children }: { children: string }) {
  return (
    <pre className="max-h-[24rem] overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-muted/30 p-3 font-mono text-[12px]">
      {children}
    </pre>
  );
}

export function formatObservedAt(value: string | null) {
  if (!value) return "Not observed";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not reported" : date.toLocaleString();
}
