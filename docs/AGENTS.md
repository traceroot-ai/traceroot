# docs

Mintlify content for traceroot. `docs/docs.json` owns theme, logo, navigation, redirects, and footer links. Content is `.mdx`; URLs drop the extension.

## Structure

- `docs.json`: navigation tabs (`Documentation`, `Integrations`, `API Reference`) with nested `groups` and `pages`. Page entries are paths relative to `docs/` without `.mdx`.
- `getting-started/`, `tracing/`, `integrations/`, `cli/`, `mcp/`, `detectors/`, `alerts/`, `signals/`, `evals/`, `dashboards/`, `ai-agent/`: product sections.
- `api-reference/`: generated `openapi.json` plus reference pages.
- `custom.css`, `footer.css`, `footer.js`, `favicon.js`, `brand/`: docs presentation. `brand/README.md` explains each asset snapshot.
- `skill.md`: the published end-user product skill; edit it only for product-facing changes.

Every `docs/**/*.mdx` must be listed in `docs/docs.json` navigation. `tests/docs/test_docs_parity.py` fails when a page is on disk but absent from navigation, or declared but missing.

## Preview and validate

Run the pinned CLI from `docs/` with Node 24:

```bash
npx --yes mint@4.2.1204 dev --no-open --no-telemetry --port 3000
npx --yes mint@4.2.1204 validate
npx --yes mint@4.2.1204 broken-links
```

The dev server serves from `/`, not `/docs`. Open `http://localhost:3000/getting-started/introduction`.

Docs are intentionally light-only: `appearance.default: "light"` and `strict: true`. Do not add a theme switch or CSS that overrides the policy.

## Integration pages

`docs/integrations/*.mdx` follow the eight-section template documented in `docs/README.md`. Follow `.claude/skills/write-integration-doc/SKILL.md` for drafting, validation, and the full checklist.

To add a page, create the `.mdx`, add it to the correct `Integrations` group in `docs/docs.json`, and add a card to `docs/integrations/overview.mdx`. The parity test cross-checks the overview cards against the in-app picker at `frontend/ui/src/features/traces/components/GettingStarted/integrations.tsx` and the fixtures in `tests/docs/fixtures/`.

## Doc tests

```bash
node --test tests/docs-*.test.mjs
uv run pytest tests/docs/test_docs_parity.py -v
```

The Python parity suite checks navigation/MDX parity, integration overview/picker/fixture parity, BYOK model parity, CLI reference parity, and snippet drift. When the public API changes, regenerate the OpenAPI copies and CLI reference:

```bash
uv run python scripts/sync_public_openapi.py
uv run python scripts/sync_cli_reference.py
uv run python scripts/sync_doc_snippets.py
```

Each script has a `--check` mode for drift detection. Doc snippets are synced from marked blocks in `examples/`; edit the example, then regenerate.
