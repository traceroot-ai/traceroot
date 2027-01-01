# Evaluate an existing detector judgment

This example uses **published `traceroot==0.6.0`** to grade a detector decision
against an independent reviewed label. The detector is an existing LLM judge;
these code scorers run in the offline SDK, not inside the production detector.

## Start with the retained fixture

From this directory, with `uv` and Python 3.11 or newer:

```sh
uv run --no-project --python 3.11 --with-requirements requirements.txt python main.py
uv run --no-project --python 3.11 --with-requirements requirements.txt python -m unittest discover -p 'test_*.py'
```

The default mode is local and account-free, even if a project API key happens to
be present. It loads the synthetic reviewed cases and retained replay decisions
from `../../detector-eval-fixtures/`; it does not call a provider or the platform.
It writes `.artifacts/retained-replay.json`, `eval-run.json` (the SDK result) and
`benchmark.json`. Expected precision/recall/agreement are 0.5; labeled coverage
is 4/6. The deliberately wrong decisions remain failed grades. The command does
not choose a release-gate exit policy; that belongs to your CI acceptance check.

Unavailable/errored/malformed decisions are task errors, missing labels leave
scores unjudged, and neither becomes a clean negative. Metrics use judged,
reviewed cases; coverage uses all labeled cases. A zero denominator is `null`.
The fixtures are illustrative, not evidence of detector accuracy.

## Run a managed replay explicitly

The server must have managed replay enabled and support the pinned detector's
native system OpenAI path. Other provider paths are not implied by this example.
Replay may consume detector allowance and inference usage. Pick a small dataset
and use a stable idempotency key; never retry an interrupted execution under a
fresh key just to make a result appear.

1. Author/freeze your traces and reviewed labels in the source dataset format.
   Keep only the trace envelope in `input`; put the boolean label in `expected`.
   The initial replay requires non-redacted complete recorded evidence. Use
   held-out cases for quality claims rather than the examples used to tune a rubric.
2. Publish that source dataset through the existing SDK with a project reporting
   key for the intended project (this is an explicit platform write):

   ```sh
   export TRACEROOT_HOST_URL=https://app.traceroot.ai
   export TRACEROOT_API_KEY=tr-REPLACE_WITH_PROJECT_KEY
   uv run --no-project --with-requirements requirements.txt python main.py --publish-dataset
   ```

   Keep the printed immutable `dataset_version_id`. Publishing and replaying are
   separate operations. Use `--dataset path.json` for your reviewed dataset.

3. Run the existing CLI's browser login for the same host. In split deployments,
   use `traceroot login --host API_ORIGIN --auth-host WEB_AUTH_ORIGIN`.

   ```sh
   traceroot login --host https://app.traceroot.ai
   uv run --no-project --with-requirements requirements.txt python main.py \
     --live --use-cli-session --project PROJECT_ID --detector DETECTOR_ID \
     --dataset-version DATASET_VERSION_ID --idempotency-key REVIEW_CANDIDATE_1
   ```

`--use-cli-session` is an **example option**, not a new CLI command. It reads only
the selected host's version-1 entry from `TRACEROOT_CREDENTIALS_PATH`,
`$XDG_CONFIG_HOME/traceroot/credentials.json`, or
`~/.config/traceroot/credentials.json`. The saved session's `auth_host` is used
for token minting; a conflicting explicit `--auth-host` is refused. Alternatively,
supply `TRACEROOT_TOKEN` deliberately and select `--auth-host` yourself. Never use
an ingest API key as the member session, copy tokens from logs, or import private
CLI modules. Tokens remain in memory and are not written to artifacts.

The example exchanges the session at the existing `/api/cli/token`, refreshes
short-lived access tokens during polling, and uses the replay API with member
project authorization. Reporting keys do not gain inference execution authority.

The replay ID is saved before polling. If polling times out or the session is
revoked, sign in again, then resume the original execution:

```sh
uv run --no-project --with-requirements requirements.txt python main.py \
  --live --use-cli-session --project PROJECT_ID --dataset-version DATASET_VERSION_ID \
  --replay-id ORIGINAL_REPLAY_ID
```

`--timeout` bounds polling (default 120 seconds, maximum 3600); requests also have
network/response bounds. Pagination is checked for changing provenance or loops.
Your local reviewed case IDs must exactly match the replay's stable
`test_case_id` values. A different source version is refused.

## Report the independent grades

Add `--report` only when you want the SDK to publish a grading run using the
separate project `TRACEROOT_API_KEY`. The grading dataset contains case IDs and
reviewed labels; the **source dataset** contains frozen traces. Run metadata links
the source dataset version, detector, captured configuration, replay and grader
version. The task output retains the replay case identity. These are distinct
source, replay-execution and SDK-grading records.

Remote inference usage is available on the retained replay record. The local
SDK task did not execute that model call, so its trace-derived usage is not the
remote replay cost. Keep result artifacts private when using your own data.

Unit tests use synthetic credentials and injected HTTP functions. They do not
prove browser-login, deployed authorization, provider behavior or remote reporting;
run those checks against an isolated stack before enabling a rollout.
