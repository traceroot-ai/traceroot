"""Local make_driver must start Celery with --beat like Dockerfile.worker.

Without beat, celery_app.beat_schedule never fires and late evaluation_results
rows keep a null cost (see issue #4070). The schedule path must be under the
user's home, not the shared /tmp/celerybeat-schedule file.
"""

from pathlib import Path
from types import SimpleNamespace

import pytest

from tmux_tools import launcher

# Shared path Celery must not use on a multi-user host (Trident / cubic P1).
_SHARED_TMP_SCHEDULE = "/tmp/celerybeat-schedule"


@pytest.fixture
def linux_uname(monkeypatch):
    """make_driver calls os.uname(); Windows hosts do not have it."""
    monkeypatch.setattr(
        launcher.os,
        "uname",
        lambda: SimpleNamespace(sysname="Linux"),
        raising=False,
    )


@pytest.fixture
def private_home(tmp_path, monkeypatch):
    monkeypatch.setattr(launcher.Path, "home", classmethod(lambda cls: tmp_path))
    return tmp_path


def _celery_worker_command(driver) -> str:
    for service in driver.services:
        if service.title == "Celery Worker":
            return service.command
    raise AssertionError("Celery Worker service missing from make_driver")


def _expected_celery_worker_command(home: Path) -> str:
    schedule = home / ".traceroot-celerybeat-schedule"
    return f"celery -A worker.celery_app worker --beat --schedule {schedule} --loglevel=info"


@pytest.mark.parametrize("autoreload", [False, True])
def test_make_driver_embeds_contiguous_celery_beat_command(linux_uname, private_home, autoreload):
    """Cubic P2: flags must sit on the worker command as one contiguous string."""
    command = _celery_worker_command(launcher.make_driver(autoreload=autoreload))
    expected = _expected_celery_worker_command(private_home)

    assert expected in command
    assert f"--schedule {_SHARED_TMP_SCHEDULE}" not in command


def test_beat_schedule_is_under_home_not_shared_tmp(linux_uname, private_home):
    """Trident / cubic P1: PersistentScheduler must not load shared /tmp state."""
    schedule = private_home / ".traceroot-celerybeat-schedule"
    command = _celery_worker_command(launcher.make_driver(autoreload=False))

    assert str(schedule) in command
    assert schedule.is_relative_to(private_home)
    assert f"--schedule {_SHARED_TMP_SCHEDULE}" not in command
