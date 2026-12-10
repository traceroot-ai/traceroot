import type { ReactNode } from "react";

/** A line the loop page shows above its runs. */
export interface LoopNotice {
  tone: "warning" | "note" | "error";
  content: ReactNode;
}

const LINE_CLASS: Record<Exclude<LoopNotice["tone"], "warning">, string> = {
  note: "border-b border-border px-4 py-2 text-[12px] text-muted-foreground",
  error: "border-b border-border px-4 py-2 text-[12px] text-destructive",
};

/** Warnings share one strip on top; notes and errors follow as lines, in list order. */
export function LoopNoticeList({ notices }: { notices: LoopNotice[] }) {
  const warnings = notices.filter((n) => n.tone === "warning");
  const lines = notices.filter((n) => n.tone !== "warning");
  return (
    <>
      {warnings.length > 0 && (
        <div className="border-b border-warning-border bg-warning-soft px-3 py-2 text-[12px] text-warning">
          {warnings.map((n, i) => (
            <p key={i}>{n.content}</p>
          ))}
        </div>
      )}
      {lines.map((n, i) => (
        // The list's order is fixed, and two errors can share a text.
        <p
          key={i}
          role={n.tone === "error" ? "alert" : undefined}
          className={LINE_CLASS[n.tone as keyof typeof LINE_CLASS]}
        >
          {n.content}
        </p>
      ))}
    </>
  );
}
