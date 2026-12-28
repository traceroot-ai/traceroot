import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { parseCandidateManifest } from "@traceroot/core/repair-attempts";
import { reviewCandidateDiff } from "@/lib/repairs/candidate-review";
import {
  NO_STORE,
  readRetained,
  repairReadRefusal,
  requireRepairReadRoute,
} from "@/lib/repairs/read-route";

type RouteParams = { params: Promise<{ projectId: string; attemptId: string }> };

// GET /api/projects/[projectId]/repair-attempts/[attemptId]/candidate - The change a
// member reviews before approving: the verified candidate's manifest, read at the
// digest its seal covers, and the retained diff, cut into one section per file and
// checked against that manifest (see lib/repairs/candidate-review.ts). Answers the
// seal and manifest digest it was read for, so an approval names exactly what was
// shown. Any member of the project; never a demo viewer. An attempt without a
// verified candidate answers 409, expired evidence 410.
async function handleGET(_req: NextRequest, { params }: RouteParams) {
  const read = await requireRepairReadRoute(params);
  if (read.error) return read.error;
  const { attempt } = read;
  if (attempt.evidenceExpired) {
    return repairReadRefusal(410, "evidence_expired", "This attempt's evidence has expired");
  }
  const { verification, input } = attempt;
  const diffReceipt = attempt.receipts.find((r) => r.kind === "candidate_diff" && !r.expired);
  if (!verification || !input || !diffReceipt) {
    return repairReadRefusal(
      409,
      "no_verified_candidate",
      "This repair attempt holds no verified candidate",
    );
  }

  const manifestBytes = await readRetained(
    attempt,
    "candidate_manifest",
    verification.manifest.sha256,
  );
  if (manifestBytes.error) return manifestBytes.error;
  const diffBytes = await readRetained(attempt, "candidate_diff", diffReceipt.sha256);
  if (diffBytes.error) return diffBytes.error;

  // The recipe's own files, as verification protected them. The root tsconfig's
  // `extends` chain needs the base tree, which this read does not fetch: names
  // starting with "tsconfig" are protected wherever they are, verification already
  // checked the chain, and the publisher checks it again before writing.
  const { recipe, reviewedBaseline } = input;
  const parsed = parseCandidateManifest(manifestBytes.bytes, {
    baseSha: verification.baseSha,
    inputSha256: attempt.inputSha256,
    rules: {
      sourceRoots: recipe.sourceRoots,
      protectedPaths: new Set([
        recipe.configPath,
        recipe.entry,
        recipe.harness.path,
        recipe.healthyDataset.path,
        recipe.lockfile.path,
        recipe.workflow.path,
        reviewedBaseline.runPath,
        reviewedBaseline.casesPath,
      ]),
    },
  });
  if (!parsed.ok) {
    return Response.json(
      {
        error: "The retained candidate does not read back as a valid change",
        reason: "candidate_invalid",
        problems: parsed.problems.slice(0, 20),
      },
      { status: 409 },
    );
  }
  let diffText: string;
  try {
    diffText = new TextDecoder("utf-8", { fatal: true }).decode(diffBytes.bytes);
  } catch {
    return repairReadRefusal(409, "diff_mismatch", "The retained diff is not UTF-8 text");
  }
  const review = reviewCandidateDiff(parsed.manifest, parsed.files, diffText);
  if (!review.ok) {
    return Response.json(
      {
        error: "The retained diff does not match the verified candidate",
        reason: "diff_mismatch",
        path: review.path,
        detail: review.detail,
      },
      { status: 409 },
    );
  }
  return Response.json(
    {
      seal: verification.seal,
      manifestSha256: verification.manifest.sha256,
      diffSha256: diffReceipt.sha256,
      baseSha: verification.baseSha,
      files: review.files,
    },
    { headers: NO_STORE },
  );
}

export const GET = withImpersonationPolicy(handleGET);
