import { prisma, Prisma } from "@traceroot/core";
import { USER_DETECTOR_WHERE } from "@traceroot/core/detectors";
import type {
  ScorerCatalogDetail,
  ScorerCatalogResponse,
  ScorerSource,
} from "@/features/scorers/types";
import {
  assembleCatalog,
  catalogListEntry,
  decodeCatalogId,
  type CatalogDetector,
  type CatalogManifest,
  type CatalogReplay,
  type CatalogReplayCase,
  type CatalogScore,
} from "./catalog";

// Independent finite windows, also applied to detail. No unbounded family scan.
export const CATALOG_WINDOWS = {
  definitions: 200,
  detailDefinitions: 20,
  scores: 200,
  detectors: 200,
  replays: 100,
  cases: 100,
  evaluationUsage: 100,
};

export class CatalogQueryError extends Error {}

export interface CatalogQuery {
  source?: ScorerSource;
  method?: string;
  search?: string;
  limit: number;
  cursor?: string;
}

export function parseCatalogQuery(params: URLSearchParams): CatalogQuery {
  const source = params.get("source") || undefined;
  const method = params.get("method") || undefined;
  const search = params.get("search") || undefined;
  const rawLimit = params.get("limit") ?? "50";
  const cursor = params.get("cursor") || undefined;
  if (source && source !== "sdk" && source !== "detector")
    throw new CatalogQueryError("Invalid source");
  if (method && !["code", "llm_judge", "unknown", "mixed"].includes(method))
    throw new CatalogQueryError("Invalid method");
  if (!/^\d{1,3}$/.test(rawLimit) || +rawLimit < 1 || +rawLimit > 100)
    throw new CatalogQueryError("limit must be between 1 and 100");
  if ((search?.length ?? 0) > 200 || (cursor?.length ?? 0) > 4096)
    throw new CatalogQueryError("Query is too long");
  return {
    source: source === "sdk" || source === "detector" ? source : undefined,
    method,
    search,
    limit: +rawLimit,
    cursor,
  };
}

function arrayJson(column: Prisma.Sql) {
  return Prisma.sql`CASE WHEN jsonb_typeof(${column}) = 'array' THEN ${column} ELSE '[]'::jsonb END`;
}

/** SQL projection limits large prompt/source bodies before they enter application memory. */
async function manifests(
  projectId: string,
  bodies: boolean,
  key?: string,
): Promise<CatalogManifest[]> {
  const body = bodies
    ? Prisma.sql`definition.value`
    : Prisma.sql`definition.value - 'source' - 'messages' - 'metadata'`;
  const keyClause = key
    ? Prisma.sql`AND COALESCE(NULLIF(definition.value->>'key', ''), definition.value->>'name') = ${key}`
    : Prisma.empty;
  return prisma.$queryRaw<CatalogManifest[]>(Prisma.sql`
    SELECT r.id AS "runId", r.evaluation_id AS "evaluationId", r.started_at AS "startedAt",
      ${body} AS descriptor,
      encode(sha256(convert_to(definition.value::text, 'UTF8')), 'hex') AS "definitionHash"
    FROM evaluation_runs r
    CROSS JOIN LATERAL jsonb_array_elements(${arrayJson(Prisma.sql`r.scorers`)}) definition(value)
    WHERE r.project_id = ${projectId} AND jsonb_typeof(definition.value) = 'object'
      AND jsonb_typeof(definition.value->'name') = 'string' ${keyClause}
    ORDER BY r.started_at DESC, r.id ASC, definition.value->>'name' ASC
    LIMIT ${(bodies ? CATALOG_WINDOWS.detailDefinitions : CATALOG_WINDOWS.definitions) + 1}
  `);
}

async function scores(
  projectId: string,
  key?: string,
  resultOnly = false,
): Promise<CatalogScore[]> {
  const family = key
    ? resultOnly
      ? Prisma.sql`WHERE observed.owners = '[]'::jsonb AND observed."scorerName" = ${key}`
      : Prisma.sql`WHERE observed.owners @> ${JSON.stringify([{ key }])}::jsonb`
    : Prisma.empty;
  return prisma.$queryRaw<CatalogScore[]>(Prisma.sql`
    SELECT * FROM (
      SELECT s.id, s.scorer_name AS "scorerName", s.scorer_version AS "scorerVersion",
        s.numeric_value AS "numericValue", s.bool_value AS "boolValue", s.string_value AS "stringValue",
        s.passed, s.error, s.explanation, s.create_time AS "createTime", r.run_id AS "runId",
        r.id AS "resultId", r.test_case_id AS "testCaseId", r.trace_id AS "traceId", r.status AS "resultStatus",
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'key', COALESCE(NULLIF(d.value->>'key',''), d.value->>'name'),
          'name', d.value->>'name', 'version', COALESCE(d.value->>'version',''),
          'definitionHash', encode(sha256(convert_to(d.value::text, 'UTF8')), 'hex')
        )) FROM jsonb_array_elements(${arrayJson(Prisma.sql`run.scorers`)}) d(value)
        WHERE jsonb_typeof(d.value->'name') = 'string'
          AND COALESCE(d.value->>'version','') = s.scorer_version
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(d.value->'emitted_metrics') = 'array' THEN
              CASE WHEN jsonb_array_length(d.value->'emitted_metrics') > 0
                THEN d.value->'emitted_metrics' ELSE jsonb_build_array(d.value) END
              ELSE jsonb_build_array(d.value) END
          ) metric(value) WHERE metric.value->>'name' = s.scorer_name)
        ), '[]'::jsonb) AS owners
      FROM scores s
      JOIN evaluation_results r ON r.id = s.result_id AND r.project_id = s.project_id
      JOIN evaluation_runs run ON run.id = r.run_id AND run.project_id = s.project_id
      WHERE s.project_id = ${projectId}
    ) observed ${family}
    ORDER BY observed."createTime" DESC, observed.id ASC
    LIMIT ${CATALOG_WINDOWS.scores + 1}
  `);
}

async function replays(projectId: string, detectorId?: string, bodies = false) {
  const family = detectorId ? Prisma.sql`AND r.detector_id = ${detectorId}` : Prisma.empty;
  const config = bodies
    ? Prisma.sql`r.configuration`
    : Prisma.sql`jsonb_set(r.configuration, '{detector}', COALESCE(r.configuration->'detector','{}'::jsonb) - 'prompt' - 'outputSchema')`;
  return prisma.$queryRaw<CatalogReplay[]>(Prisma.sql`
    SELECT r.id, r.detector_id AS "detectorId", r.detector_name AS "detectorName",
      r.configuration_hash AS "configurationHash", ${config} AS configuration,
      r.status, r.create_time AS "createTime", (d.id IS NOT NULL) AS "sourceAvailable"
    FROM detector_replay_runs r
    LEFT JOIN detectors d ON d.id = r.detector_id AND d.project_id = r.project_id
    WHERE r.project_id = ${projectId} AND (d.id IS NULL OR d.owner = 'user') ${family}
    ORDER BY r.create_time DESC, r.id ASC LIMIT ${CATALOG_WINDOWS.replays + 1}
  `);
}

async function detectors(projectId: string, detectorId?: string, bodies = false) {
  const family = detectorId ? Prisma.sql`AND d.id = ${detectorId}` : Prisma.empty;
  return prisma.$queryRaw<CatalogDetector[]>(Prisma.sql`
    SELECT d.id, d.name, ${bodies ? Prisma.sql`d.prompt` : Prisma.sql`NULL::text`} AS prompt,
      ${bodies ? Prisma.sql`d.output_schema` : Prisma.sql`NULL::jsonb`} AS "outputSchema",
      d.template, d.detection_model AS "detectionModel", d.detection_provider AS "detectionProvider",
      d.detection_source AS "detectionSource", d.update_time AS "updateTime",
      encode(sha256(convert_to(jsonb_build_object('name',d.name,'prompt',d.prompt,'schema',d.output_schema,
        'template',d.template,'model',d.detection_model,'provider',d.detection_provider,'source',d.detection_source)::text,'UTF8')),'hex') AS "definitionHash"
    FROM detectors d WHERE d.project_id = ${projectId} AND d.owner::text = ${USER_DETECTOR_WHERE.owner} ${family}
    ORDER BY d.update_time DESC, d.id ASC LIMIT ${CATALOG_WINDOWS.detectors + 1}
  `);
}

async function replayCases(projectId: string, detectorId?: string) {
  const family = detectorId ? Prisma.sql`AND run.detector_id = ${detectorId}` : Prisma.empty;
  return prisma.$queryRaw<CatalogReplayCase[]>(Prisma.sql`
    SELECT c.id, c.run_id AS "runId", run.detector_id AS "detectorId",
      run.configuration_hash AS "configurationHash", c.test_case_id AS "testCaseId",
      c.source_trace_id AS "sourceTraceId", c.status, c.decision, c.error, c.create_time AS "createTime"
    FROM detector_replay_cases c
    JOIN detector_replay_runs run ON run.id = c.run_id AND run.project_id = c.project_id
    LEFT JOIN detectors d ON d.id = run.detector_id AND d.project_id = run.project_id
    WHERE c.project_id = ${projectId} AND (d.id IS NULL OR d.owner = 'user') ${family}
    ORDER BY c.create_time DESC, c.id ASC LIMIT ${CATALOG_WINDOWS.cases + 1}
  `);
}

async function evaluationUsage(projectId: string, detectorId?: string) {
  const family = detectorId ? Prisma.sql`AND r.detector_id = ${detectorId}` : Prisma.empty;
  return prisma.$queryRaw<Array<{ detectorId: string; evaluationRunId: string }>>(Prisma.sql`
    SELECT r.detector_id AS "detectorId", e.id AS "evaluationRunId"
    FROM evaluation_runs e
    JOIN detector_replay_runs r ON e.project_id = r.project_id AND e.metadata->>'replay_id' = r.id
      AND e.metadata->>'detector_id' = r.detector_id
      AND e.metadata->>'configuration_hash' = r.configuration_hash
      AND e.metadata->>'source_dataset_version_id' = r.dataset_version_id
    LEFT JOIN detectors d ON d.id = r.detector_id AND d.project_id = r.project_id
    WHERE e.project_id = ${projectId} AND (d.id IS NULL OR d.owner = 'user') ${family}
    ORDER BY e.started_at DESC, e.id ASC LIMIT ${CATALOG_WINDOWS.evaluationUsage + 1}
  `);
}

async function readWindow(
  projectId: string,
  selection?: { source: ScorerSource; id: string },
  onlySource?: ScorerSource,
) {
  const decoded = selection ? decodeCatalogId(selection.id) : null;
  if (selection && (!decoded || (selection.source === "detector" && decoded.resultOnly)))
    throw new CatalogQueryError("Invalid scorer identity");
  const selectedSource = selection?.source ?? onlySource;
  const sdk = !selectedSource || selectedSource === "sdk";
  const detector = !selectedSource || selectedSource === "detector";
  const key = decoded?.key;
  const [m, s, d, r, c, u] = await Promise.all([
    sdk && !decoded?.resultOnly ? manifests(projectId, !!selection, key) : Promise.resolve([]),
    sdk ? scores(projectId, key, decoded?.resultOnly) : Promise.resolve([]),
    detector ? detectors(projectId, key, !!selection) : Promise.resolve([]),
    detector ? replays(projectId, key, !!selection) : Promise.resolve([]),
    detector && selection ? replayCases(projectId, key) : Promise.resolve([]),
    detector && selection ? evaluationUsage(projectId, key) : Promise.resolve([]),
  ]);
  const definitionLimit = selection
    ? CATALOG_WINDOWS.detailDefinitions
    : CATALOG_WINDOWS.definitions;
  const windowed =
    m.length > definitionLimit ||
    s.length > CATALOG_WINDOWS.scores ||
    d.length > CATALOG_WINDOWS.detectors ||
    r.length > CATALOG_WINDOWS.replays ||
    c.length > CATALOG_WINDOWS.cases ||
    u.length > CATALOG_WINDOWS.evaluationUsage;
  const data = assembleCatalog(projectId, {
    manifests: m.slice(0, definitionLimit),
    scores: s.slice(0, CATALOG_WINDOWS.scores),
    detectors: d.slice(0, CATALOG_WINDOWS.detectors),
    replays: r.slice(0, CATALOG_WINDOWS.replays),
    replayCases: c.slice(0, CATALOG_WINDOWS.cases),
    evaluationUsage: u.slice(0, CATALOG_WINDOWS.evaluationUsage),
  });
  return { data, windowed };
}

function cursorTuple(cursor: string): [string, string, string] {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length !== 3 || value.some((v) => typeof v !== "string"))
      throw new Error();
    return value as [string, string, string];
  } catch {
    throw new CatalogQueryError("Invalid cursor");
  }
}

function compare(a: string[], b: string[]): number {
  for (let i = 0; i < 3; i++) {
    const order = a[i].localeCompare(b[i]);
    if (order) return order;
  }
  return 0;
}

export async function readScorerCatalog(
  projectId: string,
  query: CatalogQuery,
): Promise<ScorerCatalogResponse> {
  const after = query.cursor ? cursorTuple(query.cursor) : null;
  const window = await readWindow(projectId, undefined, query.source);
  const search = query.search?.toLocaleLowerCase();
  const rows = window.data
    .filter(
      (entry) =>
        (!query.source || entry.source === query.source) &&
        (!query.method || entry.method === query.method) &&
        (!search || `${entry.name} ${entry.key}`.toLocaleLowerCase().includes(search)) &&
        (!after || compare([entry.name, entry.source, entry.id], after) > 0),
    )
    .sort((a, b) => compare([a.name, a.source, a.id], [b.name, b.source, b.id]));
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    data: page.map(catalogListEntry),
    meta: {
      readOnly: true,
      windowed: window.windowed,
      nextCursor:
        rows.length > query.limit && last
          ? Buffer.from(JSON.stringify([last.name, last.source, last.id])).toString("base64url")
          : null,
    },
  };
}

export async function readScorerDetail(projectId: string, source: ScorerSource, id: string) {
  const window = await readWindow(projectId, { source, id });
  const data: ScorerCatalogDetail | undefined = window.data.find(
    (row) => row.source === source && row.id === id,
  );
  if (data) {
    if (window.windowed)
      data.warnings.push(
        "History and results show a bounded recent window, not all project activity.",
      );
    if (source === "detector")
      data.warnings.push(
        "Production findings and runs remain in the source detector view. A detection hit is not a quality pass.",
      );
  }
  return { data, meta: { windowed: window.windowed, readOnly: true as const } };
}
