"""Parity and drift tests between documentation and codebase contracts.

Guards against documentation drift for:
1. docs/docs.json navigation tree vs .mdx files on disk.
2. docs/integrations/overview.mdx vs the in-app picker (integrations.tsx) and fixtures.
3. docs/ai-agent/byok.mdx BYOK model catalog vs ADAPTER_MODELS in llm-providers.ts.
4. CLI command reference in docs/cli/get-started.mdx vs public.json + placements.
5. Embedded doc code blocks in docs/ vs runnable examples.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
DOCS_DIR = REPO_ROOT / "docs"
FRONTEND_DIR = REPO_ROOT / "frontend"
EXAMPLES_DIR = REPO_ROOT / "examples"
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"


def _extract_pages_from_docs_json(nav_node: Any) -> list[str]:
    """Recursively collect page paths from docs.json navigation."""
    pages: list[str] = []
    if isinstance(nav_node, dict):
        if "pages" in nav_node and isinstance(nav_node["pages"], list):
            for item in nav_node["pages"]:
                if isinstance(item, str):
                    pages.append(item)
                elif isinstance(item, dict):
                    pages.extend(_extract_pages_from_docs_json(item))
        for key, value in nav_node.items():
            if key != "pages" and isinstance(value, (dict, list)):
                pages.extend(_extract_pages_from_docs_json(value))
    elif isinstance(nav_node, list):
        for item in nav_node:
            pages.extend(_extract_pages_from_docs_json(item))
    return pages


def test_docs_json_mdx_parity() -> None:
    """Every page in docs.json exists as an .mdx file, and every non-hidden .mdx is in docs.json."""
    docs_json_path = DOCS_DIR / "docs.json"
    assert docs_json_path.exists(), f"Missing {docs_json_path.relative_to(REPO_ROOT)}"

    docs_json = json.loads(docs_json_path.read_text(encoding="utf-8"))
    navigation = docs_json.get("navigation", {})
    declared_pages = set(_extract_pages_from_docs_json(navigation))

    disk_pages: set[str] = set()
    for mdx_path in DOCS_DIR.rglob("*.mdx"):
        rel_str = str(mdx_path.relative_to(DOCS_DIR).with_suffix(""))
        disk_pages.add(rel_str)

    missing_on_disk = declared_pages - disk_pages
    extra_on_disk = disk_pages - declared_pages

    assert not missing_on_disk, (
        f"Pages declared in docs.json but missing from disk: {sorted(missing_on_disk)}"
    )
    assert not extra_on_disk, (
        f"MDX files on disk not declared in docs.json navigation: {sorted(extra_on_disk)}"
    )


def test_integrations_overview_parity() -> None:
    """The integrations in docs/integrations/overview.mdx match the in-app picker and SDK contracts."""
    overview_path = DOCS_DIR / "integrations" / "overview.mdx"
    assert overview_path.exists(), f"Missing {overview_path.relative_to(REPO_ROOT)}"

    overview_content = overview_path.read_text(encoding="utf-8")
    # Match href="/integrations/<id>"
    docs_integrations = set(re.findall(r'href="/integrations/([a-zA-Z0-9-]+)"', overview_content))
    # Exclude pages that are not provider cards: internal-models is a general
    # page, and openai-compatible documents a configuration pattern shared by
    # several providers rather than an SDK integration of its own.
    docs_integrations.discard("internal-models")
    docs_integrations.discard("openai-compatible")

    # In-app picker source
    picker_path = (
        FRONTEND_DIR
        / "ui"
        / "src"
        / "features"
        / "traces"
        / "components"
        / "GettingStarted"
        / "integrations.tsx"
    )
    assert picker_path.exists(), f"Missing {picker_path.relative_to(REPO_ROOT)}"

    picker_content = picker_path.read_text(encoding="utf-8")
    picker_integrations = set(re.findall(r'id:\s*"([a-zA-Z0-9-]+)"', picker_content))

    missing_in_docs = picker_integrations - docs_integrations
    # Overview pages with no in-app picker card:
    no_picker_card_docs = {
        "agentid",
        "docker",
        "daytona",
        "smol-machines",
        "boxlite",
        "claude-code",
        "codex",
        "harbor",
        "pi-cli",
        "exa",
        "notte",
        "predictleads",
        "tavily",
        "tinyfish",
    }
    # typesafe is documented in docs before in-app picker card onboarding:
    extra_in_docs = (docs_integrations - picker_integrations) - {"typesafe"} - no_picker_card_docs

    assert not missing_in_docs, (
        f"Integrations in in-app picker missing from docs/integrations/overview.mdx: {sorted(missing_in_docs)}"
    )
    assert not extra_in_docs, (
        f"Integrations in docs/integrations/overview.mdx missing from in-app picker: {sorted(extra_in_docs)}"
    )

    # Check vendored Python integration enum fixture
    py_fixture = FIXTURES_DIR / "python-integrations.json"
    assert py_fixture.exists(), f"Missing {py_fixture.relative_to(REPO_ROOT)}"
    py_data = json.loads(py_fixture.read_text(encoding="utf-8"))
    py_integrations = {i.replace("_", "-") for i in py_data.get("integrations", [])}
    # Python enum names to doc page slug mappings
    py_slug_aliases = {
        "agent-framework": "microsoft-agent-framework",
        "google-genai": "gemini",
        "llama-index": "llamaindex",
        "openai-agents": "openai-agents-sdk",
    }
    py_mapped = {py_slug_aliases.get(s, s) for s in py_integrations}

    # Bidirectional: Python enum entries missing from docs (groq and bedrock use provider configs without dedicated cards yet)
    missing_py_in_docs = (py_mapped - docs_integrations) - {"bedrock", "groq"}
    assert not missing_py_in_docs, (
        f"Python Integration enum entries missing from docs/integrations/overview.mdx: {sorted(missing_py_in_docs)}"
    )

    # Bidirectional: Docs pages not in Python Integration enum (TypeScript-only or external integrations)
    non_py_docs = {
        "langchain-deepagents",
        "mastra",
        "openrouter",
        "pi",
        "typesafe",
        "vercel-ai",
    } | no_picker_card_docs
    unexpected_docs_non_py = (docs_integrations - py_mapped) - non_py_docs
    assert not unexpected_docs_non_py, (
        f"Docs integrations not present in Python Integration enum or allowed non-Python set: {sorted(unexpected_docs_non_py)}"
    )

    # Check vendored SDK READMEs integration list fixture
    sdk_fixture = FIXTURES_DIR / "sdk-readmes-integrations.json"
    assert sdk_fixture.exists(), f"Missing {sdk_fixture.relative_to(REPO_ROOT)}"
    sdk_data = json.loads(sdk_fixture.read_text(encoding="utf-8"))

    all_sdk_slugs: set[str] = set()
    for lang, sdk_integrations in sdk_data.items():
        sdk_slugs = {
            py_slug_aliases.get(i.replace("_", "-"), i.replace("_", "-")) for i in sdk_integrations
        }
        all_sdk_slugs |= sdk_slugs
        missing_sdk = (sdk_slugs - docs_integrations) - {"bedrock", "groq"}
        assert not missing_sdk, (
            f"SDK README ({lang}) integrations missing from docs/integrations/overview.mdx: {sorted(missing_sdk)}"
        )

    # Bidirectional: Docs pages that no SDK README lists
    known_non_sdk_docs = {"langchain-deepagents", "openrouter", "typesafe"} | no_picker_card_docs
    docs_missing_from_sdk = (docs_integrations - all_sdk_slugs) - known_non_sdk_docs
    assert not docs_missing_from_sdk, (
        f"Docs integrations missing from all SDK READMEs and not in known non-SDK set: {sorted(docs_missing_from_sdk)}"
    )


def test_byok_models_parity() -> None:
    """The BYOK model catalog in docs/ai-agent/byok.mdx matches ADAPTER_MODELS in llm-providers.ts."""
    llm_providers_path = FRONTEND_DIR / "packages" / "core" / "src" / "llm-providers.ts"
    assert llm_providers_path.exists(), f"Missing {llm_providers_path.relative_to(REPO_ROOT)}"

    source = llm_providers_path.read_text(encoding="utf-8")
    start_idx = source.find("export const ADAPTER_MODELS")
    assert start_idx != -1, "Could not find ADAPTER_MODELS declaration in llm-providers.ts"
    end_idx = source.find("\n};", start_idx)
    adapter_models_str = source[start_idx:end_idx]

    code_model_ids = set(re.findall(r'id:\s*"([^"]+)"', adapter_models_str))
    assert len(code_model_ids) > 0, "No model IDs parsed from ADAPTER_MODELS"

    byok_path = DOCS_DIR / "ai-agent" / "byok.mdx"
    assert byok_path.exists(), f"Missing {byok_path.relative_to(REPO_ROOT)}"

    byok_content = byok_path.read_text(encoding="utf-8")
    # ADAPTER_MODELS is mirrored by the BYOK model catalog table; the Default
    # Models table above it mirrors SYSTEM_MODELS instead.
    models_table_match = re.search(r"## BYOK model catalog.*?(?=##|\Z)", byok_content, re.DOTALL)
    assert models_table_match, (
        "Could not find '## BYOK model catalog' section in docs/ai-agent/byok.mdx"
    )

    models_section = models_table_match.group(0)
    docs_model_ids = set(re.findall(r"`([a-zA-Z0-9.-]+)`", models_section))

    missing_models = code_model_ids - docs_model_ids
    extra_models = docs_model_ids - code_model_ids

    assert not missing_models, (
        f"Missing models in the docs/ai-agent/byok.mdx BYOK model catalog "
        f"from ADAPTER_MODELS: {sorted(missing_models)}"
    )
    assert not extra_models, (
        f"Extra models in the docs/ai-agent/byok.mdx BYOK model catalog "
        f"not in ADAPTER_MODELS: {sorted(extra_models)}"
    )


def test_cli_reference_parity() -> None:
    """CLI reference in docs/cli/get-started.mdx must match generated output and pinned source commit."""
    placements_path = FIXTURES_DIR / "cli-placements.json"
    assert placements_path.exists(), f"Missing {placements_path.relative_to(REPO_ROOT)}"
    placements_data = json.loads(placements_path.read_text(encoding="utf-8"))

    source_commit = placements_data.get("source_commit")
    assert (
        isinstance(source_commit, str) and re.fullmatch(r"[0-9a-f]{40}", source_commit) is not None
    ), (
        f"{placements_path.name} must record a 40-character source_commit SHA tying it to "
        "traceroot-cli/src/registry/naming.ts."
    )

    script_path = REPO_ROOT / "scripts" / "sync_cli_reference.py"
    assert script_path.exists(), f"Missing {script_path.relative_to(REPO_ROOT)}"

    result = subprocess.run(
        [sys.executable, str(script_path), "--check"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, (
        f"CLI reference is out of sync:\nstdout: {result.stdout}\nstderr: {result.stderr}"
    )


def test_snippets_drift_parity() -> None:
    """Embedded doc code blocks in docs/ pages must match examples/."""
    script_path = REPO_ROOT / "scripts" / "sync_doc_snippets.py"
    assert script_path.exists(), f"Missing {script_path.relative_to(REPO_ROOT)}"

    result = subprocess.run(
        [sys.executable, str(script_path), "--check"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, (
        f"Doc snippets are out of sync with examples/:\nstdout: {result.stdout}\nstderr: {result.stderr}"
    )


def _parse_version_tuple(raw: str) -> tuple[int, ...]:
    return tuple(int(part) for part in raw.split("."))


def test_example_sdk_version_floors() -> None:
    """Every example allows current traceroot SDK releases without 0.x lock-in."""
    py_reqs = sorted(EXAMPLES_DIR.glob("python/*/requirements.txt"))
    assert py_reqs, "No Python example requirements.txt files found"

    for req_path in py_reqs:
        lines = [
            line.split("#", 1)[0].strip()
            for line in req_path.read_text(encoding="utf-8").splitlines()
        ]
        traceroot_specs = [
            line for line in lines if re.match(r"^traceroot(?:\[.*\])?(?:[<>=!~].*)?$", line)
        ]
        assert traceroot_specs, f"Missing traceroot dependency in {req_path.relative_to(REPO_ROOT)}"
        for spec in traceroot_specs:
            match = re.match(r"^traceroot(?:\[.*\])?>=(\d+\.\d+\.\d+)$", spec)
            assert match and _parse_version_tuple(match.group(1)) >= (0, 2, 0), (
                f"{req_path.relative_to(REPO_ROOT)} must use traceroot>=0.2.0+ (found {spec!r})"
            )

    ts_pkgs = sorted(EXAMPLES_DIR.glob("typescript/*/package.json"))
    assert ts_pkgs, "No TypeScript example package.json files found"

    for pkg_path in ts_pkgs:
        data = json.loads(pkg_path.read_text(encoding="utf-8"))
        deps = data.get("dependencies", {})
        spec = deps.get("@traceroot-ai/traceroot")
        assert isinstance(spec, str), (
            f"Missing @traceroot-ai/traceroot dependency in {pkg_path.relative_to(REPO_ROOT)}"
        )
        # On 0.x versions, ^0.x.y only resolves 0.x.*, blocking newer 0.y releases.
        assert not spec.startswith("^0."), (
            f"{pkg_path.relative_to(REPO_ROOT)} uses 0.x caret range {spec!r}; "
            "use '>=0.4.0 <1.0.0' so new 0.x releases resolve"
        )
        floor_match = re.search(r">=(\d+\.\d+\.\d+)", spec)
        assert floor_match and _parse_version_tuple(floor_match.group(1)) >= (0, 4, 0), (
            f"{pkg_path.relative_to(REPO_ROOT)} must require >=0.4.0 (found {spec!r})"
        )


def test_no_deprecated_or_invalid_models_in_docs_and_examples() -> None:
    """Docs and examples must not reference retired, deprecated, or non-existent model IDs."""
    forbidden_re = re.compile(
        r"\b(?:"
        r"gemini-2\.0-pro"
        r"|claude-sonnet-4-20250514"
        r"|claude-sonnet-4-5-20250929"
        r"|claude-sonnet-4-6"
        r"|claude-opus-4-6"
        r"|claude-haiku-4-5-20251001"
        r"|us\.anthropic\.claude-haiku-4-5-20251001-v1:0"
        r"|gpt-4o-mini"
        r"|gpt-4o"
        r"|gpt-4\.1"
        r"|gpt-audio-mini"
        r")\b"
    )
    # Catalog/history pages document older IDs intentionally; pi stays on gpt-4o-mini until #2369.
    allowed_paths = {
        Path("docs/ai-agent/byok.mdx"),
        Path("docs/integrations/internal-models.mdx"),
        Path("docs/integrations/pi.mdx"),
        Path("examples/typescript/pi-agent-sdk/agent.ts"),
    }

    scan_files: list[Path] = list(DOCS_DIR.rglob("*.mdx"))
    for ext in ("*.py", "*.ts", "*.md", ".env.example"):
        scan_files.extend(EXAMPLES_DIR.rglob(ext))

    violations: list[str] = []
    for file_path in sorted(scan_files):
        rel = file_path.relative_to(REPO_ROOT)
        if "node_modules" in rel.parts or rel in allowed_paths:
            continue
        text = file_path.read_text(encoding="utf-8")
        for lineno, line in enumerate(text.splitlines(), 1):
            match = forbidden_re.search(line)
            if match:
                violations.append(f"{rel}:{lineno}: found {match.group(0)!r}")

    assert not violations, (
        "Deprecated or invalid model IDs found in docs/examples:\n" + "\n".join(violations)
    )


def test_updated_examples_respect_model_parameter_constraints() -> None:
    """GPT-6 Luna tool/Chat Completions and Claude 5.5 examples avoid rejected parameters."""
    reasoning_none_required = [
        EXAMPLES_DIR / "python" / "openai-tool-agent" / "main.py",
        EXAMPLES_DIR / "python" / "pydantic-ai-tool-agent" / "main.py",
        EXAMPLES_DIR / "python" / "langgraph-code-agent" / "agent.py",
        EXAMPLES_DIR / "python" / "llamaindex-rag" / "main.py",
        EXAMPLES_DIR / "python" / "dspy-agent" / "main.py",
        EXAMPLES_DIR / "typescript" / "openai" / "agent.ts",
        EXAMPLES_DIR / "typescript" / "vercel-ai" / "agent.ts",
    ]
    for path in reasoning_none_required:
        text = path.read_text(encoding="utf-8")
        pattern = (
            r"""["']?(?:reasoning_effort|openai_reasoning_effort|reasoningEffort)"""
            r"""["']?\s*[:=]\s*["']none["']"""
        )
        assert re.search(pattern, text), (
            f"{path.relative_to(REPO_ROOT)} must disable reasoning ('none') for GPT-6 Luna"
        )

    no_zero_temp_files = [
        EXAMPLES_DIR / "python" / "langgraph-code-agent" / "agent.py",
        EXAMPLES_DIR / "typescript" / "langchain" / "agent.ts",
        EXAMPLES_DIR / "typescript" / "deepagents" / "agent.ts",
        DOCS_DIR / "integrations" / "langchain.mdx",
        DOCS_DIR / "integrations" / "langchain-deepagents.mdx",
        DOCS_DIR / "cookbooks" / "debug-langgraph-agent.mdx",
    ]
    for path in no_zero_temp_files:
        text = path.read_text(encoding="utf-8")
        assert not re.search(r"temperature\s*[:=]\s*0\b", text), (
            f"{path.relative_to(REPO_ROOT)} passes temperature=0 "
            "which GPT-6 Luna / Claude 5.5 reject"
        )
