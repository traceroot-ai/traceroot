/** Shared read-only catalog response types. Safe to import from client components. */
export type ScorerSource = "sdk" | "detector";
export type ScorerMethod = "code" | "llm_judge" | "unknown" | "mixed";

export interface ScorerCatalogMetric {
  name: string;
  valueType: string | null;
  direction: string | null;
  threshold: number | null;
}

export interface ScorerCatalogVersion {
  id: string;
  name: string;
  version: string | null;
  definitionHash: string | null;
  provenance: "reported" | "current" | "captured" | "result_only";
  method: ScorerMethod;
  reportedAt: string;
  description: string | null;
  requiredInputs: string[] | null;
  model: string | null;
  language: string | null;
  sourceCode: string | null;
  messages: Array<{ role: string; content: string }> | null;
  prompt: string | null;
  /** Captured/current non-secret detector configuration; absent for SDK declarations. */
  configuration?: Record<string, unknown> | null;
  metrics: ScorerCatalogMetric[];
}

export interface ScorerCatalogEntry {
  id: string;
  source: ScorerSource;
  key: string;
  name: string;
  method: ScorerMethod;
  latestVersion: string | null;
  lastUsed: string | null;
  definitionCount: number;
  requiredInputs: string[] | null;
  sourceAvailable: boolean;
  href: string;
  versions: ScorerCatalogVersion[];
}

export interface ScorerCatalogResult {
  id: string;
  kind: "evaluation" | "replay";
  metricName: string | null;
  version: string | null;
  definitionHash: string | null;
  attribution: "exact" | "ambiguous" | "missing";
  status: string;
  value: number | boolean | string | null;
  passed: boolean | null;
  error: string | null;
  explanation: string | null;
  at: string;
  runId: string;
  testCaseId: string | null;
  sourceTraceId: string | null;
  href: string | null;
}

export interface ScorerCatalogLink {
  kind: "evaluation" | "detector" | "trace";
  id: string;
  label: string;
  href: string;
}

export interface ScorerCatalogDetail extends ScorerCatalogEntry {
  results: ScorerCatalogResult[];
  usageLinks: ScorerCatalogLink[];
  warnings: string[];
}

export interface ScorerCatalogMeta {
  nextCursor: string | null;
  windowed: boolean;
  readOnly: true;
}

export interface ScorerCatalogResponse {
  data: ScorerCatalogEntry[];
  meta: ScorerCatalogMeta;
}

export interface ScorerCatalogDetailResponse {
  data: ScorerCatalogDetail;
  meta: Omit<ScorerCatalogMeta, "nextCursor">;
}
