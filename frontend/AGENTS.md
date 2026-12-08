# frontend

pnpm workspace rooted at `frontend/`. CI uses Node 24 and pnpm 10. Install once from `frontend/`.

## Packages

- `ui/` (`traceroot-ui`): Next.js 16 App Router dashboard. Read `ui/AGENTS.md` first; this Next.js version differs from older training data.
- `worker/` (`traceroot-worker`): billing and detector background jobs (BullMQ, Stripe, Slack, email).
- `mcp/` (`@traceroot/mcp`): MCP server exposing the tool registry over Hono.
- `packages/core/` (`@traceroot/core`): Prisma client owner, shared server logic, loops, signals, email, model resolution.
- `packages/github/`, `packages/slack/`: integration clients.
- `packages/tools/` (`@traceroot-ai/tools`): public tool registry generated from the OpenAPI schema; published to npm.
- `ee/agent/` (`@traceroot/agent`): Enterprise-licensed agent service.

## Commands

`make dev` also syncs `uv`, installs frontend dependencies, generates Prisma Client, builds `@traceroot-ai/tools`, and applies both migration sets before launching.

```bash
(cd frontend && pnpm install --frozen-lockfile)
pnpm --dir frontend/packages/core db:generate
pnpm --dir frontend/packages/tools build
```

Per package, run scripts from that package directory:

| Package           | Dev                                        | Build        | Test                               |
| ----------------- | ------------------------------------------ | ------------ | ---------------------------------- |
| `ui`              | `pnpm dev`                                 | `pnpm build` | `pnpm test` / `pnpm test:coverage` |
| `worker`          | `pnpm dev` (billing), `pnpm dev:detectors` | `pnpm build` | `pnpm test:coverage`               |
| `mcp`             | `pnpm dev`                                 | `pnpm build` | `pnpm test:coverage`               |
| `packages/core`   | n/a                                        | `pnpm build` | `pnpm test:coverage`               |
| `packages/github` | n/a                                        | `pnpm build` | `pnpm test:coverage`               |
| `packages/slack`  | n/a                                        | `pnpm build` | `pnpm test:coverage`               |
| `packages/tools`  | n/a                                        | `pnpm build` | `pnpm test:coverage`               |
| `ee/agent`        | `pnpm dev`                                 | `pnpm build` | `pnpm test:coverage`               |

Workspace-wide lint and format:

```bash
cd frontend && pnpm run lint && pnpm run format:check
```

Prisma schema and migrations live in `packages/core/prisma/`. `db:generate` creates the client; `db:migrate` runs `prisma migrate dev`; `db:push` exists but migrations are the committed path.

`packages/tools` resolves through `dist/`, so build it before running the agent, MCP, worker tests, or a full typecheck. CI builds in this order: core, github, tools, ee/agent, mcp, worker.

## UI structure

- `ui/src/app/`: App Router routes. Project pages live under `app/projects/[projectId]/`.
- `ui/src/components/`: shared components. `components/ui/` holds the primitives.
- `ui/src/features/`: feature folders (traces, alerts, detectors, dashboards, evaluations, integrations, settings) with their own components, hooks, and tests.
- `ui/src/lib/api/`: API client. `fetchNextApi` calls Next.js route handlers with cookies; trace reads call the Python API through `NEXT_PUBLIC_API_URL`.
- `ui/src/lib/api.ts` re-exports the modular client for backwards compatibility; import from the specific module in new code.

Data fetching uses `fetchNextApi` plus TanStack Query (`useQuery`/`useMutation`) in client components. Keep server secrets in route handlers under `app/api/`, not in client components. The design system and primitive inventory are in `ui/DESIGN.md`.

## Tests

Vitest runs unit tests and excludes `e2e/**` (`ui/vitest.config.ts`). Playwright runs the e2e specs in `ui/e2e/`.

```bash
(cd frontend/ui && pnpm exec vitest run src/components/ui/icon-buttons.test.tsx)
(cd frontend/ui && pnpm test:e2e)
```

E2E uses `E2E_BASE_URL` (default `http://localhost:3000`) and needs a running app. Component tests that touch the DOM declare `// @vitest-environment jsdom` at the top of the file.

Postgres-backed tests use `*.db.test.ts` and require `TEST_DATABASE_URL` plus a migrated database; they skip without it. Run one with `cd frontend/packages/core && pnpm exec vitest run <name>.db.test.ts`.
