"""Local make_driver must start Celery with --beat like Dockerfile.worker.

Without beat, celery_app.beat_schedule never fires and late evaluation_results
rows keep a null cost (see issue #4070).
"""

from types import SimpleNamespace

import pytest

from tmux_tools import launcher


@pytest.fixture
def linux_uname(monkeypatch):
    """make_driver calls os.uname(); Windows hosts do not have it."""
    monkeypatch.setattr(
        launcher.os,
        "uname",
        lambda: SimpleNamespace(sysname="Linux"),
        raising=False,
    )


def _celery_worker_command(driver) -> str:
    for service in driver.services:
        if service.title == "Celery Worker":
            return service.command
    raise AssertionError("Celery Worker service missing from make_driver")


@pytest.mark.parametrize("autoreload", [False, True])
def test_make_driver_embeds_celery_beat_like_the_worker_image(linux_uname, autoreload):
    command = _celery_worker_command(launcher.make_driver(autoreload=autoreload))

    assert "celery -A worker.celery_app worker" in command
    assert "--beat" in command
    assert "--schedule /tmp/celerybeat-schedule" in command
