/** Replay an existing detector; ordinary SDK scorers independently grade its decision. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  Dataset,
  evaluate,
  Scorer,
  type ScorerContext,
} from "@traceroot-ai/traceroot";
import {
  GRADER_VERSION,
  classify,
  replayCases,
  requireDecision,
  reviewedCases,
  summarize,
  type ReviewedDataset,
  type Replay,
  type ReplayCase,
} from "./grading.js";
import { memberSession, normalizeHost, ReplayClient } from "./replay-client.js";

const fixtures = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../detector-eval-fixtures",
);
const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(path, "utf8")) as T;

async function runSdk(
  dataset: ReviewedDataset,
  replay: Replay,
  report: boolean,
  output: string,
) {
  const labels = reviewedCases(dataset);
  const decisions = replayCases(replay);
  const grading = new Dataset("Detector decision grading", null, {
    key: "detector-decision-grading-v1",
  });
  for (const [key, label] of labels)
    grading.add(
      { test_case_id: key },
      {
        id: key,
        expected: label.expected,
        sourceTraceId: decisions.get(key)!.source_trace_id ?? undefined,
      },
    );
  const agreement = Scorer.code(
    {
      name: "detector_agreement",
      key: "detector_agreement",
      version: GRADER_VERSION,
      valueType: "boolean",
      threshold: 1,
      requiredInputs: ["output", "expected"],
    },
    (ctx: ScorerContext) =>
      ["tp", "tn"].includes(classify(ctx.output as ReplayCase, ctx.expected)),
  );
  const outcome = Scorer.code(
    {
      name: "detector_outcome",
      key: "detector_outcome",
      version: GRADER_VERSION,
      valueType: "categorical",
      requiredInputs: ["output", "expected"],
    },
    (ctx: ScorerContext) => classify(ctx.output as ReplayCase, ctx.expected),
  );
  const result = await evaluate({
    name: "Detector decision grading",
    evaluationKey: "detector-decision-grading-v1",
    dataset: grading,
    task: (value: unknown) => {
      const entry = decisions.get(
        (value as { test_case_id: string }).test_case_id,
      )!;
      requireDecision(entry);
      return entry;
    },
    scorers: [agreement, outcome],
    candidateVersion: replay.configuration_hash,
    local: !report,
    progress: false,
    metadata: {
      replay_id: replay.replay_id,
      detector_id: replay.detector_id,
      source_dataset_version_id: replay.dataset_version_id,
      configuration_hash: replay.configuration_hash,
      grader_version: GRADER_VERSION,
      usage_note:
        "Remote replay usage is on the replay record, not local task spans.",
    },
  });
  result.save(join(output, "eval-run.json"));
}
async function publishSource(dataset: ReviewedDataset) {
  const source = new Dataset(dataset.name, null, { key: dataset.key });
  for (const [key, entry] of reviewedCases(dataset))
    source.add(entry.input, {
      id: key,
      expected: entry.expected,
      sourceTraceId:
        typeof entry.input.trace_id === "string"
          ? entry.input.trace_id
          : undefined,
    });
  const published = await source.push();
  console.log(
    JSON.stringify({
      dataset_version_id: published.datasetVersionId ?? source.datasetVersionId,
    }),
  );
}
export async function main(args: string[] = process.argv.slice(2)) {
  const { values: v } = parseArgs({
    args,
    options: {
      dataset: {
        type: "string",
        default: join(fixtures, "reviewed-dataset.json"),
      },
      "replay-file": {
        type: "string",
        default: join(fixtures, "retained-replay.json"),
      },
      "out-dir": { type: "string", default: ".artifacts" },
      "publish-dataset": { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      report: { type: "boolean", default: false },
      "use-cli-session": { type: "boolean", default: false },
      host: {
        type: "string",
        default: process.env.TRACEROOT_HOST_URL || "https://app.traceroot.ai",
      },
      "auth-host": { type: "string", default: process.env.TRACEROOT_AUTH_URL },
      project: { type: "string" },
      detector: { type: "string" },
      "dataset-version": { type: "string" },
      "idempotency-key": { type: "string" },
      "replay-id": { type: "string" },
      timeout: { type: "string", default: "120" },
    },
  });
  // Explicit replay host also owns source publication and SDK reporting.
  process.env.TRACEROOT_HOST_URL = normalizeHost(v.host!);
  const dataset = readJson<ReviewedDataset>(v.dataset!);
  reviewedCases(dataset);
  if (v["publish-dataset"]) {
    if (v.live || v.report)
      throw new Error(
        "Publish the source dataset separately from replay/report",
      );
    await publishSource(dataset);
    return;
  }
  if (v.report && !process.env.TRACEROOT_API_KEY?.trim())
    throw new Error("--report requires a separate project TRACEROOT_API_KEY");
  let replay: Replay;
  if (v.live) {
    if (!v.project || !v["dataset-version"])
      throw new Error("--live requires --project and --dataset-version");
    if (!v["replay-id"] && !(v.detector && v["idempotency-key"]))
      throw new Error(
        "New live replay requires --detector and --idempotency-key",
      );
    const member = memberSession(
      v.host!,
      v["auth-host"],
      v["use-cli-session"]!,
    );
    const client = new ReplayClient(v.host!, member.authHost, member.session);
    const replayId =
      v["replay-id"] ||
      (await client.submit(
        v.project,
        v.detector!,
        v["dataset-version"],
        v["idempotency-key"]!,
      ));
    mkdirSync(v["out-dir"]!, { recursive: true });
    writeFileSync(
      join(v["out-dir"]!, "replay-id.json"),
      JSON.stringify({ replay_id: replayId }) + "\n",
    );
    replay = await client.poll(replayId, v.project, Number(v.timeout));
    if (replay.dataset_version_id !== v["dataset-version"])
      throw new Error("Replay uses a different source dataset version");
    if (v.detector && replay.detector_id !== v.detector)
      throw new Error("Replay uses a different detector");
  } else replay = readJson<Replay>(v["replay-file"]!);
  const summary = summarize(dataset, replay);
  const output = v["out-dir"]!;
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, "retained-replay.json"),
    JSON.stringify(replay, null, 2) + "\n",
  );
  await runSdk(dataset, replay, v.report!, output);
  const evidence = {
    replay_id: replay.replay_id,
    configuration_hash: replay.configuration_hash,
    source_dataset_version_id: replay.dataset_version_id,
    grader_version: GRADER_VERSION,
    summary,
  };
  writeFileSync(
    join(output, "benchmark.json"),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  console.log(JSON.stringify(evidence));
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.message : "Detector evaluation failed",
    );
    process.exitCode = 1;
  });
}
