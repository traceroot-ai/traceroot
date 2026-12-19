"""Deploy-artifact guard: one-shot migration and key-rotation images do not run as root.

The long-running service images have their own guard. The one-shot job images
that run database migrations and encryption-key rotation are just as
privileged: they start with the database credentials or the encryption key in
their environment and the pod's network, so a compromised process there must
not hold root either.
"""

import os
import re

import pytest

_DOCKER_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "docker")

_ONE_SHOT_DOCKERFILES = [
    "Dockerfile.migrate-clickhouse",
    "Dockerfile.migrate-postgres",
]

# Stages in Dockerfile.web that build one-shot job images.
_ONE_SHOT_WEB_STAGES = ["migrate", "rotate"]


def _stage_lines(lines, stage=None):
    """The lines of the stage named ``stage`` (or the final stage when None)."""
    starts = [i for i, line in enumerate(lines) if re.match(r"(?i)^FROM\s", line)]
    if stage is None:
        begin = starts[-1]
    else:
        named = [
            i
            for i in starts
            if re.match(r"(?i)^FROM\s+\S+\s+AS\s+" + re.escape(stage) + r"\s*$", lines[i])
        ]
        assert named, f"no stage named {stage}"
        begin = named[-1]
    ends = [i for i in starts if i > begin]
    return lines[begin : ends[0] if ends else len(lines)]


def _stage_user(lines, stage=None):
    """The user the stage runs as, or None when it never sets one (root)."""
    users = [
        line.split(None, 1)[1].strip()
        for line in _stage_lines(lines, stage)
        if re.match(r"(?i)^USER\s", line)
    ]
    return users[-1] if users else None


def _root_user_problem(user):
    """Why ``user`` does not prove a non-root image, or None when it does."""
    if user is None:
        return "no USER, so the image runs as root"
    if "$" in user:
        return f"USER {user} is expanded at build time and could resolve to root; use a literal"
    name = user.split(":")[0]
    # Compare UIDs numerically: Docker reads "000" or "00" as uid 0.
    if name == "root" or (name.isdigit() and int(name) == 0):
        return f"runs as {user}"
    return None


def _read(dockerfile):
    with open(os.path.join(_DOCKER_DIR, dockerfile)) as f:
        return [line.strip() for line in f]


@pytest.mark.parametrize("dockerfile", _ONE_SHOT_DOCKERFILES)
def test_one_shot_image_runs_as_non_root_user(dockerfile):
    problem = _root_user_problem(_stage_user(_read(dockerfile)))
    assert problem is None, f"{dockerfile}: {problem}"


@pytest.mark.parametrize("stage", _ONE_SHOT_WEB_STAGES)
def test_web_one_shot_stage_runs_as_non_root_user(stage):
    problem = _root_user_problem(_stage_user(_read("Dockerfile.web"), stage))
    assert problem is None, f"Dockerfile.web stage {stage}: {problem}"
