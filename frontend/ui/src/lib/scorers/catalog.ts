import { createHash } from "node:crypto";
import type {
  ScorerCatalogDetail,
  ScorerCatalogEntry,
  ScorerCatalogMetric,
  ScorerCatalogResult,
  ScorerCatalogVersion,
  ScorerMethod,
  ScorerSource,
} from "@/features/scorers/types";

export interface CatalogManifest {
  runId: string;
  evaluationId: string;
  startedAt: Date;
  descriptor: unknown;
  definitionHash: string;
}

export interface CatalogOwner {
  key: string;
  name: string;
  version: string;
  definitionHash: string;
}

export interface CatalogScore {
  id: string;
  scorerName: string;
  scorerVersion: string;
  numericValue: number | null;
  boolValue: boolean | null;
  stringValue: string | null;
  passed: boolean | null;
  error: string | null;
  explanation: string | null;
  createTime: Date;
  runId: string;
  resultId: string;
  testCaseId: string;
  traceId: string | null;
  resultStatus: string;
  owners: CatalogOwner[];
}

export interface CatalogDetector {
  id: string;
  name: string;
  prompt: string | null;
  definitionHash?: string;
  outputSchema: unknown;
  template: string;
  detectionModel: string | null;
  detectionProvider: string | null;
  detectionSource: string | null;
  updateTime: Date;
}

export interface CatalogReplay {
  id: string;
  detectorId: string;
  detectorName: string;
  configurationHash: string;
  configuration: unknown;
  status: string;
  createTime: Date;
  sourceAvailable?: boolean;
}

export interface CatalogReplayCase {
  id: string;
  runId: string;
  detectorId: string;
  configurationHash: string;
  testCaseId: string;
  sourceTraceId: string | null;
  status: string;
  decision: unknown;
  error: string | null;
  createTime: Date;
}

export interface CatalogInput {
  manifests: CatalogManifest[];
  scores: CatalogScore[];
  detectors: CatalogDetector[];
  replays: CatalogReplay[];
  replayCases: CatalogReplayCase[];
  evaluationUsage?: Array<{ detectorId: string; evaluationRunId: string }>;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function strings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
}

function method(value: unknown): ScorerMethod {
  return value === "code" || value === "llm_judge" ? value : "unknown";
}

/** Stable safe route segment. Result-only observations cannot collide with definitions. */
export function catalogId(key: string, resultOnly = false): string {
  return Buffer.from(JSON.stringify([resultOnly ? "result" : "definition", key])).toString(
    "base64url",
  );
}

export function decodeCatalogId(id: string): { key: string; resultOnly: boolean } | null {
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(id)) return null;
  try {
    const [kind, key, ...extra] = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    if (
      (kind !== "definition" && kind !== "result") ||
      typeof key !== "string" ||
      !key ||
      extra.length ||
      catalogId(key, kind === "result") !== id
    )
      return null;
    return { key, resultOnly: kind === "result" };
  } catch {
    return null;
  }
}

export function catalogHref(projectId: string, source: ScorerSource, id: string): string {
  return `/projects/${encodeURIComponent(projectId)}/scorers/${source}/${id}`;
}

function metrics(descriptor: Record<string, unknown>): ScorerCatalogMetric[] {
  const declared =
    Array.isArray(descriptor.emitted_metrics) && descriptor.emitted_metrics.length
      ? descriptor.emitted_metrics
      : [descriptor];
  return declared.flatMap((raw) => {
    const metric = object(raw);
    return typeof metric.name === "string"
      ? [
          {
            name: metric.name,
            valueType: text(metric.value_type),
            direction: text(metric.direction),
            threshold: typeof metric.threshold === "number" ? metric.threshold : null,
          },
        ]
      : [];
  });
}

function reportedVersion(row: CatalogManifest): ScorerCatalogVersion {
  const d = object(row.descriptor);
  const name = text(d.name) ?? "Unknown scorer";
  const version = text(d.version);
  const messages = Array.isArray(d.messages)
    ? d.messages.flatMap((message) => {
        const m = object(message);
        return typeof m.role === "string" && typeof m.content === "string"
          ? [{ role: m.role, content: m.content }]
          : [];
      })
    : null;
  return {
    id: JSON.stringify([name, version, row.definitionHash]),
    name,
    version,
    definitionHash: row.definitionHash,
    provenance: "reported",
    method: method(d.scorer_type),
    reportedAt: row.startedAt.toISOString(),
    description: text(d.description),
    requiredInputs: strings(d.required_inputs),
    model: text(d.model),
    language: text(d.language),
    sourceCode: text(d.source),
    messages,
    prompt: null,
    metrics: metrics(d),
  };
}

function emptyVersion(name: string, at: Date): ScorerCatalogVersion {
  return {
    id: name,
    name,
    version: null,
    definitionHash: null,
    provenance: "result_only",
    method: "unknown",
    reportedAt: at.toISOString(),
    description: null,
    requiredInputs: null,
    model: null,
    language: null,
    sourceCode: null,
    messages: null,
    prompt: null,
    metrics: [],
  };
}

/** Pure adapter: no persistence writes, execution or pooled score averages. */
export function assembleCatalog(projectId: string, input: CatalogInput): ScorerCatalogDetail[] {
  const entries = new Map<string, ScorerCatalogDetail>();
  const projectPath = `/projects/${encodeURIComponent(projectId)}`;
  function ensure(source: ScorerSource, key: string, name: string, resultOnly = false) {
    const id = catalogId(key, resultOnly);
    const mapKey = `${source}:${id}`;
    let entry = entries.get(mapKey);
    if (!entry) {
      entry = {
        id,
        source,
        key,
        name,
        method: "unknown",
        latestVersion: null,
        lastUsed: null,
        definitionCount: 0,
        requiredInputs: null,
        sourceAvailable: source === "sdk" && !resultOnly,
        href: catalogHref(projectId, source, id),
        versions: [],
        results: [],
        usageLinks: [],
        warnings: [],
      };
      entries.set(mapKey, entry);
    }
    return entry;
  }
  function markUsed(entry: ScorerCatalogDetail, at: Date) {
    const iso = at.toISOString();
    if (!entry.lastUsed || iso > entry.lastUsed) entry.lastUsed = iso;
  }
  function version(entry: ScorerCatalogDetail, value: ScorerCatalogVersion) {
    const previous = entry.versions.find((v) => v.id === value.id);
    if (!previous) entry.versions.push(value);
    else if (value.reportedAt > previous.reportedAt) Object.assign(previous, value);
  }
  function link(entry: ScorerCatalogDetail, kind: "evaluation" | "detector" | "trace", id: string) {
    if (entry.usageLinks.some((l) => l.kind === kind && l.id === id)) return;
    const href =
      kind === "trace"
        ? `${projectPath}/traces?traceId=${encodeURIComponent(id)}`
        : `${projectPath}/${kind === "evaluation" ? "evaluations" : "detectors"}/${encodeURIComponent(id)}`;
    entry.usageLinks.push({ kind, id, label: id, href });
  }

  for (const manifest of input.manifests) {
    const d = object(manifest.descriptor);
    const name = text(d.name);
    if (!name) continue;
    const entry = ensure("sdk", text(d.key) || name, name);
    version(entry, reportedVersion(manifest));
    markUsed(entry, manifest.startedAt);
    link(entry, "evaluation", manifest.runId);
  }

  for (const score of input.scores) {
    // Owners come from this result's own immutable run manifest, not the latest
    // project-wide declaration of the same metric name.
    const owners = [...new Map(score.owners.map((o) => [JSON.stringify(o), o])).values()];
    const attribution = owners.length === 1 ? "exact" : owners.length > 1 ? "ambiguous" : "missing";
    const targets = owners.length
      ? [...new Set(owners.map((o) => ensure("sdk", o.key, o.name)))]
      : [ensure("sdk", score.scorerName, score.scorerName, true)];
    for (const entry of targets) {
      const owner = owners.length === 1 ? owners[0] : null;
      if (owner && !entry.versions.some((v) => v.definitionHash === owner.definitionHash)) {
        version(entry, {
          ...emptyVersion(owner.name, score.createTime),
          id: JSON.stringify([owner.name, owner.version, owner.definitionHash]),
          version: owner.version,
          definitionHash: owner.definitionHash,
          provenance: "reported",
        });
      }
      const reportedValue = score.numericValue ?? score.boolValue ?? score.stringValue;
      const value =
        typeof reportedValue === "number" && !Number.isFinite(reportedValue) ? null : reportedValue;
      const judged = score.error === null && value !== null;
      const result: ScorerCatalogResult = {
        id: score.id,
        kind: "evaluation",
        metricName: score.scorerName,
        version: score.scorerVersion,
        definitionHash: owner?.definitionHash ?? null,
        attribution,
        status:
          score.error !== null
            ? "errored"
            : !judged
              ? "not_scored"
              : score.passed === true
                ? "passed"
                : score.passed === false
                  ? "failed"
                  : "scored",
        value,
        passed: judged ? score.passed : null,
        error: score.error,
        explanation: score.explanation,
        at: score.createTime.toISOString(),
        runId: score.runId,
        testCaseId: score.testCaseId,
        sourceTraceId: score.traceId,
        href: `${projectPath}/evaluations/${encodeURIComponent(score.runId)}`,
      };
      entry.results.push(result);
      markUsed(entry, score.createTime);
      link(entry, "evaluation", score.runId);
      if (score.traceId) link(entry, "trace", score.traceId);
      if (attribution === "ambiguous")
        entry.warnings.push(
          "A reported metric matches multiple definitions in its run; attribution is ambiguous.",
        );
      if (attribution === "missing")
        entry.warnings.push(
          "No definition in this run declares this metric; this entry is an observation only.",
        );
    }
  }

  for (const detector of input.detectors) {
    const entry = ensure("detector", detector.id, detector.name);
    entry.sourceAvailable = true;
    const hash =
      detector.definitionHash ??
      createHash("sha256")
        .update(
          JSON.stringify(detector, (key, value) => (key === "updateTime" ? undefined : value)),
        )
        .digest("hex");
    version(entry, {
      ...emptyVersion(detector.name, detector.updateTime),
      id: `current:${hash}`,
      definitionHash: hash,
      provenance: "current",
      method: "llm_judge",
      prompt: detector.prompt,
      requiredInputs: ["trace"],
      model: detector.detectionModel,
      configuration: {
        template: detector.template,
        outputSchema: detector.outputSchema,
        detectionModel: detector.detectionModel,
        detectionProvider: detector.detectionProvider,
        detectionSource: detector.detectionSource,
      },
    });
    link(entry, "detector", detector.id);
    entry.warnings.push(
      "Current detector settings do not establish which configuration judged a historical production finding.",
    );
  }

  for (const replay of input.replays) {
    const entry = ensure("detector", replay.detectorId, replay.detectorName);
    if (replay.sourceAvailable) {
      entry.sourceAvailable = true;
      link(entry, "detector", replay.detectorId);
    }
    const config = object(replay.configuration);
    const detector = object(config.detector);
    version(entry, {
      ...emptyVersion(replay.detectorName, replay.createTime),
      id: `captured:${replay.configurationHash}`,
      version: replay.configurationHash,
      definitionHash: replay.configurationHash,
      provenance: "captured",
      method: "llm_judge",
      prompt: text(detector.prompt),
      requiredInputs: ["trace"],
      model: text(detector.detectionModel),
      configuration: config,
    });
    if (replay.status !== "queued") markUsed(entry, replay.createTime);
  }

  for (const replay of input.replayCases) {
    const entry = entries.get(`detector:${catalogId(replay.detectorId)}`);
    if (!entry) continue;
    const decision = object(replay.decision);
    entry.results.push({
      id: replay.id,
      kind: "replay",
      metricName: null,
      version: replay.configurationHash,
      definitionHash: replay.configurationHash,
      attribution: "exact",
      status: replay.status,
      // This is the raw detection polarity, deliberately not a quality pass.
      value: typeof decision.identified === "boolean" ? decision.identified : null,
      passed: null,
      error: replay.error,
      explanation: text(decision.summary),
      at: replay.createTime.toISOString(),
      runId: replay.runId,
      testCaseId: replay.testCaseId,
      sourceTraceId: replay.sourceTraceId,
      href: null,
    });
    if (replay.sourceTraceId) link(entry, "trace", replay.sourceTraceId);
  }

  for (const usage of input.evaluationUsage ?? []) {
    const entry = entries.get(`detector:${catalogId(usage.detectorId)}`);
    if (!entry) continue;
    link(entry, "evaluation", usage.evaluationRunId);
    entry.warnings.push(
      "Evaluation links are SDK-reported replay references; inspect their retained grades and configuration before comparison.",
    );
  }

  for (const entry of entries.values()) {
    entry.versions.sort(
      (a, b) => b.reportedAt.localeCompare(a.reportedAt) || a.id.localeCompare(b.id),
    );
    entry.results.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    entry.warnings = [...new Set(entry.warnings)];
    const kinds = [...new Set(entry.versions.map((v) => v.method))];
    entry.method = kinds.length > 1 ? "mixed" : (kinds[0] ?? "unknown");
    entry.latestVersion = entry.versions[0]?.version ?? null;
    entry.requiredInputs = entry.versions[0]?.requiredInputs ?? null;
    entry.definitionCount = entry.versions.length;
    if (entry.source === "detector" && !entry.sourceAvailable)
      entry.warnings.push(
        "The source detector no longer exists; only captured replay evidence is available.",
      );
    const byVersion = new Map<string, Set<string>>();
    for (const v of entry.versions) {
      if (v.version === null || !v.definitionHash) continue;
      const hashes = byVersion.get(v.version) ?? new Set();
      hashes.add(v.definitionHash);
      byVersion.set(v.version, hashes);
    }
    if ([...byVersion.values()].some((hashes) => hashes.size > 1))
      entry.warnings.push(
        "Different definitions were reported under the same version; their results must not be pooled.",
      );
  }
  return [...entries.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

/** A list never transports the large prompt/code bodies needed only by detail. */
export function catalogListEntry(detail: ScorerCatalogDetail): ScorerCatalogEntry {
  const { results: _results, usageLinks: _usageLinks, warnings: _warnings, ...entry } = detail;
  return {
    ...entry,
    versions: entry.versions.map((v) => ({
      ...v,
      sourceCode: null,
      messages: null,
      prompt: null,
      configuration: null,
    })),
  };
}
