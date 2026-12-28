import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import type { RepairEvidenceKind } from "@traceroot/core/repair-attempts";
import { errorResponse } from "@/lib/auth-helpers";
import {
  NO_STORE,
  readRetained,
  repairReadRefusal,
  requireRepairReadRoute,
} from "@/lib/repairs/read-route";

type RouteParams = { params: Promise<{ projectId: string; attemptId: string; kind: string }> };

/**
 * The retained files a member may open from the attempt's page, and how each is
 * named: the original case, the reviewed baseline pair, the install output, and the
 * reproduction, verification and healthy-gate runs with their output, and the
 * candidate's diff. The candidate manifest is shown through the candidate read, and
 * the controller's transcript is not served.
 */
export const VIEWABLE_REPAIR_EVIDENCE: Readonly<Partial<Record<RepairEvidenceKind, string>>> = {
  original_case: "original-case.jsonl",
  baseline_run: "baseline-run.json",
  baseline_cases: "baseline-run.cases.jsonl",
  setup_output: "setup-output.txt",
  reproduction_run: "reproduction-run.json",
  reproduction_cases: "reproduction-run.cases.jsonl",
  reproduction_output: "reproduction-output.txt",
  candidate_diff: "candidate.diff",
  verification_run: "verification-run.json",
  verification_cases: "verification-run.cases.jsonl",
  verification_output: "verification-output.txt",
  gate_run: "gate-run.json",
  gate_cases: "gate-run.cases.jsonl",
  gate_output: "gate-output.txt",
};

// GET /api/projects/[projectId]/repair-attempts/[attemptId]/evidence/[kind] - One
// retained file, read at the digest its receipt records, as plain text: the browser
// shows it and never runs or renders it. Any member of the project; never a demo
// viewer. Reading never depends on the rollout switch. A kind the attempt never
// retained answers 404, an expired one 410.
async function handleGET(_req: NextRequest, { params }: RouteParams) {
  const read = await requireRepairReadRoute(params);
  if (read.error) return read.error;
  const { attempt } = read;
  const kind = read.params.kind as RepairEvidenceKind;
  const filename = Object.hasOwn(VIEWABLE_REPAIR_EVIDENCE, kind)
    ? VIEWABLE_REPAIR_EVIDENCE[kind]
    : undefined;
  if (!filename) return errorResponse("This evidence cannot be viewed", 404);
  const receipt = attempt.receipts.find((r) => r.kind === kind);
  if (!receipt) return errorResponse("This attempt has not retained that evidence", 404);
  if (receipt.expired)
    return repairReadRefusal(410, "evidence_expired", "This evidence has expired");

  const retained = await readRetained(attempt, kind, receipt.sha256);
  if (retained.error) return retained.error;
  return new Response(retained.bytes as BodyInit, {
    headers: {
      ...NO_STORE,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `inline; filename="${attempt.id}-${filename}"`,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "X-Evidence-Sha256": receipt.sha256,
    },
  });
}

export const GET = withImpersonationPolicy(handleGET);
