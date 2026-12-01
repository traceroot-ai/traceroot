"""Deploy-artifact guard: long-running service images do not run as root.

Each image's final build stage must switch to an unprivileged user before its
CMD, so a compromised process in the container does not hold root. The user is
given numerically for the Python services: Kubernetes can only enforce
``runAsNonRoot`` against a numeric image user.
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

_ROOT_USERS = {"root", "0"}


def _final_stage_user(dockerfile: str) -> str | None:
    """The user the final stage runs as, or None when it never sets one (root)."""
    with open(os.path.join(_DOCKER_DIR, dockerfile)) as f:
        lines = [line.strip() for line in f]

    last_from = max(i for i, line in enumerate(lines) if re.match(r"(?i)^FROM\s", line))
    users = [
        line.split(None, 1)[1].strip()
        for line in lines[last_from:]
        if re.match(r"(?i)^USER\s", line)
    ]
    return users[-1] if users else None


@pytest.mark.parametrize("dockerfile", _SERVICE_DOCKERFILES)
def test_service_image_runs_as_non_root_user(dockerfile):
    user = _final_stage_user(dockerfile)
    assert user is not None, f"{dockerfile}: final stage has no USER, so it runs as root"
    assert user.split(":")[0] not in _ROOT_USERS, f"{dockerfile}: runs as {user}"


@pytest.mark.parametrize("dockerfile", ["Dockerfile.rest", "Dockerfile.worker"])
def test_python_service_user_is_numeric(dockerfile):
    user = _final_stage_user(dockerfile)
    assert user is not None and re.fullmatch(r"\d+(:\d+)?", user), (
        f"{dockerfile}: USER {user!r} must be numeric for Kubernetes runAsNonRoot"
    )
