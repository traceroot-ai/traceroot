# traceroot-harbor

Import a finished [Harbor](https://github.com/harbor-framework/harbor) job into TraceRoot: one
evaluation run per agent, model and dataset, one result per trial with its verifier scores, and one
trace per trial. It reads the job directory and talks only to TraceRoot's public API. It never re-runs
an agent.

Install from the TraceRoot checkout with Python 3.12+, pip and access to a Python
package index for build and runtime dependencies. From the checkout root:

```bash
python -m pip install ./integrations/traceroot-harbor
```

Use a checkout that includes the importer to run the CLI. For import and verification,
set your TraceRoot host and project API key:

```bash
traceroot-harbor --help
export TRACEROOT_HOST_URL="https://app.traceroot.ai"   # or your self-hosted URL
export TRACEROOT_API_KEY="tr-..."

traceroot-harbor plan   jobs/my-job        # offline: every id and expected count
traceroot-harbor import jobs/my-job        # idempotent; safe to repeat or resume
traceroot-harbor verify jobs/my-job        # read-only reconciliation against Harbor's own numbers
```

## Commands

| Command | What it does |
| --- | --- |
| `plan JOB_DIR [--out plan.json]` | Computes dataset, version, run, result and trace ids. No network. Two plans of one job are byte-identical. |
| `import JOB_DIR [--no-traces] [--stop-after dataset\|run\|results\|traces] [--wait S] [--json]` | Publishes the dataset version, registers the run, uploads results (carrying each trial's trace id), uploads traces, waits until every expected trace is readable, then completes the run. |
| `verify JOB_DIR [--wait S] [--no-traces] [--json]` | Reads the run summary and traces back and compares them with Harbor's numbers. Never writes. |

Exit codes: `0` reconciled, `1` sync incomplete (safe to rerun), `2` data disagrees with Harbor,
`3` usage or configuration. The evaluation outcome (run status and counts) and the sync outcome are
reported separately.

## Identity

Ids are pure functions of what Harbor recorded, never of directory names or import time.

* dataset: Harbor dataset name and resolved version; the dataset version is published once with an
  idempotency key over the task set and task digests, and a run always pins an explicit version.
* case: the task's identity from `lock.json` (name, type, git url and commit). Without a lock the
  identity is the task name together with its recorded checksum, so two revisions of a lockless
  task become two cases.
* run: one per (job id, dataset and resolved version, agent, agent version, model, agent config).
  The job id is Harbor's recorded id; a job with neither `result.json` id nor `config.json` job name
  falls back to the directory name, and then renaming the directory makes a new run.
* result: the case id, plus `~<suffix>` when the job takes more than one sample per task. The suffix
  is the first 8 hex characters of `sha256(JSON(["trial", trial_uuid]))` (compact JSON, no spaces).
* trace: first 16 bytes of sha256 of the trial UUID. Span times come from Harbor's timestamps.

## Rewards

Rewards are never rescaled and a missing reward is never turned into zero. A valid reward is stored as
a numeric score. A missing reward has no score row. A verifier error is stored as an errored result. A
reward Harbor marks invalid is stored as an errored score without a value, so it is left out of the
mean, matching Harbor's own denominator.

## Cost and tokens

Each trace carries the trial's cost exactly once. When a trajectory has per-step costs, agent-level
totals are kept as plain attributes instead of usage attributes. When only a total exists it is placed
on the root span. A short breakdown gets one residual span; a breakdown that exceeds the trial cost is
reported as a `cost_conflict`. A trial with no trajectory still gets a minimal trace carrying its
recorded usage, because TraceRoot derives a result's cost from its trace.

## Limits

* A case's input is the task's `instruction.md`, read from the task path recorded in `lock.json`. Only a plain file in a directory that is not a symlink is read; otherwise the input is the task name.
* A saved job holds only each trial's final attempt: Harbor deletes a failed attempt's directory before
  it retries. The job's retry count and the spend on discarded attempts are recorded in run metadata.
* The public API returns run summaries only, so score-to-trial attribution cannot be proven from it
  alone for a cloud project. The acceptance tests in the top change prove it on the local stack with a direct database read.

## Acceptance tests

`pytest` runs the unit tests only. The end-to-end tests (`pytest -m e2e tests/e2e`) import real
Harbor jobs into a local TraceRoot stack and read the result back from Postgres and ClickHouse.
They need Docker, a Harbor install (`HBR_HARBOR_BIN`), a running local stack with its seed script
(`HBR_E2E_SEED`) and `HBR_E2E_WORK` for generated jobs. Jobs are produced by real Harbor runs
with a scripted test agent; one test uses a real Codex run and needs an OpenAI key in the
environment. A few fixtures are derived from real jobs and are labelled as such in the evidence.
