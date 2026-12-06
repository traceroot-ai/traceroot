"""Deploy-artifact guard: long-running service images do not run as root.

Each image's final build stage must switch to an unprivileged user before its
CMD, so a compromised process in the container does not hold root. The user is
given numerically for the Python services: Kubernetes can only enforce
``runAsNonRoot`` against a numeric image user.

The USER value must be a literal. ``USER $UID`` is expanded from ARG/ENV at
build time, and a ``--build-arg`` can set it to 0, so this static check could
not tell whether the image runs as root.
"""

import os
import re

import pytest

_DOCKER_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "docker")

# Services docker-compose.prod.yml keeps running (one-shot init and migration
# containers are out of scope).
_SERVICE_DOCKERFILES = [
    "Dockerfile.web",
    "Dockerfile.rest",
    "Dockerfile.worker",
    "Dockerfile.billing",
    "Dockerfile.detector",
]


def _final_stage_user(path: str) -> str | None:
    """The user the final stage runs as, or None when it never sets one (root)."""
    with open(path) as f:
        lines = [line.strip() for line in f]

    last_from = max(i for i, line in enumerate(lines) if re.match(r"(?i)^FROM\s", line))
    users = [
        line.split(None, 1)[1].strip()
        for line in lines[last_from:]
        if re.match(r"(?i)^USER\s", line)
    ]
    return users[-1] if users else None


def _root_user_problem(user: str | None) -> str | None:
    """Why ``user`` does not prove a non-root image, or None when it does."""
    if user is None:
        return "final stage has no USER, so it runs as root"
    if "$" in user:
        return f"USER {user} is expanded at build time and could resolve to root; use a literal"
    name = user.split(":")[0]
    # Compare UIDs numerically: Docker reads "000" or "00" as uid 0.
    if name == "root" or (name.isdigit() and int(name) == 0):
        return f"runs as {user}"
    return None


@pytest.mark.parametrize("dockerfile", _SERVICE_DOCKERFILES)
def test_service_image_runs_as_non_root_user(dockerfile):
    problem = _root_user_problem(_final_stage_user(os.path.join(_DOCKER_DIR, dockerfile)))
    assert problem is None, f"{dockerfile}: {problem}"


@pytest.mark.parametrize("dockerfile", ["Dockerfile.rest", "Dockerfile.worker"])
def test_python_service_user_is_numeric(dockerfile):
    user = _final_stage_user(os.path.join(_DOCKER_DIR, dockerfile))
    assert user is not None and re.fullmatch(r"\d+(:\d+)?", user), (
        f"{dockerfile}: USER {user!r} must be numeric for Kubernetes runAsNonRoot"
    )


@pytest.mark.parametrize(
    "final_stage, rejected",
    [
        ("USER 1001:1001", False),
        ("USER nextjs", False),
        ("", True),
        ("USER root", True),
        ("USER 0:0", True),
        ("USER 000", True),
        ("USER 00:1001", True),
        ("USER 1000", False),
        ("USER 1001\nUSER root", True),
        ("ARG RUNTIME_UID=0\nUSER $RUNTIME_UID", True),
        ("ARG RUNTIME_UID=1001\nUSER ${RUNTIME_UID}", True),
    ],
)
def test_guard_rejects_root_and_unresolvable_users(tmp_path, final_stage, rejected):
    dockerfile = tmp_path / "Dockerfile"
    dockerfile.write_text(
        f"FROM python:3.12-slim AS builder\nUSER 1001\n"
        f'FROM python:3.12-slim AS runner\n{final_stage}\nCMD ["true"]\n'
    )
    problem = _root_user_problem(_final_stage_user(str(dockerfile)))
    assert (problem is not None) is rejected, problem
