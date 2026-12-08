---
name: write-integration-doc
description: Add or update a traceroot integration page in the Mintlify docs, wire it into docs.json and the integrations overview, and satisfy the docs parity tests; use for a new SDK, framework, model provider, coding agent, tool, or sign-in integration page under docs/integrations.
---

# Write an integration doc

## Steps

1. Confirm the integration surface. Framework and model-provider pages document a tracing SDK setup. Coding-agent, tool, and API pages have no runnable example and omit "Run the example".

   Completion: the page type is chosen and the slug matches the existing naming in `docs/integrations/`.

2. Create `docs/integrations/<slug>.mdx` with the eight sections from `docs/README.md`, in order:

   `## Install`, `## Set up`, `## Usage`, `## Verify`, `## What gets captured`, `## Limitations`, `## Run the example`, `## Next steps`.

   `docs/README.md` owns the rules for each section. Completion: the file contains all required sections for its page type.

3. Add the page to the correct group in `docs/docs.json` under the `Integrations` tab. Use the path without `.mdx`, for example `integrations/<slug>`. Place it in Frameworks, Model Providers, Coding Agents, Tools and APIs, or Sign-in.

   Completion: `uv run pytest tests/docs/test_docs_parity.py::test_docs_json_mdx_parity -v` passes.

4. Add the card to `docs/integrations/overview.mdx` with `href="/integrations/<slug>"`, matching the surrounding `IntegrationCard` markup.

   Completion: the overview grid lists the new slug.

5. Keep the in-app picker and fixtures in sync when the page has a card. The parity test compares the overview against `frontend/ui/src/features/traces/components/GettingStarted/integrations.tsx` (`id: "<slug>"`) and the fixtures in `tests/docs/fixtures/`. Tool, coding-agent, sign-in, and sandbox pages are allowlisted; other pages must also exist in the Python/TypeScript SDK fixtures.

   Completion: `uv run pytest tests/docs/test_docs_parity.py::test_integrations_overview_parity -v` passes.

6. Link a runnable sample when the integration is a framework or model provider. Put the sample under `examples/` and use the `[start:<name>]` / `[end:<name>]` markers if the docs embed it. Regenerate embedded snippets:

   ```bash
   uv run python scripts/sync_doc_snippets.py
   ```

   Completion: the example runs, the doc links it, and the snippet sync produces no unexpected diff.

7. Validate with the pinned Mintlify CLI and run docs tests.

   ```bash
   (cd docs && npx --yes mint@4.2.1204 validate)
   (cd docs && npx --yes mint@4.2.1204 broken-links)
   node --test tests/docs-*.test.mjs
   uv run pytest tests/docs/test_docs_parity.py -v
   ```

   Completion: no broken links, no validation errors, and the full docs parity suite passes.

8. If the page changes the CLI or API reference, regenerate those artifacts too.

   ```bash
   uv run python scripts/sync_cli_reference.py
   uv run python scripts/sync_public_openapi.py
   ```

   Completion: both scripts report up to date, and only intended files changed.
