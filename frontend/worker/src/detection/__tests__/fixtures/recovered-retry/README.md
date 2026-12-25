# Recovered-retry traces

These four synthetic traces are for [traceroot-ai/traceroot#1923](https://github.com/traceroot-ai/traceroot/issues/1923). Each one is a customer lookup followed, when the record is found, by an email of that record. The open question is what the built-in Failure detector should answer.

The user request in every trace is: “Look up customer C-1048 and email me the record.”

| Case | Lookup                                               | Email                 | Failure `identified`             |
| ---- | ---------------------------------------------------- | --------------------- | -------------------------------- |
| A    | Times out once, then the retry returns the record    | `send_email` succeeds | pending maintainer clarification |
| B    | Same timeout, retry, and `send_email` arguments as A | `send_email` fails    | true                             |
| C    | Both attempts time out                               | not attempted         | true                             |
| D    | First attempt returns the record                     | `send_email` succeeds | false                            |

A and B use different span and trace ids. Through the `send_email` request, the other evidence matches. The email result is the first difference, and the final assistant message matches that result.

`labels.json` records those facts, including A’s pending verdict. It is not span input. `buildJudgeInput` is given only the `.jsonl` files.

Each line is one `spans` row in the shape serialized by `GET /api/v1/internal/traces/{trace_id}/spans-jsonl` (`SELECT *`), which is the input `buildJudgeInput` parses. There is no detector-fixture directory on `main`; the row columns follow `row()` in `frontend/worker/src/detection/__tests__/jev-state.test.ts`.

## Validate

From `frontend`, after `corepack pnpm install`:

```powershell
corepack pnpm --filter traceroot-worker exec vitest run src/detection/__tests__/recovered-retry-fixtures.test.ts
```

The test checks that every line parses, parent span ids resolve, A and B match through the email request, and `buildJudgeInput` still shows the timeout, the retry record, and the email outcome. It does not call a model.

## What has been run

`corepack pnpm --filter traceroot-worker exec vitest run src/detection/__tests__/recovered-retry-fixtures.test.ts` passed: 4 tests. They parsed each fixture, resolved parent span ids, compared A and B through the email request, and rendered each trace with `buildJudgeInput`. No model was called, and this does not measure Failure-detector accuracy.
