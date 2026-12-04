from __future__ import annotations

import json
from collections.abc import Callable, Iterator

import pytest

from . import harness as H

EVIDENCE = H.WORK / "evidence"


@pytest.fixture
def ev(request: pytest.FixtureRequest) -> Iterator[dict]:
    """Per-test evidence record, written even when the test fails."""
    data: dict = {"test": request.node.name, "fixture_provenance": {}}
    yield data
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    (EVIDENCE / f"{request.node.name}.json").write_text(
        json.dumps(data, indent=2, default=str, sort_keys=True)
    )


@pytest.fixture
def project() -> Callable[[str], H.Project]:
    return H.new_project


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    for it in items:
        if "/e2e/" not in str(it.fspath):
            continue
        it.add_marker(pytest.mark.e2e)
