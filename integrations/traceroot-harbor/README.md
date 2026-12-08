# traceroot-harbor

Import a finished [Harbor](https://github.com/harbor-framework/harbor) job into TraceRoot
without rerunning the agent. Each trial produces an evaluation result with its verifier scores
and, by default, a trace.

## Quick start

With Python 3.12+ and pip, run the following from the TraceRoot checkout root.
Export `TRACEROOT_API_KEY` with the destination project's API key before importing.

```bash
python -m pip install ./integrations/traceroot-harbor
export TRACEROOT_HOST_URL="https://app.traceroot.ai"   # or your self-hosted URL

traceroot-harbor plan   jobs/my-job   # preview IDs and expected counts offline
traceroot-harbor import jobs/my-job   # upload and verify
traceroot-harbor verify jobs/my-job   # check the saved job against TraceRoot again, read-only
```

## Commands

Use `plan --out plan.json` to save the preview. For results without traces, pass `--no-traces`
to both `import` and `verify`. Use the same `--state-dir` when resuming or verifying an import.
Run `traceroot-harbor import --help` for all import options.

With `import --json`, check `sync.complete` for delivery and `verify.exit_code` for reconciliation
after delivery completes. The CLI exits with `0` on success, `1` for incomplete sync (resume the
import), `2` for a data mismatch, or `3` for a usage or configuration error.

## Identity

Each job creates one run per combination of dataset version, agent name and version, model,
and agent configuration.
Each run stays pinned to its dataset version. Run IDs use Harbor's job ID, falling back to
the configured job name and then the directory name. In that last case, renaming the directory
changes the run ID.

Case IDs use the locked task identity, or the task name and checksum when no lock is available.
Repeated samples of a case get separate result keys. The trial UUID determines the trace ID.
See the [ID functions](src/traceroot_harbor/ids.py) for the exact hashes.

## Rewards

Valid rewards keep their original numeric values. Missing rewards have no score row.
Verifier errors mark the result as errored. Invalid rewards are recorded as score errors
without a numeric value and are excluded from the mean.

## Cost and tokens

TraceRoot derives each result's cost from its trace. The importer uses per-step costs when
available and puts a total-only cost on the root span. A short breakdown gets a residual span.
If the steps exceed the recorded trial cost, verification reports `cost_conflict`.
A trial without a trajectory still gets a minimal trace. If the model name is missing, token
counts remain available in the result's candidate output but the trace has no token columns.

## Limits

- **Task inputs.** The importer reads `instruction.md` from the task path in `lock.json`.
  If the file cannot be read or the file or task directory is a symlink, it uses the task name.
- **Resuming.** Keep the state directory until sync completes. If state is lost while a trace is
  pending, another upload can temporarily duplicate raw span rows until ClickHouse merges them.
- **Retries.** Saved jobs contain only the final attempt of each trial. When the costs and
  completed-trial count are available and the count matches the readable trials, run metadata
  reports discarded spend as `job_retired_attempt_spend`. This total is shared across the job's
  runs. Do not add it across runs. Per-run `retired_attempt_spend` is unset for a multi-run job.
- **Dataset size.** A version accepts at most 1,000 changes. The importer checks every partition's
  case count before writing. Deletions of stale cases also count and are checked at publication.
  The latest version reflects the last job imported into that dataset.
- **Cloud verification.** The public API exposes run summaries. Verifying which individual trial
  received each score requires the local acceptance suite's database checks.

## Acceptance tests

Run `pytest` from the integration directory for the unit tests. To test a real model call, generate J2 below.
Only the generation step calls OpenAI.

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

Build the [J2 image](tests/e2e/codex/Dockerfile) once so Harbor can skip Codex installation
during the trial. If the model endpoint requires a proxy CA, set `HBR_PROXY_CA_CERT` to its
public certificate. The file must not contain a private key.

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

When the key-free preflight prints the Codex version, run the next block **once** with an
OpenAI key for `gpt-5-mini`. This is one billable trial with no trial retries. Codex may make
multiple calls to write `hello` to `/app/hello.txt`.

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

Expect `sync.complete` to be `true`, `sync.missing_traces` to be empty, and `verify` to return
`exit_code: 0`. In **Evaluations**, open the Codex run. Match its trace ID to your plan and
compare its token counts and cost with your saved trial.

### Run the local J2 acceptance test

For local database checks, start the TraceRoot stack with Postgres and ClickHouse and set
`HBR_E2E_SEED` to the absolute path of the shared `seed.py`. Keep the same `HBR_E2E_WORK`.

```bash
python -m pytest -m e2e -rs tests/e2e/test_acceptance.py::test_R9_real_codex_job
```

`1 passed` confirms R9 checked the trace cost, result cost and cached-token usage in the
local databases. `J2 not generated` means it skipped because `$HBR_E2E_WORK/fixtures/J2/jobs/J2`
was missing.
