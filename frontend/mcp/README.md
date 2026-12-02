# @traceroot/mcp

The hosted MCP server. It serves tools from the shared registry
(`@traceroot-ai/tools`) to any MCP client over Streamable HTTP, and forwards the
caller's credential to the public API, which validates it. It stores nothing and
never reads `INTERNAL_API_SECRET`, so it cannot call the web app's internal
routes. The only credentials it holds are optional ones set below: a project
API key for its own telemetry, and a Slack webhook and GitHub App private key
for its one tool of its own, `submit_feedback`, which sends an assistant's
feedback to the TraceRoot team (see [Feedback](#feedback)).

| File                      | Role                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/exposure.ts`         | Which registry tools are exposed (milestone 1: 24 reads), checked against the registry         |
| `src/server.ts`           | Builds the tools once; one `McpServer` per request, bound to the caller's bearer               |
| `src/tool.ts`             | A registry entry as an MCP tool: dispatch, per-tool shaping, redaction, fit to the budget      |
| `src/validate.ts`         | The SDK's argument validator hook: ajv decides, the errors are rewritten for a model           |
| `src/fit.ts`              | Shrinks an oversized result structurally so it stays valid JSON                                |
| `src/trace-content.ts`    | A trace read withholds trace-level content; list rows drop theirs                              |
| `src/redaction.ts`        | Every result has credentials redacted (by key name, URL parameter and value pattern)           |
| `src/telemetry.ts`        | One stdout line per tool call, and optionally one OTLP span per call                           |
| `src/app.ts`              | Hono app: `/mcp` through the SDK's `createMcpHandler`, `/health`, a 401 for a missing bearer   |
| `src/credential-check.ts` | Asks rest whether a bearer is accepted (cached ~30 s by hash) so a refused one gets a 401      |
| `src/feedback.ts`         | `submit_feedback`: redacts the feedback, posts it to Slack, files a GitHub issue on request    |
| `src/github-issues.ts`    | Files or comments on an issue through `@traceroot/github` auth, caching the installation token |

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

| Variable                              | Default                    | Meaning                                                                                                                                     |
| ------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_SERVICE_URL`                     | `http://localhost:8200`    | Its port is the listen port                                                                                                                 |
| `BACKEND_INTERNAL_URL`                | `http://localhost:8000`    | The public API (`rest`)                                                                                                                     |
| `MCP_ALLOWED_HOSTS`                   | unset (any)                | Comma-separated hostnames the endpoint answers to                                                                                           |
| `MCP_MAX_RESULT_CHARS`                | `80000`                    | Longest tool result; a longer one is shrunk to fit as valid JSON (see below)                                                                |
| `MCP_OPENAI_APPS_CHALLENGE`           | unset (404)                | Token served as plain text at `/.well-known/openai-apps-challenge`, for OpenAI's domain verification                                        |
| `MCP_GOOGLE_CONNECTED_APPS_TOKENS`    | unset (404)                | Comma-separated tokens served as `{"verification_tokens": [...]}` at `/.well-known/google-connected-apps`, for Google's domain verification |
| `TRACEROOT_API_KEY`                   | unset (off)                | A TraceRoot project API key; set, each tool call is exported as a span to that project (see below)                                          |
| `TRACEROOT_HOST_URL`                  | `https://app.traceroot.ai` | Where that project's TraceRoot API answers                                                                                                  |
| `MCP_FEEDBACK_SLACK_WEBHOOK_URL`      | unset (off)                | Slack incoming webhook that receives every `submit_feedback` call, with who sent it                                                         |
| `MCP_FEEDBACK_GITHUB_APP_ID`          | unset (off)                | GitHub App that files feedback issues; set with the two below, or none of them                                                              |
| `MCP_FEEDBACK_GITHUB_APP_PRIVATE_KEY` | unset (off)                | That App's private key (PEM; literal `\n` accepted)                                                                                         |
| `MCP_FEEDBACK_GITHUB_INSTALLATION_ID` | unset (off)                | Its installation on `traceroot-ai/traceroot` (Issues: read and write)                                                                       |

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

`submit_feedback` is not a registry tool, and it is the one tool here that is
not read-only: it changes nothing in TraceRoot, but it posts outside it, so its
annotations say `readOnlyHint: false, openWorldHint: true`. Any authenticated caller may use it.
Every free-text field goes through the credential redaction above first. Then:

- **Slack**, when `MCP_FEEDBACK_SLACK_WEBHOOK_URL` is set: every submission, with
  the sender's name, email, user id or API key name and project (from
  `GET /api/v1/public/whoami/check`), and the client's name and version.
- **GitHub**, when the GitHub App is configured and the call sets
  `file_github_issue`: a public issue in `traceroot-ai/traceroot` titled
  `[MCP feedback] <summary>` and labelled `needs approval`, with the feedback
  fields and the client name but never the sender, the project or
  `user_request`. An open
  issue with that label and the same title gets a comment instead. At most 3 issues or comments
  a day (UTC) per user (per key when there is no user) and 30 a day in all. The
  counts are kept in memory, so each server process has its own and a restart
  resets them.

A destination that is off or fails is skipped and logged
(`mcp_feedback_delivery_failed`); the call always answers `received: true`, with
`github_issue_url` or `github_issue_skipped_reason` when an issue was asked for.

## Parity check

`scripts/parity.ts` calls each of the 24 tools over MCP and compares the result
with a baseline: the pinned `traceroot-cli` (`--json`) for 20 tools, and a plain
HTTP request to the public API for the 4 the CLI has no command for
(`list_sessions`, `get_session`, `get_dashboard_data`, `run_widget_query`). The
mapping and the short allow-list of expected differences are in
`scripts/parity-cases.ts`; any other difference fails the run. The harness
compares the result text, and passes the baseline through the same credential
redaction the server applies, so redaction is the only other difference allowed.

```sh
# Fast loop on fixtures (fake data; says the harness and service agree, not that the API does)
pnpm parity:mock

# Against a live stack
pnpm parity --url http://localhost:8200/mcp --key tr-… --host http://localhost:8000 \
  [--only get_trace] [--run-id <evaluation run id>]
```

`get_evaluation_run` has no list tool, so a live run needs `--run-id`; a call
with no seed data is reported as SKIP and the run exits non-zero.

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
issuer the web app's own authorization-server metadata names, read on first use. The
server does not verify OAuth tokens itself: like a key, a token is forwarded to
rest, which checks the signature, the audience, the read scope, the project
chosen at consent, and that the connection has not been revoked. API keys keep
working.

Before a request reaches the SDK, the server asks rest about its bearer
(`GET /api/v1/public/whoami/check`, which runs the tools' own auth) and answers a
refused one with `401` and `WWW-Authenticate: Bearer error="invalid_token"`,
which is what makes a client refresh or sign in again. The verdict is cached for
30 seconds by a hash of the credential; within that window a request whose tool
call rest answers 401 is itself answered with that `401`. A credential rest accepts but refuses for
another reason (403, no access to the project) is let through, so the tool
results say why. If rest does not answer, the request is let through too: rest
still checks every tool call.
