"""Generate benign Harbor tasks: write one word to a file. No network needed in the verifier."""

from __future__ import annotations

from pathlib import Path

TASK_TOML = """schema_version = "1.1"

[task]
name = "hbr/{name}"
description = ""
authors = []
keywords = []

[metadata]
difficulty = "easy"
category = "programming"
tags = ["trivial"]

[verifier]
timeout_sec = {vtimeout}

[agent]
timeout_sec = 120.0

[environment]
build_timeout_sec = 600.0
cpus = 1
memory_mb = 512
storage_mb = 1024
gpus = 0
mcp_servers = []

[verifier.env]
"""

VERIFIERS = {
    "ok": """#!/bin/bash
mkdir -p /logs/verifier
bit=$(cat /app/bit.txt 2>/dev/null || echo 0)
if grep -qx {word} /app/hello.txt 2>/dev/null; then r=1; else r=0; fi
printf '{{"reward": %s, "bit": %s}}\\n' "$r" "$bit" > /logs/verifier/reward.json
""",
    "zero": """#!/bin/bash
mkdir -p /logs/verifier
bit=$(cat /app/bit.txt 2>/dev/null || echo 0)
printf '{{"reward": 0, "bit": %s}}\\n' "$bit" > /logs/verifier/reward.json
""",
    "missing": "#!/bin/bash\nmkdir -p /logs/verifier\nexit 0\n",
    "timeout": "#!/bin/bash\nsleep 60\n",
}


def make_task(root: Path, name: str, word: str, verifier: str = "ok") -> Path:
    d = root / name
    (d / "environment").mkdir(parents=True, exist_ok=True)
    (d / "tests").mkdir(parents=True, exist_ok=True)
    (d / "instruction.md").write_text(f"Write the word {word} to /app/hello.txt.\n")
    (d / "task.toml").write_text(
        TASK_TOML.format(name=name, vtimeout=5.0 if verifier == "timeout" else 60.0)
    )
    (d / "environment" / "Dockerfile").write_text(
        "FROM alpine:3.22\nRUN apk add --no-cache bash\nWORKDIR /app\n"
    )
    script = d / "tests" / "test.sh"
    script.write_text(VERIFIERS[verifier].format(word=word))
    script.chmod(0o755)
    return d
