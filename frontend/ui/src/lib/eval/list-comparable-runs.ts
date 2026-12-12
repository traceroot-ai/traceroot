import { Prisma, prisma } from "@traceroot/core";
import {
  runComparabilityReasons,
  TERMINAL_COMPARISON_STATUSES,
  type ComparisonRun,
} from "./comparison";

type ListedRun = Pick<
  ComparisonRun,
  "id" | "baselineRunId" | "evaluationId" | "datasetVersionId" | "status"
>;

/** The project-scoped page exposes only the trust flag. Outputs and scores stay in the database. */
export async function listComparableRunIds(
  projectId: string,
  runs: ListedRun[],
): Promise<Set<string>> {
  const candidates = runs.filter(
    (run): run is ListedRun & { baselineRunId: string } =>
      !!run.baselineRunId && TERMINAL_COMPARISON_STATUSES.has(run.status),
  );
  if (!candidates.length) return new Set();

  const byId = new Map<string, Omit<ListedRun, "baselineRunId">>(runs.map((run) => [run.id, run]));
  const missing = [
    ...new Set(candidates.map((r) => r.baselineRunId).filter((id) => !byId.has(id))),
  ];
  if (missing.length) {
    const baselines = await prisma.evaluationRun.findMany({
      where: { id: { in: missing }, projectId },
      select: { id: true, evaluationId: true, datasetVersionId: true, status: true },
    });
    for (const baseline of baselines) byId.set(baseline.id, baseline);
  }
  const pairs = candidates.flatMap((run) => {
    const baseline = byId.get(run.baselineRunId) ?? null;
    if (runComparabilityReasons(run, baseline).length) return [];
    return [Prisma.sql`(${run.id}, ${run.baselineRunId})`];
  });
  if (!pairs.length) return new Set();

  // A full join exposes cases present on only one side, including equal-sized
  // runs with different cases. Two empty runs have no unmatched case.
  const matching = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    WITH pairs(id, baseline_id) AS (VALUES ${Prisma.join(pairs)})
    SELECT p.id FROM pairs p
    WHERE p.id = p.baseline_id OR NOT EXISTS (
      SELECT 1 FROM (
        SELECT test_case_id FROM evaluation_results
        WHERE run_id = p.id AND project_id = ${projectId}
      ) candidate
      FULL JOIN (
        SELECT test_case_id FROM evaluation_results
        WHERE run_id = p.baseline_id AND project_id = ${projectId}
      ) baseline USING (test_case_id)
      WHERE candidate.test_case_id IS NULL OR baseline.test_case_id IS NULL
    )
  `);
  return new Set(matching.map((r) => r.id));
}
