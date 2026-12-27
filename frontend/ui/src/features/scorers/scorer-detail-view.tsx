"use client";

import * as React from "react";
import Link from "next/link";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { PageBackHeader } from "@/features/dashboards/components/PageBackHeader";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Table, THead, TRHead, Th, TBody, TR, Td, TableEmpty } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useScorerCatalogDetail } from "./hooks";
import {
  ScorerCode,
  ScorerEmpty,
  ScorerMethodBadge,
  ScorerNotice,
  ReportedValue,
  formatObservedAt,
  sourceLabel,
} from "./components";
import type { ScorerCatalogResult, ScorerSource } from "./types";

function resultValue(result: ScorerCatalogResult) {
  if (
    result.value === null ||
    (result.kind === "replay" && (result.status !== "completed" || result.error))
  )
    return "—";
  if (result.kind === "replay" && typeof result.value === "boolean")
    return result.value ? "Issue found" : "No issue found";
  return String(result.value);
}

export function ScorerDetailView({
  projectId,
  source,
  id,
}: {
  projectId: string;
  source: ScorerSource;
  id: string;
}) {
  const query = useScorerCatalogDetail(projectId, source, id);
  const [tab, setTab] = React.useState("definition");
  const [versionId, setVersionId] = React.useState<string | null>(null);
  const detail = query.data?.data;
  const version = detail?.versions.find((v) => v.id === versionId) ?? detail?.versions[0];
  const detectorLink = detail?.usageLinks.find((l) => l.kind === "detector");

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col text-[13px]">
      <ProjectBreadcrumb projectId={projectId} />
      <PageBackHeader
        backHref={`/projects/${projectId}/scorers`}
        backLabel="Scorers"
        title={detail?.name ?? "Scorer"}
      />
      {query.isLoading ? (
        <ScorerEmpty>Loading scorer…</ScorerEmpty>
      ) : query.error || !detail ? (
        <ScorerEmpty>
          <p>Scorer unavailable or you do not have access.</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => query.refetch()}>
            Retry
          </Button>
        </ScorerEmpty>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
            <Badge>{sourceLabel(detail.source)}</Badge>
            <ScorerMethodBadge method={detail.method} />
            <span className="mr-auto text-[12px] text-muted-foreground">
              Read-only definition and observed evidence
            </span>
            {detail.source === "sdk" ? (
              <a
                href="https://traceroot.ai/docs/evals/scorers"
                target="_blank"
                rel="noreferrer"
                className="text-[12px] underline"
              >
                SDK scorer docs
              </a>
            ) : detectorLink && detail.sourceAvailable ? (
              <Link className="text-[12px] underline" href={detectorLink.href}>
                View detector
              </Link>
            ) : (
              <span className="text-[12px] text-muted-foreground">Source detector unavailable</span>
            )}
          </div>
          {query.data?.meta.windowed && (
            <ScorerNotice warning>
              Observed history is windowed. This is not the complete lifetime history.
            </ScorerNotice>
          )}
          {detail.warnings.map((warning) => (
            <ScorerNotice warning key={warning}>
              {warning}
            </ScorerNotice>
          ))}
          {detail.source === "detector" && (
            <ScorerNotice>
              A detector finding means an issue was identified. It is not a passing quality score.
              Historical configuration is known only when it was captured.
            </ScorerNotice>
          )}
          <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
            <TabsList aria-label="Scorer details" className="shrink-0 overflow-x-auto px-2">
              <TabsTrigger value="definition">Definition</TabsTrigger>
              <TabsTrigger value="results">Results</TabsTrigger>
              <TabsTrigger value="usage">Used by</TabsTrigger>
              <TabsTrigger value="history">History</TabsTrigger>
            </TabsList>
            <div className="min-h-0 flex-1 overflow-auto">
              <TabsContent value="definition" className="mx-auto max-w-5xl px-4 pb-8">
                {!version ? (
                  <ScorerEmpty>
                    No definition was reported for these result observations.
                  </ScorerEmpty>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2 py-4">
                      <label htmlFor="scorer-version" className="text-muted-foreground">
                        Observed definition
                      </label>
                      <select
                        id="scorer-version"
                        className="min-w-0 max-w-full rounded border border-border bg-background px-2 py-1"
                        value={version.id}
                        onChange={(e) => setVersionId(e.target.value)}
                      >
                        {detail.versions.map((v, index) => (
                          <option key={v.id} value={v.id}>
                            {v.version ?? v.provenance} ·{" "}
                            {v.definitionHash?.slice(0, 10) ?? "no fingerprint"} · {index + 1}
                          </option>
                        ))}
                      </select>
                    </div>
                    <dl>
                      <ReportedValue label="Provenance">
                        {version.provenance.replaceAll("_", " ")}
                      </ReportedValue>
                      <ReportedValue label="Version">
                        {version.version ?? "Not reported"}
                      </ReportedValue>
                      <ReportedValue
                        label={
                          version.provenance === "current"
                            ? "Current fingerprint"
                            : version.provenance === "captured"
                              ? "Captured identity"
                              : "Definition fingerprint"
                        }
                      >
                        <span className="font-mono text-[12px]">
                          {version.definitionHash ?? "Not reported"}
                        </span>
                      </ReportedValue>
                      <ReportedValue label="Description">
                        {version.description ?? "Not reported"}
                      </ReportedValue>
                      <ReportedValue label="Required inputs">
                        {version.requiredInputs === null
                          ? "Not reported"
                          : version.requiredInputs.length
                            ? version.requiredInputs.join(", ")
                            : "None declared"}
                      </ReportedValue>
                      <ReportedValue label="Model">{version.model ?? "Not reported"}</ReportedValue>
                      <ReportedValue label="Observed at">
                        {formatObservedAt(version.reportedAt)}
                      </ReportedValue>
                    </dl>
                    <h2 className="mb-2 mt-6 font-medium">Emitted metrics</h2>
                    {version.metrics.length ? (
                      <div className="overflow-x-auto">
                        <Table>
                          <THead>
                            <TRHead>
                              <Th>Name</Th>
                              <Th>Type</Th>
                              <Th>Direction</Th>
                              <Th>Threshold</Th>
                            </TRHead>
                          </THead>
                          <TBody>
                            {version.metrics.map((m) => (
                              <TR key={m.name}>
                                <Td>{m.name}</Td>
                                <Td>{m.valueType ?? "Not reported"}</Td>
                                <Td>{m.direction ?? "Not reported"}</Td>
                                <Td>
                                  {m.threshold === null ? "Not reported" : String(m.threshold)}
                                </Td>
                              </TR>
                            ))}
                          </TBody>
                        </Table>
                      </div>
                    ) : (
                      <p className="text-muted-foreground">
                        No metrics declared. A detector’s raw identified decision is not an SDK
                        grading metric.
                      </p>
                    )}
                    <h2 className="mb-2 mt-6 font-medium">Check</h2>
                    {version.sourceCode !== null ? (
                      <>
                        <p className="mb-2 text-[12px] text-muted-foreground">
                          {version.language ?? "Language not reported"} · reported source
                        </p>
                        <ScorerCode>{version.sourceCode}</ScorerCode>
                      </>
                    ) : version.prompt !== null ? (
                      <ScorerCode>{version.prompt}</ScorerCode>
                    ) : version.messages !== null ? (
                      version.messages.map((message, index) => (
                        <div className="mb-3" key={index}>
                          <h3 className="mb-1 text-[12px] text-muted-foreground">{message.role}</h3>
                          <ScorerCode>{message.content}</ScorerCode>
                        </div>
                      ))
                    ) : (
                      <p className="text-muted-foreground">Code or prompt was not reported.</p>
                    )}
                    {version.configuration && (
                      <details className="mt-6">
                        <summary className="cursor-pointer text-muted-foreground">
                          {version.provenance === "current"
                            ? "Current configuration"
                            : "Captured configuration"}
                        </summary>
                        <div className="mt-2">
                          <ScorerCode>{JSON.stringify(version.configuration, null, 2)}</ScorerCode>
                        </div>
                      </details>
                    )}
                  </>
                )}
              </TabsContent>
              <TabsContent value="results">
                <div className="overflow-x-auto">
                  <Table>
                    <THead>
                      <TRHead>
                        <Th>Observed</Th>
                        <Th>Kind</Th>
                        <Th>Metric / decision</Th>
                        <Th>Value</Th>
                        <Th>Outcome</Th>
                        <Th>Evidence</Th>
                      </TRHead>
                    </THead>
                    <TBody>
                      {detail.results.length ? (
                        detail.results.map((r) => (
                          <TR key={`${r.kind}:${r.id}`}>
                            <Td className="text-muted-foreground">{formatObservedAt(r.at)}</Td>
                            <Td>{r.kind}</Td>
                            <Td>
                              {r.metricName ?? "Detector decision"}
                              <span className="block text-[11px] text-muted-foreground">
                                {r.version ?? "Version not reported"}
                              </span>
                            </Td>
                            <Td>{resultValue(r)}</Td>
                            <Td className="max-w-md whitespace-normal">
                              <Badge
                                variant={
                                  r.error
                                    ? "danger"
                                    : r.passed === false
                                      ? "danger"
                                      : r.passed === true
                                        ? "success"
                                        : "outline"
                                }
                              >
                                {r.kind === "replay" && r.status === "unavailable"
                                  ? "Unavailable"
                                  : r.error
                                    ? "Error"
                                    : r.kind === "replay"
                                      ? r.status
                                      : r.passed === true
                                        ? "Passed"
                                        : r.passed === false
                                          ? "Failed"
                                          : r.status}
                              </Badge>
                              {r.error && (
                                <p className="mt-1 break-words text-[12px] text-destructive">
                                  {r.error}
                                </p>
                              )}
                              {r.explanation && (
                                <p className="mt-1 break-words text-[12px] text-muted-foreground">
                                  {r.explanation}
                                </p>
                              )}
                              {r.attribution !== "exact" && (
                                <p className="mt-1 text-[11px] text-muted-foreground">
                                  {r.attribution === "ambiguous"
                                    ? "Definition attribution is ambiguous"
                                    : "Definition was not reported"}
                                </p>
                              )}
                            </Td>
                            <Td>
                              {r.href ? (
                                <Link className="underline" href={r.href}>
                                  Open evidence
                                </Link>
                              ) : (
                                "Not available"
                              )}
                            </Td>
                          </TR>
                        ))
                      ) : (
                        <TableEmpty colSpan={6}>No outcomes observed in this window.</TableEmpty>
                      )}
                    </TBody>
                  </Table>
                </div>
              </TabsContent>
              <TabsContent value="usage" className="p-4">
                <h2 className="mb-3 font-medium">Related workflows</h2>
                {detail.usageLinks.length ? (
                  <ul className="space-y-3">
                    {detail.usageLinks.map((link) => (
                      <li key={`${link.kind}:${link.id}`}>
                        <Link href={link.href} className="underline">
                          {link.label}
                        </Link>
                        <span className="ml-2 text-[12px] text-muted-foreground">{link.kind}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-muted-foreground">No usage links reported.</p>
                )}
              </TabsContent>
              <TabsContent value="history">
                <div className="overflow-x-auto">
                  <Table>
                    <THead>
                      <TRHead>
                        <Th>Observed</Th>
                        <Th>Version</Th>
                        <Th>Provenance</Th>
                        <Th>Fingerprint</Th>
                        <Th>Definition</Th>
                      </TRHead>
                    </THead>
                    <TBody>
                      {detail.versions.map((v) => (
                        <TR key={v.id}>
                          <Td>{formatObservedAt(v.reportedAt)}</Td>
                          <Td>{v.version ?? "Not reported"}</Td>
                          <Td>{v.provenance.replaceAll("_", " ")}</Td>
                          <Td
                            className="max-w-64 truncate font-mono"
                            title={v.definitionHash ?? undefined}
                          >
                            {v.definitionHash ?? "Not reported"}
                          </Td>
                          <Td>
                            <button
                              className="underline"
                              onClick={() => {
                                setVersionId(v.id);
                                setTab("definition");
                              }}
                            >
                              Inspect
                            </button>
                          </Td>
                        </TR>
                      ))}
                    </TBody>
                  </Table>
                </div>
              </TabsContent>
            </div>
          </Tabs>
        </>
      )}
    </div>
  );
}
