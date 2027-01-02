# Evaluate an existing detector judgment

Detector replays run an existing detector judge on an immutable dataset version.
They retain decisions and errors without writing production detector runs,
findings, Signals, notifications or RCA. SDK scorers independently grade those
decisions against reviewed labels. The scorer library remains read only.

## Initial capability and operator setup

Replay admission is off unless the control plane has
`DETECTOR_REPLAY_ENABLED=true`. Deploy the additive migration and replay-capable
detector worker before enabling admission. Disabling admission keeps historical
reads available. The ordinary detector worker starts the dedicated replay queue;
no new application server or code execution runtime is required.

The first replay adapter is the native system OpenAI detector model, explicitly
pinned to its current model, protocol and endpoint. Other models, BYOK/custom
endpoints and decision-model adapters return an unsupported capability error.
Production detector support is unchanged. Configure the worker's native provider
credential through the existing deployment secret mechanism.

## Frozen evidence and independent labels

Create/publish a dataset with the existing SDK. Each case input is:

```json
{
  "trace_id": "recorded-trace-id",
  "spans_jsonl": "{\"trace_id\":\"recorded-trace-id\",\"span_id\":\"root\",\"name\":\"agent\",\"output\":\"recorded output\"}",
  "completeness": "complete",
  "redacted": false
}
```

Put the independently reviewed issue-present label in the case's `expected`, not
inside the input. The replay reads only frozen case inputs. A source trace ID is
provenance; it never triggers a live trace download. Complete here describes
recorded evidence and does not establish that external state was observed.
Missing, partial, redacted, malformed or reduced required context is unavailable,
not a clean decision. Cases are limited to 100 per replay, inputs to 8 million
characters per batch, and two active batches per workspace.

## Submit and inspect

Use a member account session/access credential; an SDK ingest key can report an
evaluation but cannot launch replay inference.

`POST /api/v1/public/detector-replays` takes `project_id`, `detector_id`,
`dataset_version_id` and `idempotency_key`. Its 202 response supplies `replay_id`,
`status`, `configuration_hash` and `dataset_version_id`. Repeating the same request
with its key returns the same captured replay; a different request with that key
conflicts. If enqueueing is unavailable, resubmit with the same key.

`GET /api/v1/public/detector-replays/{replay_id}?project_id=...&limit=50` reads
decisions, explicit errors, source identities and known/unknown usage. Follow
`next_cursor` until null. Reading never launches work. `test_case_id` is the
dataset's stable client case identity, distinct from the replay `case_id`.
`identified=true` means an issue was found; it is not a passing grade.

Use the Python or TypeScript `examples/*/detector-eval` reference workflow for the
member credential procedure, independent grading and retained SDK artifacts.
Expected labels never travel in a replay submit/read response. Grading has its
own dataset/run provenance and project reporting key. Remote model usage remains
on the replay record rather than being invented as a local grading task's cost.

## Usage, interruption and lifecycle

Each admitted case reserves one detector allowance slot. A completed judgment or
known inference consumes one scan, including a billed parse failure. Pre-call
errors and unavailable evidence release their reservation. An interrupted call
with unknown usage keeps its reservation and null total usage/cost fields. Any returned earlier-call usage is retained as an explicitly known subtotal; it is never
automatically called again or priced as zero. A new replay is an explicit new
request. Unknown accounting facts require deliberate later reconciliation.

Known replay counts and costs are read together from durable attempt facts and
join the existing detector allowance/hosted-cost meter without changing prices.
They are not also inserted into AIMessage, which would duplicate spend. The
existing production meter remains its own source. Minimal accounting facts
survive evidence/project deletion without retaining trace or prompt payloads;
workspace deletion removes that workspace's facts. Dataset versions remain
pinned while replay evidence refers to them.

## Verification

`bash scripts/test-detector-replay-integration.sh` requires explicitly isolated
Postgres, Redis and ClickHouse URLs. It migrates only the supplied test database
and exercises authorization/admission storage, real queue deduplication, the
shared native judge with a fake completion, interruptions, evidence deletion and
mixed-store metering. Missing services fail the target. It does not call a real
provider or establish detector accuracy. Run real-provider and full browser
walkthroughs separately in their authorized isolated environment.
