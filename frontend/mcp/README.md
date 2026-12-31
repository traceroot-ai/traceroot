# @traceroot/mcp

The hosted MCP server. It serves tools from the shared registry
(`@traceroot-ai/tools`) to any MCP client over Streamable HTTP, and forwards the
caller's credential to the public API, which validates it. Every connection can
read; a connection the user allowed to make changes can also make three kinds
of change (see [Making changes](#making-changes)). It stores nothing and
never reads `INTERNAL_API_SECRET`, so it cannot call the web app's internal
routes. The only credentials it holds are optional ones set below: a project
API key for its own telemetry, and a Slack webhook for its one tool of its own,
`submit_feedback`, which sends feedback the user asks to send to the TraceRoot
team (see [Feedback](#feedback)).

| File                      | Role                                                                                         |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| `src/exposure.ts`         | Which registry tools are exposed (28 reads, plus 3 writes where allowed), checked against it |
| `src/server.ts`           | Builds the tools once; one `McpServer` per request, for the caller's bearer and write grant  |
| `src/tool.ts`             | A registry entry as an MCP tool: dispatch, per-tool shaping, redaction, fit to the budget    |
| `src/validate.ts`         | The SDK's argument validator hook: ajv decides, the errors are rewritten for a model         |
| `src/fit.ts`              | Shrinks an oversized result structurally so it stays valid JSON                              |
| `src/trace-content.ts`    | A trace read withholds trace-level content; list rows drop theirs                            |
| `src/redaction.ts`        | Every result has credentials redacted (by key name, URL parameter and value pattern)         |
| `src/telemetry.ts`        | One stdout line per tool call, and optionally one OTLP span per call                         |
| `src/app.ts`              | Hono app: `/mcp` through the SDK's `createMcpHandler`, `/health`, a 401 for a missing bearer |
| `src/credential-check.ts` | Asks rest if a bearer is valid and can write (cached ~30 s by hash); an invalid one is a 401 |
| `src/feedback.ts`         | `submit_feedback`: confirms the caller, redacts the feedback, posts it to Slack              |

The endpoint serves both the 2026-07-28 protocol and the earlier one.

## Run locally

```sh
pnpm --dir ../packages/tools build
BACKEND_INTERNAL_URL=http://localhost:8000 pnpm dev   # listens on :8200
```

Point an MCP client at it with a project API key:

```json
{ "url": "http://localhost:8200/mcp", "headers": { "Authorization": "Bearer tr-…" } }
```

Or drive it from the terminal:

```sh
MCP_URL=http://localhost:8200/mcp TRACEROOT_API_KEY=tr-… \
  pnpm exec vite-node scripts/smoke.ts get_trace '{"trace_id":"…"}'
```

| Variable                           | Default                    | Meaning                                                                                                                                     |
| ---------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_SERVICE_URL`                  | `http://localhost:8200`    | Its port is the listen port                                                                                                                 |
| `BACKEND_INTERNAL_URL`             | `http://localhost:8000`    | The public API (`rest`)                                                                                                                     |
| `MCP_ALLOWED_HOSTS`                | unset (any)                | Comma-separated hostnames the endpoint answers to                                                                                           |
| `MCP_MAX_RESULT_CHARS`             | `80000`                    | Longest tool result; a longer one is shrunk to fit as valid JSON (see below)                                                                |
| `MCP_OPENAI_APPS_CHALLENGE`        | unset (404)                | Token served as plain text at `/.well-known/openai-apps-challenge`, for OpenAI's domain verification                                        |
| `MCP_GOOGLE_CONNECTED_APPS_TOKENS` | unset (404)                | Comma-separated tokens served as `{"verification_tokens": [...]}` at `/.well-known/google-connected-apps`, for Google's domain verification |
| `TRACEROOT_API_KEY`                | unset (off)                | A TraceRoot project API key; set, each tool call is exported as a span to that project (see below)                                          |
| `TRACEROOT_HOST_URL`               | `https://app.traceroot.ai` | Where that project's TraceRoot API answers                                                                                                  |
| `MCP_FEEDBACK_SLACK_WEBHOOK_URL`   | unset (off)                | Slack incoming webhook that receives `submit_feedback` from a confirmed caller within the per-sender limit, with who sent it (see Feedback) |

## What a tool call returns

- **Arguments are checked by the tool**, not left to the SDK, so a bad call gets
  an `isError` result that names each bad path with the expected type or values,
  unknown keys with the likely intended one, and the accepted top-level shape.
  Arguments sent inside a single `arguments`, `params`, `input` or `args` object
  are unwrapped when the inner object is valid.
- **The result is JSON text, and the same object as `structuredContent`** when it
  is an object. No `outputSchema` is declared.
- **A result over `MCP_MAX_RESULT_CHARS` is shrunk, never cut mid-JSON**: strings
  over 10,000 characters end in `…[truncated N chars]`, then the largest lists
  lose their tails, counted in `_truncated` by path, until it fits. `_hint` says
  which arguments of that tool ask for less.
- **Credentials are redacted from every result**, whatever `fields` asked for:
  values under credential-like keys (`authorization`, `api_key`, `password`,
  `secret`, `token`, `cookie`, …; token counts such as `prompt_tokens` are kept),
  secret URL query parameters and passwords, and values that are credentials on
  their own (`Bearer …`, `sk-…`, private keys). The object that lost a value
  lists the keys in `_redactedKeys`. The rule is the shared capture policy,
  `frontend/packages/core/src/lib/capture-policy.ts`. A `run_sql` column is
  judged by its name, so a credential selected under a neutral alias
  (`SELECT metadata['api_key'] AS k`) is returned unless its value is a
  credential on its own.

## Making changes

Every connection gets the 28 reads. A connection also gets three writes when
the credential check answers `can_write: true`, which rest does only for an
OAuth sign-in the user turned "Allow changes" on for, by someone with the
MEMBER role or higher in the project:

| Tool                | What it changes              | `destructiveHint` |
| ------------------- | ---------------------------- | ----------------- |
| `set_signal_status` | Resolves or reopens a signal | `true`            |
| `create_detector`   | Creates a detector           | `false`           |
| `create_widget`     | Adds a chart to a dashboard  | `false`           |

All three are `readOnlyHint: false, openWorldHint: false`. An API key, an
OAuth sign-in without "Allow changes", an answer without the field and a check
that did not answer all get the reads only. Their instructions say that
changes need signing in with "Allow changes" turned on, since an API key itself
never gets the writes; on a server with sign-in off (see
[Signing in with OAuth](#signing-in-with-oauth)) they say only that the tools
cannot change anything. A connection with the writes is told to say what a
change will do and wait for the user's yes, and that nothing can be deleted.

- **The project is the credential's.** As on the reads, `project_id` is hidden;
  the server sends the project from the credential check's answer with every
  write, and an argument that names one is refused before anything is sent.
  rest checks the grant and the project again on every write.
- **A write refused as read-only says what to do.** When the tools were listed
  while the connection could write and it has lost "Allow changes" since, rest
  answers the write 403 while the credential check's answer is still cached
  (30 seconds by default); the tool error keeps rest's detail and adds that the
  user has to reconnect with "Allow changes" turned on, which a viewer can do
  only after a workspace admin gives them the member role. After that, a
  sign-in that cannot write, including a viewer's, gets the same refusal and
  guidance for a write it calls, without the call reaching rest, and its next
  tool list is the read-only one. An API key's call to a write is an unknown
  tool. Other refusals, such as a missing role, are returned as rest worded
  them.
- **Each write is checked at startup.** `exposedWriteEntries` stops the server
  unless every exposed write is a project write that asks for confirmation and
  needs MEMBER. Every other registry write is in `NOT_ON_MCP` with the reason
  it is not offered (deletes fail closed: they need a confirmation step this
  server does not have), and a test fails on a registry write in neither list.

## Telemetry

Every tool call logs one JSON line to stdout:
`{"event":"mcp_tool_call","tool":"get_trace","duration_ms":84,"is_error":false}`.
With `TRACEROOT_API_KEY` set, the TraceRoot SDK also exports each call, batched,
as a server span (`tools/call <tool>`) to the project that owns the key, with
the tool name, the client's name and version (from its handshake, or the
User-Agent), duration, outcome and error kind, backend status, result size,
truncation, redaction count, and whether the arguments were unwrapped. Argument
values and result content are never recorded. In `docker-compose.prod.yml` the
key and host are set as `MCP_TELEMETRY_API_KEY` and `MCP_TELEMETRY_HOST_URL`
(default `http://rest:8000`, the deployment's own API).

A failed export is logged and dropped; it never affects a call.

## Feedback

`submit_feedback` is not a registry tool, and every connection has it. It
changes nothing in TraceRoot, but it posts outside it, so its annotations say
`readOnlyHint: false, openWorldHint: true`. Its description and the server
instructions say to call it only when the user asks to send feedback.

It sends nothing unless `GET /api/v1/public/whoami/check` names the caller (a
kind and a project): when that check fails or names no one, the call is an
error and nothing leaves the server. Every free-text field goes through the
credential redaction above first. Then:

- **Slack**, when `MCP_FEEDBACK_SLACK_WEBHOOK_URL` is set: the submission, with
  the sender's name, email, user id or API key name and project, and the
  client's name and version.
- **GitHub**, never directly. When the call sets `github_issue_link`, the answer
  carries a link to `traceroot-ai/traceroot/issues/new` prefilled with the
  feedback and the client name (never the sender or the project), which the
  user reads, edits and submits themselves.

The answer says what happened: `delivered: true` only when Slack accepted the
post; with no webhook set, or when the post fails (logged as
`mcp_feedback_delivery_failed`, without the feedback text), it says the team
did not receive it. When Slack is configured, each sender (a user, or a
project's API key) can make at most 20 delivery attempts a clock hour, counted
per server process; failed attempts count too, and past the limit the answer
says it was reached.

## Parity check

`scripts/parity.ts` calls each of the 28 reads over MCP and compares the result
with a baseline: the pinned `traceroot-cli` (`--json`) for 24 tools, and a plain
HTTP request to the public API for the 4 the CLI has no command for
(`list_sessions`, `get_session`, `get_dashboard_data`, `run_widget_query`). The
mapping and the short allow-list of expected differences are in
`scripts/parity-cases.ts`; any other difference fails the run. The harness
compares the result text, and passes the baseline through the same credential
redaction the server applies, so redaction is the only other difference allowed.

The three writes have cases too, each compared with a plain HTTP request that
names the project while the MCP call names none, so a pass means the server
sent the credential's project. They change data, so only the fixture run makes
them, with `--writes`, against a stand-in whose credential check answers
`can_write: true` and which refuses a write that names another project. A live
run never makes them.

```sh
# Fast loop on fixtures (fake data; says the harness and service agree, not that the API does)
pnpm parity:mock [--writes]

# Against a live stack (reads only)
pnpm parity --url http://localhost:8200/mcp --key tr-… --host http://localhost:8000 \
  [--only get_trace] [--run-id <evaluation run id>]
```

Each id a case needs comes from the first row of its list tool, and a widget id
comes from the first widget `get_dashboard` returns; `get_evaluation_run` reads
the newest run unless `--run-id` names another. A call with no seed data is
reported as SKIP and the run exits non-zero.

## Signing in with OAuth

By default the endpoint takes a project API key as a bearer. To let an assistant
(Claude, ChatGPT and others) connect with a sign-in instead, set on this service:

| Variable           | Value                                                                 |
| ------------------ | --------------------------------------------------------------------- |
| `MCP_RESOURCE_URL` | this endpoint's public URL, for example `https://mcp.example.com/mcp` |
| `TRACEROOT_UI_URL` | where the web app answers from this service, e.g. `http://web:3000`   |

The web app needs the same `MCP_RESOURCE_URL`, and rest needs
`TRACEROOT_OAUTH_ISSUER` and `TRACEROOT_OAUTH_AUDIENCES` (see `docker-compose.prod.yml`).
With both set, an unauthenticated request is answered 401 with a pointer to
`/.well-known/oauth-protected-resource/mcp`, which names the sign-in server: the
issuer the web app's own authorization-server metadata names, read on first use.
The 401 asks for `mcp:read mcp:write offline_access`; the sign-in offers the write
scope as an "Allow changes" switch that is off by default (see
[Making changes](#making-changes)). The server does not verify OAuth tokens itself:
like a key, a token is forwarded to rest, which checks the signature, the audience,
the scope (`mcp:write`, on the token and the user's live consent, for the three
writes), the project chosen at consent, and that the connection has not been
revoked. API keys keep working.

Before a request reaches the SDK, the server asks rest about its bearer
(`GET /api/v1/public/whoami/check`, which runs the tools' own auth) and answers a
refused one with `401` and `WWW-Authenticate: Bearer error="invalid_token"`,
which is what makes a client refresh or sign in again. The verdict is cached for
30 seconds by a hash of the credential; within that window a request whose tool
call rest answers 401 is itself answered with that `401`. A credential rest accepts but refuses for
another reason (403, no access to the project) is let through, so the tool
results say why. If rest does not answer, the request is let through too: rest
still checks every tool call.
