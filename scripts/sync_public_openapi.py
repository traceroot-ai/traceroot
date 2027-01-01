"""Generate or verify the committed generated artifacts of the public contract:
the public OpenAPI document, its docs copy, and the widget field registry snapshot.

  uv run python scripts/sync_public_openapi.py            # write the artifacts
  uv run python scripts/sync_public_openapi.py --check    # exit 1 if any drifts
  uv run python scripts/sync_public_openapi.py <path>     # write the OpenAPI
                                                          # document to a custom
                                                          # path (docs copy and
                                                          # snapshot skipped)

The schema-building logic lives in `rest.openapi_public` / `rest.services.
widget_registry` so it is importable and testable; this file is just the CLI +
the canonical artifact locations.
"""

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))

from rest.main import app  # noqa: E402
from rest.openapi_public import build_docs_schema, build_public_schema, render  # noqa: E402
from rest.services.widget_registry import render_registry_snapshot  # noqa: E402

ARTIFACT = ROOT / "backend" / "rest" / "openapi" / "public.json"
# Mintlify only reads files inside docs/, so the API reference reads this copy;
# the drift test (tests/rest/test_public_openapi.py) keeps it in step.
DOCS_ARTIFACT = ROOT / "docs" / "api-reference" / "openapi.json"
# The frontend write service validates widget specs against this snapshot; the
# backend drift test (tests/rest/test_widget_registry.py) keeps it honest.
REGISTRY_SNAPSHOT = (
    ROOT / "frontend" / "ui" / "src" / "features" / "dashboards" / "widget-registry.generated.json"
)


def _check(artifact: Path, rendered: str, regenerate_hint: str) -> int:
    if not artifact.exists():
        print(f"Missing generated artifact: {artifact}", file=sys.stderr)
        return 1
    if artifact.read_text(encoding="utf-8") != rendered:
        print(f"{artifact.name} is stale. Regenerate with `{regenerate_hint}`.", file=sys.stderr)
        return 1
    print(f"{artifact.name} is up to date.", file=sys.stderr)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Regenerate the public OpenAPI document, docs copy and widget field registry.",
        allow_abbrev=False,
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Fail if any artifact is stale")
    mode.add_argument("path", nargs="?", type=Path, help="Write only the OpenAPI document here")
    args = parser.parse_args(argv)

    schema = build_public_schema(app)
    rendered = render(schema)
    docs_rendered = render(build_docs_schema(schema))
    snapshot = render_registry_snapshot()
    hint = "uv run python scripts/sync_public_openapi.py"

    if args.check:
        return max(
            _check(ARTIFACT, rendered, hint),
            _check(DOCS_ARTIFACT, docs_rendered, hint),
            _check(REGISTRY_SNAPSHOT, snapshot, hint),
        )

    out = args.path or ARTIFACT
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(rendered, encoding="utf-8")
    print(f"Wrote {len(schema['paths'])} public paths to {out}", file=sys.stderr)
    if args.path is None:
        DOCS_ARTIFACT.parent.mkdir(parents=True, exist_ok=True)
        DOCS_ARTIFACT.write_text(docs_rendered, encoding="utf-8")
        print(f"Wrote the docs copy to {DOCS_ARTIFACT}", file=sys.stderr)
        REGISTRY_SNAPSHOT.write_text(snapshot, encoding="utf-8")
        print(f"Wrote widget registry snapshot to {REGISTRY_SNAPSHOT}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
