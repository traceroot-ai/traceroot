#!/usr/bin/env python3
"""Sync and verify the CLI command reference in docs/cli/get-started.mdx.

Usage:
    uv run python scripts/sync_cli_reference.py          # write to docs
    uv run python scripts/sync_cli_reference.py --check  # exit 1 if stale
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OPENAPI_PATH = ROOT / "backend" / "rest" / "openapi" / "public.json"
PLACEMENTS_PATH = ROOT / "tests" / "docs" / "fixtures" / "cli-placements.json"
CLI_DOC_PATH = ROOT / "docs" / "cli" / "get-started.mdx"

START_MARKER = "{/* [start:cli-commands] */}"
END_MARKER = "{/* [end:cli-commands] */}"


def _clean_description(desc: str) -> str:
    """Take the first sentence of a tool description."""
    if not desc:
        return ""
    # Join the first paragraph before sentence-splitting so hard-wrapped docstrings aren't truncated
    first_para = " ".join(desc.split("\n\n")[0].splitlines()).strip()
    if not first_para:
        return ""
    match = re.match(r"^(.*?[.!?])(?:\s|$)", first_para)
    if match:
        return match.group(1).strip()
    return first_para


def build_command_reference() -> list[tuple[str, str]]:
    """Build a list of (command_syntax, description) tuples in deterministic order."""
    with open(OPENAPI_PATH, encoding="utf-8") as f:
        openapi = json.load(f)

    with open(PLACEMENTS_PATH, encoding="utf-8") as f:
        placements_data = json.load(f)

    placements = placements_data["placements"]
    handwritten = placements_data.get("handwritten", [])

    # Map tool name -> OpenAPI operation object & path
    tool_map: dict[str, tuple[str, dict]] = {}
    for path_str, path_item in openapi.get("paths", {}).items():
        for method in ("get", "post", "patch", "delete", "put"):
            op = path_item.get(method)
            if isinstance(op, dict):
                x_tool = op.get("x-tool", {})
                tool_name = x_tool.get("name") if isinstance(x_tool, dict) else None
                if not tool_name:
                    tool_name = op.get("operationId")
                if tool_name:
                    tool_map[tool_name] = (path_str, op)

    commands: list[tuple[str, str]] = []

    # 1. Add hand-written commands first (auth & diagnostic tools)
    for hw in handwritten:
        commands.append((f"`{hw['command']}`", hw["description"]))

    # 2. Add generated commands from PLACEMENTS
    for tool_name, placement in placements.items():
        if placement.get("kind") != "command":
            continue

        cmd_path = " ".join(placement["path"])
        entry = tool_map.get(tool_name)

        if not entry:
            raise KeyError(
                f"Tool {tool_name!r} (command '{cmd_path}') not found in OpenAPI spec. "
                "Ensure public.json is updated or placement fixture is correct."
            )

        path_str, op = entry
        desc = _clean_description(op.get("description") or op.get("summary", ""))

        # Derive path placeholders from path_str, e.g. /traces/{trace_id} -> <id>
        path_placeholders = re.findall(r"\{([^}]+)\}", path_str)
        args_str = ""
        if path_placeholders:
            # Format placeholders
            placeholders = []
            for p in path_placeholders:
                if p in (
                    "trace_id",
                    "detector_id",
                    "dashboard_id",
                    "alert_id",
                    "widget_id",
                    "run_id",
                ):
                    placeholders.append("<id>")
                else:
                    placeholders.append(f"<{p.replace('_', '-')}>")
            args_str = " " + " ".join(placeholders)

        # Deliberately no flag column: the CLI's flags come from its own
        # registry enhancers, not the spec's query parameters, so deriving them
        # here invents flags the CLI does not accept.
        commands.append((f"`{cmd_path}{args_str}`", desc))

    return commands


def render_markdown_table(commands: list[tuple[str, str]]) -> str:
    """Render the commands list into a GitHub Flavored Markdown table."""
    lines = [
        "| Command | Description |",
        "| :--- | :--- |",
    ]
    for cmd, desc in commands:
        # Escape any pipe chars in description
        escaped_desc = desc.replace("|", "\\|")
        lines.append(f"| {cmd} | {escaped_desc} |")
    return "\n".join(lines)


def sync(check: bool = False) -> int:
    commands = build_command_reference()
    rendered_table = render_markdown_table(commands)
    content = CLI_DOC_PATH.read_text(encoding="utf-8")

    if START_MARKER in content and END_MARKER in content:
        # Replace between markers
        before = content.split(START_MARKER)[0] + START_MARKER + "\n\n"
        after = "\n\n" + END_MARKER + content.split(END_MARKER)[1]
        new_content = before + rendered_table + after
    else:
        # Wrap existing table under ## Command reference
        pattern = re.compile(r"(## Command reference\s*\n\n[^\n]*\n\n)(?:\|[^\n]+\n)+")
        match = pattern.search(content)
        if match:
            new_content = (
                content[: match.start(1)]
                + match.group(1)
                + f"{START_MARKER}\n\n"
                + rendered_table
                + f"\n\n{END_MARKER}\n"
                + content[match.end() :]
            )
        else:
            print("Could not find ## Command reference section in doc", file=sys.stderr)
            return 1

    if check:
        with open(PLACEMENTS_PATH, encoding="utf-8") as f:
            placements_data = json.load(f)
        source_commit = placements_data.get("source_commit")
        if (
            not isinstance(source_commit, str)
            or re.fullmatch(r"[0-9a-f]{40}", source_commit) is None
        ):
            print(
                f"{PLACEMENTS_PATH}: missing or invalid 40-character source_commit SHA.",
                file=sys.stderr,
            )
            return 1

        if content != new_content:
            print(
                f"{CLI_DOC_PATH} command reference is stale. "
                "Regenerate with `uv run python scripts/sync_cli_reference.py`.",
                file=sys.stderr,
            )
            return 1
        print("CLI command reference is up to date.")
        return 0

    CLI_DOC_PATH.write_text(new_content, encoding="utf-8")
    print(f"Updated CLI command reference ({len(commands)} commands) in {CLI_DOC_PATH}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Regenerate the CLI command reference in docs/cli/get-started.mdx.",
        allow_abbrev=False,
    )
    parser.add_argument("--check", action="store_true", help="Fail if the reference is stale")
    args = parser.parse_args(argv)
    return sync(check=args.check)


if __name__ == "__main__":
    sys.exit(main())
