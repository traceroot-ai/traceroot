"""Broadcast preflight contracts. Keep the regular test suite offline."""

import json
import shutil
import sys
from pathlib import Path

import httpx
import pytest

from scripts.newsletter import preflight

ISSUES = Path(__file__).resolve().parents[1] / "scripts/newsletter"
DECEMBER = ISSUES / "2026-12"


@pytest.mark.parametrize("issue", sorted({p.parent for p in ISSUES.glob("*/newsletter.md")}))
def test_every_issue_matches_its_broadcast_manifest(issue):
    preflight.check_issue(issue)


def test_offline_cli_leaves_network_and_import_checks_open(monkeypatch, capsys, respx_mock):
    monkeypatch.setattr(sys, "argv", ["preflight.py", str(DECEMBER), "--offline"])
    preflight.main()
    output = capsys.readouterr().out
    assert "Hosted image checks pending" in output
    assert "Imported HTML export pending" in output
    assert not respx_mock.calls


@pytest.mark.parametrize("name", ["newsletter.html", "newsletter.txt"])
def test_rebuild_detects_stale_files_without_overwriting(tmp_path, name):
    for source in [
        "build_email.py",
        "newsletter.md",
        "newsletter.html",
        "newsletter.txt",
        "preflight.json",
    ]:
        shutil.copyfile(DECEMBER / source, tmp_path / source)
    (tmp_path / name).write_text("stale")
    with pytest.raises(ValueError, match=f"Stale {name}"):
        preflight.check_issue(tmp_path)
    assert (tmp_path / name).read_text() == "stale"


def test_export_round_trip_allows_formatting_only(tmp_path):
    doc = (DECEMBER / "newsletter.html").read_text()
    export = tmp_path / "export.html"
    export.write_text(doc.replace("font-weight:600;", ""))
    imported, images = preflight.check_issue(DECEMBER, export)
    assert imported == export.read_text()
    assert len(images) == 10


def test_resend_contact_field_is_accepted_only_in_an_export(tmp_path):
    doc = (DECEMBER / "newsletter.html").read_text()
    greeting = "Hi <!-- -->{{{contact.first_name|there}}}<!-- -->,"
    rewritten = doc.replace("Hi {{{FIRST_NAME|there}}},", greeting)
    export = tmp_path / "export.html"
    export.write_text(rewritten)
    imported, _ = preflight.check_issue(DECEMBER, export)
    assert greeting in imported
    assert imported == rewritten
    manifest = json.loads((DECEMBER / "preflight.json").read_text())
    with pytest.raises(ValueError, match="FIRST_NAME"):
        preflight.check_html(rewritten, manifest)


@pytest.mark.parametrize(
    ("old", "new", "problem"),
    [
        ('href="https://app.traceroot.ai"', 'href="https://example.org"', "December Update"),
        (
            'https://discord.gg/TM2m3CtKuC" style="color:#0B1015;text-decoration:none',
            'https://example.org" style="color:#0B1015;text-decoration:none',
            "Discord",
        ),
        (
            'https://app.traceroot.ai" style="display:inline-block',
            'https://example.org" style="display:inline-block',
            "Set up your first loop",
        ),
        (
            'Hackathon" style="display:inline-block',
            'Wrong" style="display:inline-block',
            "Apply through YC",
        ),
        ('width="560"', 'width="1120"', "December Update"),
        ("box-sizing:border-box;", "", "Image border exceeds"),
        ("width:111px;height:auto", "width:111px;height:28px", "clip the label for traceroot"),
        (
            'alt="" style="vertical-align:middle;border:0;width:28px;height:28px"',
            'alt="GitHub" style="display:block;width:auto;height:28px"',
            "clip the label for GitHub",
        ),
        ("max-height:28px;", "", "Missing height limit for traceroot"),
        ("max-height:168px;", "", "Missing height limit for traceroot: December"),
        ("<br>GitHub</a>", "<br></a>", "GitHub"),
        ("width:28px;height:28px", "width:48px;height:48px", "social icon"),
        ("width:28px;height:28px", "width:auto;height:48px", "social icon"),
        ("height:auto;font-size:15px", "height:auto;font-size:0", "Missing image fallback"),
        (
            "color:#FFFFFF;background-color:#0B1015",
            "color:#0B1015;background-color:#0B1015",
            "Missing image fallback",
        ),
        ("Set up your first loop", "Bad label", "Set up your first loop"),
        ("20px;color:#0B1015;", "20px;color:#FFFBF5;", "Button colors"),
        ("background-color:#14B8B0", "background-color:#555555", "Button colors"),
        ("Most traces", "{{IMAGE_URL}} Most traces", "Unexpected template placeholder"),
        ("Apply through YC</a>", "Apply elsewhere</a>", "Apply through YC"),
        ("{{{FIRST_NAME|there}}}", "Sam", "greeting|FIRST_NAME"),
        ("{{{FIRST_NAME|there}}}", "<!-- -->{{{contact.last_name|there}}}<!-- -->", "FIRST_NAME"),
        ("{{{FIRST_NAME|there}}}", "<!-- -->{{{contact.first_name|friend}}}<!-- -->", "FIRST_NAME"),
        ("Most traces", "<!-- -->{{{contact.first_name|there}}}<!-- --> Most traces", "FIRST_NAME"),
        ("{{{RESEND_UNSUBSCRIBE_URL}}}", "https://example.org", "Unsubscribe"),
        ("989 Market St", "Wrong address", "989 Market St"),
        ("Most traces never get read", "Unexpected edit", "Imported content"),
    ],
)
def test_rejects_imported_draft_drift(tmp_path, old, new, problem):
    doc = (DECEMBER / "newsletter.html").read_text()
    export = tmp_path / "export.html"
    assert old in doc
    export.write_text(doc.replace(old, new, 1))
    with pytest.raises(ValueError, match=problem):
        preflight.check_issue(DECEMBER, export)


@pytest.mark.parametrize("style", ["display:none", "visibility:hidden", "opacity:0"])
def test_rejects_hidden_unsubscribe_even_when_links_match(tmp_path, style):
    doc = (DECEMBER / "newsletter.html").read_text()
    anchor = f'href="{preflight.UNSUBSCRIBE}" style="'
    assert doc.count(anchor) == 1
    export = tmp_path / "export.html"
    export.write_text(doc.replace(anchor, f"{anchor}{style};"))
    with pytest.raises(ValueError, match="Unsubscribe link is hidden"):
        preflight.check_issue(DECEMBER, export)


@pytest.mark.parametrize("src", ["header-december.png", "cid:header", "https://example.org/asset"])
def test_no_local_or_unapproved_image_even_if_manifest_agrees(src):
    doc = (DECEMBER / "newsletter.html").read_text()
    manifest = json.loads((DECEMBER / "preflight.json").read_text())
    header = manifest["images"][0]
    rewritten = doc.replace(header["src"], src)
    header["src"] = src
    with pytest.raises(ValueError, match="image host"):
        preflight.check_html(rewritten, manifest)


def test_preflight_never_follows_redirects(respx_mock):
    asset = json.loads((DECEMBER / "preflight.json").read_text())["images"][0]
    respx_mock.get(asset["src"]).mock(
        return_value=httpx.Response(302, headers={"Location": asset["href"]})
    )
    with pytest.raises(ValueError, match="Could not fetch"):
        preflight.fetch_image(asset["src"])
    assert len(respx_mock.calls) == 1
