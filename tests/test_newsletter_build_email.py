"""Unit tests for scripts/newsletter/2026-12/build_email.py: each build mode
loads the header and the footer icons from its own source. "local" previews use
the files next to the script, "cid" test sends use inline attachments, and "url"
broadcasts use the copies uploaded to Resend."""

import importlib.util
from functools import cache
from html.parser import HTMLParser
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


class Links(HTMLParser):
    def __init__(self, doc):
        super().__init__()
        self.anchors = []
        self.feed(doc)
        self.close()

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            self.anchors.append(attrs)


def test_markdown_and_button_links_preserve_the_raw_destination(tmp_path, monkeypatch):
    url = """https://example.org/**path**?q="a'b"&tag=`label`"""
    source = tmp_path / "newsletter.md"
    source.write_text(
        "**Subject:** Test\n**Preview text:** Links\n\n---\n\n"
        f"See [**A & B** →]({url}) and [docs](https://example.org/docs).\n\n"
        f"[Button: A & B | {url}]\n"
    )
    monkeypatch.setattr(build_email, "SRC", source)
    _, _, doc, text = build_email.build("url", None)
    # Skip the linked header. Parse the actual attributes as a mail client would.
    inline, docs, button = Links(doc).anchors[1:4]
    for attrs in [inline, button]:
        assert sorted(key for key, _ in attrs) == ["href", "style"]
        assert dict(attrs)["href"] == url
    assert dict(docs)["href"] == "https://example.org/docs"
    assert '<strong style="font-weight:600">A &amp; B</strong>&nbsp;→</a>' in doc
    assert f"See A & B → ({url}) and docs (https://example.org/docs)." in text
    assert f"A & B: {url}" in text


@pytest.mark.parametrize("url", ["http://example.org", "https:///missing-host", "/relative"])
def test_both_markdown_link_types_require_absolute_https(url):
    with pytest.raises(ValueError, match="HTTPS"):
        build_email.inline(f"[Read]({url})")
    with pytest.raises(ValueError, match="HTTPS"):
        build_email.button("Read", url)
