---
name: run-checks
description: Run the same lint, format, typecheck, and tests CI runs, scoped to the files a change touched; use after editing Python, frontend, or docs, before committing or opening a PR, and when a CI job fails locally.
---

# Run checks

## Steps

1. List the changed files and confirm the branch from the repo root.

   ```bash
   git status --short
   git diff --name-only main...HEAD
   git branch --show-current
   ```

   Completion: you know the changed paths, their groups (Python, frontend, docs, generated artifacts), and the branch is not `main`.

2. Lint Python if any `.py` changed.
   ```bash
   uv run ruff check <paths>
   uv run ruff format --check <paths>
   ```

   Completion: both exit 0. Apply `uv run ruff check --fix <paths>` and `uv run ruff format <paths>` first if needed.

3. Test Python at the smallest scope that covers the change, then broaden.

   ```bash
   uv run pytest tests/rest/test_<area>.py -v
   uv run pytest tests/<area> -v
   uv run coverage run -m pytest tests/ --durations=10
   ```

   Completion: targeted tests pass; run the coverage command when the change touches `backend/` behaviour, since that is CI's backend gate.

4. Install and generate frontend prerequisites when `frontend/` changed.

   ```bash
   (cd frontend && pnpm install --frozen-lockfile)
   pnpm --dir frontend/packages/core db:generate
   pnpm --dir frontend/packages/tools build
   ```

   Completion: Prisma Client exists and `frontend/packages/tools/dist/` is current.

5. Lint and format the frontend.
   ```bash
   (cd frontend && pnpm exec eslint <paths>)
   (cd frontend && pnpm exec prettier --check <paths>)
   ```

   Completion: both exit 0. Use `pnpm run lint` and `pnpm run format:check` when changes span many packages. Paths are relative to `frontend/`.

6. Run the owning package's tests.

   ```bash
   (cd frontend/ui && pnpm test:coverage)
   (cd frontend/packages/core && pnpm test:coverage)
   ```

   Use the package that owns the file (`ui`, `worker`, `mcp`, `packages/core`, `packages/github`, `packages/slack`, `packages/tools`, `ee/agent`). A single test runs with `pnpm exec vitest run <file>`. Completion: that package's coverage command passes.

7. Typecheck with the package builds in CI order: core, github, tools, ee/agent, mcp, worker. The UI is typechecked by `next build`.

   ```bash
   pnpm --dir frontend/ui build
   pnpm --dir frontend/packages/tools build
   ```

   Completion: every changed package's build exits 0.

8. Run docs checks if `docs/` changed.
   ```bash
   node --test tests/docs-*.test.mjs
   uv run pytest tests/docs/test_docs_parity.py -v
   ```

   Completion: both pass, and every new `.mdx` appears in `docs/docs.json`.

9. Check generated artifacts when the public API, widget registry, or tool registry changed.

   ```bash
   uv run python scripts/sync_public_openapi.py --check
   pnpm --dir frontend/packages/tools generate
   git status --short
   ```

   Completion: `--check` exits 0, and `git status --short` shows no generated file changed.
