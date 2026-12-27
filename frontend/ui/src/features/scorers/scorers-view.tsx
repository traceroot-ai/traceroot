"use client";

import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { PageHeader } from "@/components/layout/page-header";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { Table, THead, TRHead, Th, TBody, TR, Td, TableEmpty } from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useScorerCatalog } from "./hooks";
import {
  formatObservedAt,
  ScorerEmpty,
  ScorerMethodBadge,
  ScorerNotice,
  sourceLabel,
} from "./components";

const selectClass = "h-8 rounded border border-border bg-background px-2 text-[12px]";

export function ScorersView({ projectId }: { projectId: string }) {
  const params = useSearchParams();
  const initialSource = params.get("source");
  const [source, setSource] = React.useState(
    initialSource === "sdk" || initialSource === "detector" ? initialSource : "",
  );
  const [method, setMethod] = React.useState("");
  const [search, setSearch] = React.useState(params.get("search") ?? "");
  const [pages, setPages] = React.useState<Array<string | null>>([null]);
  const filters = { source, method, search, cursor: pages[pages.length - 1] };
  const query = useScorerCatalog(projectId, filters);
  function filter(update: () => void) {
    update();
    setPages([null]);
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col text-[13px]">
      <ProjectBreadcrumb projectId={projectId} />
      <PageHeader title="Scorers" />
      <ScorerNotice>
        Checks reported by SDK evaluations and used by detectors. Author SDK checks in code and
        detector criteria in the detector editor.
      </ScorerNotice>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <Input
          aria-label="Search scorers"
          maxLength={200}
          placeholder="Search scorers…"
          className="h-8 min-w-44 flex-1 text-[12px] sm:max-w-sm"
          value={search}
          onChange={(e) => filter(() => setSearch(e.target.value))}
        />
        <select
          aria-label="Scorer source"
          className={selectClass}
          value={source}
          onChange={(e) => filter(() => setSource(e.target.value))}
        >
          <option value="">All sources</option>
          <option value="sdk">SDK</option>
          <option value="detector">Detector</option>
        </select>
        <select
          aria-label="Scorer method"
          className={selectClass}
          value={method}
          onChange={(e) => filter(() => setMethod(e.target.value))}
        >
          <option value="">All methods</option>
          <option value="code">Code</option>
          <option value="llm_judge">LLM judge</option>
          <option value="unknown">Not reported</option>
          <option value="mixed">Mixed</option>
        </select>
      </div>
      {query.data?.meta.windowed && (
        <ScorerNotice warning>
          Showing a bounded window of observed activity. Older checks or history may be outside this
          window.
        </ScorerNotice>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {query.isLoading ? (
          <ScorerEmpty>Loading scorers…</ScorerEmpty>
        ) : query.error ? (
          <ScorerEmpty>
            <p>Could not load scorers.</p>
            <Button variant="outline" size="sm" className="mt-3" onClick={() => query.refetch()}>
              Retry
            </Button>
          </ScorerEmpty>
        ) : (
          <Table>
            <THead>
              <TRHead>
                <Th>Check</Th>
                <Th>Source</Th>
                <Th>Method</Th>
                <Th>Latest observed version</Th>
                <Th>Required inputs</Th>
                <Th>Last used</Th>
              </TRHead>
            </THead>
            <TBody>
              {query.data?.data.length ? (
                query.data.data.map((entry) => (
                  <TR key={`${entry.source}:${entry.id}`}>
                    <Td>
                      <Link className="font-medium hover:underline" href={entry.href}>
                        {entry.name}
                      </Link>
                      {!entry.sourceAvailable && (
                        <span className="ml-2 text-muted-foreground">Source unavailable</span>
                      )}
                    </Td>
                    <Td>{sourceLabel(entry.source)}</Td>
                    <Td>
                      <ScorerMethodBadge method={entry.method} />
                    </Td>
                    <Td>
                      {entry.latestVersion ??
                        (entry.source === "detector" ? "Current configuration" : "Not reported")}
                    </Td>
                    <Td className="max-w-64 truncate" title={entry.requiredInputs?.join(", ")}>
                      {entry.requiredInputs === null
                        ? "Not reported"
                        : entry.requiredInputs.length
                          ? entry.requiredInputs.join(", ")
                          : "None declared"}
                    </Td>
                    <Td className="text-muted-foreground">{formatObservedAt(entry.lastUsed)}</Td>
                  </TR>
                ))
              ) : (
                <TableEmpty colSpan={6}>
                  No checks match these filters. SDK checks appear after a reported evaluation;
                  detector criteria appear from existing detectors.
                </TableEmpty>
              )}
            </TBody>
          </Table>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-2">
        <span className="mr-auto text-[12px] text-muted-foreground">Page {pages.length}</span>
        <Button
          variant="outline"
          size="sm"
          disabled={pages.length === 1 || query.isFetching}
          onClick={() => setPages((p) => p.slice(0, -1))}
        >
          Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!query.data?.meta.nextCursor || query.isFetching || !!query.error}
          onClick={() => {
            const next = query.data?.meta.nextCursor;
            if (next) setPages((p) => [...p, next]);
          }}
        >
          Next
        </Button>
      </div>
    </div>
  );
}
