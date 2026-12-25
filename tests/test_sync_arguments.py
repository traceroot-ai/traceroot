"""Help and invalid options must never regenerate checked-in artifacts."""

from pathlib import Path

import pytest

from scripts import sync_cli_reference, sync_public_openapi


@pytest.mark.parametrize("script", [sync_cli_reference, sync_public_openapi])
@pytest.mark.parametrize("option, status", [("--help", 0), ("--chek", 2)])
def test_sync_options_do_not_write(monkeypatch, script, option, status):
    def reject_write(path, *args, **kwargs):
        pytest.fail(f"{option} attempted to overwrite {path}")

    monkeypatch.setattr(Path, "write_text", reject_write)
    with pytest.raises(SystemExit) as exc:
        script.main([option])
    assert exc.value.code == status
