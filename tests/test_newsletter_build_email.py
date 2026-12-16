"""Unit tests for scripts/newsletter/2026-12/build_email.py: each build mode
loads the header and the footer icons from its own source. "local" previews use
the files next to the script, "cid" test sends use inline attachments, and "url"
broadcasts use the copies uploaded to Resend."""

import importlib.util
from functools import cache
from pathlib import Path

import pytest

SCRIPT = (
    Path(__file__).resolve().parent.parent / "scripts" / "newsletter" / "2026-12" / "build_email.py"
)

# The folder name "2026-12" is not importable as a package, so load the file directly.
_spec = importlib.util.spec_from_file_location("newsletter_build_email", SCRIPT)
build_email = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(build_email)


@cache
def html(mode):
    return build_email.build(mode, "Sam")[2]


@pytest.mark.parametrize("key, name", build_email.NEW_FILES.items())
def test_each_mode_loads_new_images_from_its_own_source(key, name):
    url = build_email.NEW_ASSETS[key]
    assert (SCRIPT.parent / name).is_file()

    assert f'src="{name}"' in html("local")
    assert url not in html("local")

    assert f'src="cid:{Path(name).stem}"' in html("cid")
    assert url not in html("cid")

    assert f'src="{url}"' in html("url")
    assert f'src="{name}"' not in html("url")


def test_url_stops_while_an_image_has_no_url(monkeypatch):
    monkeypatch.setitem(build_email.NEW_ASSETS, "header", "header-december.png")
    with pytest.raises(SystemExit, match=r"Upload header-december\.png"):
        build_email.asset("header", "url")
