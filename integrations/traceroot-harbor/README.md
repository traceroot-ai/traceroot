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
`3` usage or configuration (malformed arguments, missing or rejected API key, a job too large for
one dataset version). `import` always verifies after it syncs, including with `--no-traces` (results
only), and `import --json` prints one document with the verification nested inside. The evaluation outcome (run status and counts) and the sync outcome are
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
* Trace ingest is not idempotent on the server. The importer reads a trace back before sending it,
  waits for one it already sent to become readable, and never resends after an ambiguous failure.
  If the same trace is accepted twice anyway (for example the state file was lost while ingest was
  still pending), the raw span table holds duplicate rows until ClickHouse merges them. Everything
  TraceRoot shows is unaffected (trace readback, result cost, run summary and `verify` still
  reconcile); only raw, unmerged table counts are temporarily higher.
* Retired-attempt spend (`job_retired_attempt_spend` in run metadata) is the Harbor job's cost minus
  every trial's cost. If fewer trial results are readable than Harbor recorded as completed,
  the plan warns and leaves the spend unknown. It is one job-level number: with several agents in one job each run records the
  same value and `retired_attempt_spend` is left empty because it cannot be split per run.
* TraceRoot reads token counts from a span only when the span names a model. A trial whose Harbor
  record has no model name keeps its cost on its trace and its token usage on the result's
  candidate output, but its trace span has no token columns. Inventing a model name would be
  wrong, so closing this gap needs a backend change that has not been proposed.
* A dataset version is published with at most 1000 changes. All partition case counts are checked before
  any API write; the count also includes deletions of cases left by an earlier job, which
  is checked just before publishing. The dataset's current version mirrors the job imported last; every run keeps its own
  pinned, unchanged version.
* A saved job holds only each trial's final attempt: Harbor deletes a failed attempt's directory before
  it retries. The job's retry count and the spend on discarded attempts are recorded in run metadata.
* The public API returns run summaries only, so score-to-trial attribution cannot be proven from it
  alone for a cloud project. The acceptance tests below prove it on the local stack with a direct database read.

## Acceptance tests

Unit tests run with `pytest`. The `e2e` suite uses a local TraceRoot stack with Postgres,
ClickHouse and the shared project seed script (`HBR_E2E_SEED`). Most fixtures use a scripted
agent. J2 uses a saved job from a real Codex run. Only generating J2 calls OpenAI.

### Reproduce J2 with Harbor and Codex

Use Python 3.12, Docker with Linux containers, and `jq`. Run the blocks in the same Bash
or zsh shell, starting at the checkout root. Keep the scratch directory to reuse the job.

```bash
cd integrations/traceroot-harbor
export HBR_E2E_WORK="$(mktemp -d)"
python3.12 -m venv "$HBR_E2E_WORK/importer"
. "$HBR_E2E_WORK/importer/bin/activate"
python -m pip install -e '.[dev]'
python -m venv "$HBR_E2E_WORK/harbor"
"$HBR_E2E_WORK/harbor/bin/python" -m pip install 'harbor==0.28.0'
export HBR_HARBOR_BIN="$HBR_E2E_WORK/harbor/bin/harbor"
```

Build the [J2 image](tests/e2e/codex/Dockerfile) once. It contains the official Linux Codex
CLI and its tools. Harbor can then skip installing Codex during each trial, including on
a Mac with Docker Desktop. If the model endpoint requires a trusted proxy CA, set
`HBR_PROXY_CA_CERT` to a public CA certificate before preparing the task. Do not use a file
that contains a private key.

```bash
docker build -t traceroot-harbor-j2:local tests/e2e/codex
j2_root="$HBR_E2E_WORK/fixtures/J2"
job_dir="$j2_root/jobs/J2"
python - "$j2_root" <<'PY'
import os
import shutil
import sys
from pathlib import Path

from tests.e2e.tasks import make_task

task = make_task(Path(sys.argv[1]) / "tasks", "t_codex", "hello")
env_dir = task / "environment"
dockerfile = "FROM traceroot-harbor-j2:local\n"
if ca := os.environ.get("HBR_PROXY_CA_CERT"):
    shutil.copyfile(ca, env_dir / "proxy-ca.crt")
    dockerfile += "COPY proxy-ca.crt /usr/local/share/ca-certificates/proxy-ca.crt\nRUN update-ca-certificates\n"
(env_dir / "Dockerfile").write_text(dockerfile)
PY
j2_args=(-p "$j2_root/tasks/t_codex" -a codex -m openai/gpt-5-mini
  --ak skip_install=true -k 1 -n 1 -r 0 --cpus ignore --memory ignore)
"$HBR_HARBOR_BIN" run "${j2_args[@]}" --install-only \
  --jobs-dir "$HBR_E2E_WORK/preflight" --job-name codex-setup
jq -e 'select(.exception_info == null) | .agent_info.version' \
  "$HBR_E2E_WORK"/preflight/codex-setup/*/result.json
```

The preflight needs no key and makes no model calls. Continue when it prints the Codex version.
Run the next block **once** with an OpenAI API key that can use `gpt-5-mini`. This runs one billable trial with no
trial retries. Codex may make multiple model calls to write `hello` to `/app/hello.txt`.

```bash
(
  if [ -e "$job_dir" ]; then
    printf 'J2 already exists at %s. Inspect it before starting another paid run.\n' "$job_dir" >&2
    exit 1
  fi
  unset CODEX_API_KEY CODEX_AUTH_JSON_PATH CODEX_FORCE_AUTH_JSON TRACEROOT_API_KEY
  if [ -z "${TRACEROOT_E2E_OPENAI_KEY:-}" ]; then
    printf 'OpenAI test key (input hidden): ' >&2
    IFS= read -rs TRACEROOT_E2E_OPENAI_KEY
    printf '\n' >&2
  fi
  OPENAI_API_KEY="${TRACEROOT_E2E_OPENAI_KEY:?missing OpenAI key}" OPENAI_BASE_URL=https://api.openai.com/v1 \
    "$HBR_HARBOR_BIN" run "${j2_args[@]}" --api-key-name OPENAI_API_KEY \
    --jobs-dir "$j2_root/jobs" --job-name J2
)
```

Check the saved trial before importing. The command must print positive input tokens,
output tokens and estimated cost. If it fails, stop and inspect the trial's `exception_info`.

```bash
jq -e 'select(.agent_info.model_info.name == "gpt-5-mini" and .exception_info == null
              and .verifier_result.rewards.reward == 1)
  | .agent_result | select(.n_input_tokens > 0 and .n_output_tokens > 0 and .cost_usd > 0)
  | {n_input_tokens, n_cache_tokens, n_output_tokens, cost_usd}' "$job_dir"/*/result.json &&
  traceroot-harbor plan "$job_dir"
```

### Verify the saved job on staging

Use a staging **project** key. Confirm the workspace and project in the response before
uploading. The import sends the task, scores and trajectory to that project.

```bash
export TRACEROOT_HOST_URL=https://staging.traceroot.ai
printf 'TraceRoot staging project key (input hidden): ' >&2
IFS= read -rs TRACEROOT_API_KEY
printf '\n' >&2
export TRACEROOT_API_KEY
printf 'Authorization: Bearer %s\n' "$TRACEROOT_API_KEY" |
  curl -fsS -H @- "$TRACEROOT_HOST_URL/api/v1/public/whoami" | jq '{workspace_name, project_name, project_id}'
```

```bash
state="$HBR_E2E_WORK/state-staging"
traceroot-harbor import "$job_dir" --state-dir "$state" --wait 180 --json
traceroot-harbor verify "$job_dir" --state-dir "$state" --wait 180 --json
```

Expect `sync.complete` to be `true`, `sync.missing_traces` to be empty and `verify` to return
`exit_code: 0`. In **Evaluations**, open the Codex run and its trace. Match the trace ID
to `plan` and compare its tokens and cost to the saved trial. The `RealCodex01` staging run recorded
24,610 input tokens (12,544 cached), 949 output tokens and an estimated $0.0052281.
Counts and cost vary between runs. Reusing the saved job incurs no further model calls.

### Run the local J2 acceptance test

Start the local stack and set `HBR_E2E_SEED` to the absolute path of the shared e2e seed's
`seed.py`. Run the following command from the package directory with the same `HBR_E2E_WORK`.

```bash
python -m pytest -m e2e -rs tests/e2e/test_acceptance.py::test_R9_real_codex_job
```

R9 imports the saved J2 into a fresh local project and checks its trace cost, result cost
and cached-token usage against the local databases. `1 passed` confirms the check ran.
`1 skipped` with `J2 not generated` means it could not find `$HBR_E2E_WORK/fixtures/J2/jobs/J2`.
Staging verification does not require this local stack or seed script.
