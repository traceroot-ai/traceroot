"use client";

import { use, useEffect, useState } from "react";
import type { TraceSnapshot } from "@/lib/trace-snapshot";

export default function SharedTrace({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [snapshot, setSnapshot] = useState<TraceSnapshot | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/public/trace-snapshots/${encodeURIComponent(token)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error("Unavailable");
        setSnapshot(await res.json());
      })
      .catch(() => {
        if (!controller.signal.aborted) setMissing(true);
      });
    return () => controller.abort();
  }, [token]);
  if (missing) return <main className="p-8">Snapshot unavailable or expired.</main>;
  if (!snapshot) return <main className="p-8">Loading snapshot…</main>;
  const times = snapshot.spans.map((s) => Date.parse(s.start ?? "")).filter(Number.isFinite);
  const parsedStart = Date.parse(snapshot.start ?? "");
  const start = Number.isFinite(parsedStart) ? parsedStart : times.length ? Math.min(...times) : 0;
  const end = Math.max(
    start,
    ...snapshot.spans.map((s) => Date.parse(s.end ?? s.start ?? "")).filter(Number.isFinite),
  );
  const duration = Math.max(1, end - start);
  return (
    <main className="mx-auto max-w-5xl space-y-5 p-6">
      <header>
        <p className="text-sm text-muted-foreground">TraceRoot · Read-only snapshot</p>
        <h1 className="text-2xl font-semibold">Trace timeline</h1>
        <p>
          {snapshot.start ? new Date(snapshot.start).toLocaleString() : "Start unavailable"} ·{" "}
          {snapshot.spans.length} spans
        </p>
      </header>
      <div className="space-y-2" aria-label="Span timeline">
        {snapshot.spans.map((span) => {
          const offset = Math.max(0, Date.parse(span.start ?? "") - start || 0);
          const length = Math.max(
            0,
            Date.parse(span.end ?? span.start ?? "") - start - offset || 0,
          );
          return (
            <div key={span.id} className="grid grid-cols-[10rem_1fr] items-center gap-3 text-sm">
              <span>
                #{span.id} {span.kind} {span.error ? "· Error" : ""}
              </span>
              <div className="relative h-5 rounded bg-muted" title={`${length} ms`}>
                <div
                  className={`absolute h-5 rounded ${span.error ? "bg-red-500" : "bg-blue-500"}`}
                  style={{
                    left: `${Math.min(100, (offset / duration) * 100)}%`,
                    width: `${Math.min(100 - (offset / duration) * 100, Math.max(0.5, (length / duration) * 100))}%`,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </main>
  );
}
