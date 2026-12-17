"""Build the newsletter email (HTML + plain text) from newsletter.md.

The Broadcast uses one linked header image, a white 560px card, teal buttons,
a founder sign-off and an opt-out line.

Usage: python3 build_email.py <mode> [first_name]
  mode "cid"   -> header, social icons and screenshots as cid:<file name without .png>
  mode "url"   -> images at the Resend URLs in IMAGE_URL and NEW_ASSETS (broadcast)
  mode "local" -> new images from the files in NEW_FILES, next to this script (previews only)
The footer wordmark always loads over HTTPS. Writes newsletter.html and newsletter.txt
next to this file.
"""

import html
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "newsletter.md")

INK, MUTED, BORDER, SURFACE, TEAL = (
    "#0B1015",
    "#5F646B",
    "#DFDFDF",
    "#F4F4F6",
    "#14B8B0",
)
FONT = "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
MONO = "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', 'Courier New', monospace"
IMG = "https://raw.githubusercontent.com/traceroot-ai/traceroot"
WORDMARK = f"{IMG}/c810e45629c7f974de854bb4017c7e06fb3f3d72/frontend/ui/public/images/email_header_wordmark_white.png"
ART = f"{IMG}/c810e45629c7f974de854bb4017c7e06fb3f3d72/frontend/ui/public/images/email_header_art_teal.png"
ICON = f"{IMG}/cfdb6732708c9689e3a0e26cc81c0d9b9bf70915/frontend/ui/public/images/traceroot_icon_email.png"
LINE1, LINE2 = "DECEMBER UPDATE", "LOOPS · MCP · HACKATHON DEC 13"
IMAGE_SIZE = {  # displayed at 496px wide; files are 992px wide
    "loop-signals-list": 121,
    "loop-signal-panel": 396,
    "loop-run-summary": 352,
    "loop-runs-list": 88,
}
R = "https://resend-attachments.s3.amazonaws.com/LArCMwcCPRoAPH_jtK40AJ"
HEADER_LINK = "https://app.traceroot.ai"  # the whole header image is the Log in link
# Images added in this revision, as files next to this script ("local" and "cid") and as
# the URLs they were uploaded to in the Resend editor ("url"). "url" refuses to build while
# an entry in NEW_ASSETS is not a URL yet.
NEW_FILES = {
    "header": "header-december.png",
    "github": "icon-github.png",
    "discord": "icon-discord.png",
    "linkedin": "icon-linkedin.png",
    "x": "icon-x.png",
}
NEW_ASSETS = {
    "header": f"{R}/ea558151-96bd-45b2-93d1-c6233cc4883d",  # 1120x336, "Log in" top right between the teal shapes, no arrow
    "github": f"{R}/9cbf9380-3b8a-4785-8ff2-04ebffadf5b5",  # 112x112 each, white mark on an ink circle
    "discord": f"{R}/13ddff79-cb92-44cc-961d-66fdb09bf7ae",
    "linkedin": f"{R}/c6731425-9140-4400-a855-866d1ac2184e",
    "x": f"{R}/53934df7-479c-4b35-9ef8-c9876267f145",
}
# The product emails' footer logo (EMAIL_STOCK_LOGOS.wordmark in email-card.ts): the wordmark
# on a white plate, 572x144, pinned to the commit that added it.
FOOTER_LOGO = f"{IMG}/b5ba62b900f511ceece96980ad7adc5abf428674/frontend/ui/public/images/traceroot_wordmark_email.png"
SOCIAL = [  # same set and links as the website header
    ("GitHub", "github", "https://github.com/traceroot-ai/traceroot"),
    ("Discord", "discord", "https://discord.gg/TM2m3CtKuC"),
    ("LinkedIn", "linkedin", "https://www.linkedin.com/company/traceroot-ai"),
    ("X", "x", "https://x.com/TracerootAI"),
]
FOOT_LINK = f"color:{MUTED};text-decoration:none"
ALT_STYLE = f"font-size:13px;line-height:1.4;color:{INK};background-color:#FFFFFF"
IMAGE_URL = {  # uploaded through the Resend broadcast editor on 2026-12-09
    "loop-signals-list": f"{R}/81cba044-c202-4189-9280-c0812ee985d2",
    "loop-signal-panel": f"{R}/312a172c-da76-4dc6-b3f0-470c8db05c9e",
    "loop-run-summary": f"{R}/fb8b0d34-e023-4725-9528-0edae32b1a59",
    "loop-runs-list": f"{R}/c1ca3d5a-78b1-4e58-913e-8914d0e840f9",
}
LINK_STYLE = f'style="color:{INK};text-decoration:underline"'
P = f'style="margin:0 0 16px;font-size:15px;line-height:1.6;color:{INK}"'


def link_href(url):
    target = urlsplit(url)
    if target.scheme != "https" or not target.hostname or any(c.isspace() for c in url):
        raise ValueError("Expected an absolute HTTPS link")
    return html.escape(url, quote=True)


def inline_text(s, *, plain):
    if plain:
        return s.replace("**", "").replace("`", "")
    s = html.escape(s, quote=False)
    s = s.replace(" →", "&nbsp;→")  # keep the arrow on the same line as the last word
    s = re.sub(r"\*\*([^*]+)\*\*", r'<strong style="font-weight:600">\1</strong>', s)
    s = re.sub(
        r"`([^`]+)`",
        r'<code style="padding:1px 4px;background:#F4F4F6;border-radius:4px;font-size:13px">\1</code>',
        s,
    )
    return s


def inline(s, *, plain=False):
    # Format only the surrounding text and labels. URLs may contain Markdown characters.
    parts = []
    start = 0
    for match in re.finditer(r"\[([^\]]+)\]\(([^\s)]+)\)", s):
        parts.append(inline_text(s[start : match.start()], plain=plain))
        label = inline_text(match.group(1), plain=plain)
        url = match.group(2)
        if plain:
            parts.append(f"{label} ({url})")
        else:
            parts.append(f'<a href="{link_href(url)}" {LINK_STYLE}>{label}</a>')
        start = match.end()
    parts.append(inline_text(s[start:], plain=plain))
    return "".join(parts)


def button(label, url):
    # Ink label: iPhone Gmail in dark mode darkens the teal and inverts the label, so a
    # light label ends up dark on dark teal, while an ink label ends up white on it.
    return (
        f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px"><tr>'
        f'<td bgcolor="{TEAL}" style="background-color:{TEAL};border:1px solid {TEAL};border-radius:6px">'
        f'<a href="{link_href(url)}" style="display:inline-block;padding:11px 20px;color:{INK};text-decoration:none;'
        f'font-weight:600;font-size:14px;border-radius:6px">{html.escape(label)}</a></td></tr></table>'
    )


def asset(key, mode):
    name = NEW_FILES[key]
    if mode == "local":
        return name
    if mode == "cid":
        return f"cid:{Path(name).stem}"
    src = NEW_ASSETS[key]
    if "://" not in src:
        sys.exit(f"Upload {name} in the Resend editor and put its URL in NEW_ASSETS first.")
    return src


def footer(mode, unsub):
    # Some clients show only a broken image instead of its alt text. Keep each
    # destination in the link itself and leave the decorative icon unnamed.
    icons = "".join(
        f'<td align="center" style="padding:0 0 0 {14 if i else 0}px;font-size:12px;line-height:18px">'
        f'<a href="{u}" style="color:{INK};text-decoration:none">'
        f'<img src="{asset(key, mode)}" width="28" height="28" alt="" style="vertical-align:middle;border:0;width:28px;height:28px">'
        f"<br>{t}</a></td>"
        for i, (t, key, u) in enumerate(SOCIAL)
    )
    maps = (
        "https://www.google.com/maps/search/?api=1&amp;query=989+Market+St+San+Francisco+CA+94103"
    )
    return (
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 0"><tr>'
        f'<td style="border-top:1px solid {BORDER};padding:20px 0 0">\n'
        f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="left"><tr>'
        f'<td style="padding:0 0 10px"><a href="https://traceroot.ai" style="color:{INK};text-decoration:none">'
        f'<img src="{FOOTER_LOGO}" width="111" height="28" alt="traceroot" style="display:inline;vertical-align:middle;border:0;width:111px;height:auto;max-height:28px;{ALT_STYLE}"></a></td>'
        f'</tr></table><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="right"><tr>{icons}</tr></table>'
        f"</td></tr><tr><td>\n"
        f'<p style="margin:16px 0 0;font-size:12px;line-height:1.7;color:{MUTED}">'
        f'<a href="https://traceroot.ai/docs" style="{FOOT_LINK}">Docs</a> &nbsp;·&nbsp; '
        f'<a href="https://traceroot.ai/blog" style="{FOOT_LINK}">Blog</a><br>'
        f'traceroot, Inc.<br><a href="{maps}" style="{FOOT_LINK}">989 Market St, San Francisco, CA 94103</a><br>'
        f'<a href="{unsub}" style="color:{MUTED};text-decoration:underline">Unsubscribe from product emails</a></p>\n'
        f"</td></tr></table>"
    )


def image(name, alt, mode):
    src = f"cid:{name}" if mode == "cid" else IMAGE_URL[name]
    h = IMAGE_SIZE[name]
    return (
        f'<p style="margin:0 0 16px"><img src="{src}" width="496" height="{h}" alt="{html.escape(alt)}" '
        f'style="display:block;box-sizing:border-box;border:1px solid {BORDER};border-radius:6px;width:100%;max-width:496px;height:auto;{ALT_STYLE}"></p>'
    )


def header(mode):
    # One image for the whole header: mail apps in dark mode recolour live text
    # and backgrounds but leave images alone, so the header looks the same everywhere.
    return (
        f'<!-- header:start -->\n<tr><td bgcolor="{INK}" style="padding:0;background:{INK}">'
        f'<a href="{HEADER_LINK}" style="display:block;color:#FFFFFF;text-decoration:none"><img src="{asset("header", mode)}" width="560" height="168" '
        f'alt="traceroot: {LINE1.title()}. Log in" style="display:block;border:0;width:100%;max-width:560px;max-height:168px;height:auto;font-size:15px;line-height:1.6;color:#FFFFFF;background-color:{INK}"></a></td></tr>\n<!-- header:end -->'
    )


HEAD = """<!--[if mso]>
<style>
  body, table, td, p, a, span, div, h1, h2, li { font-family: 'Segoe UI', Arial, sans-serif !important; }
  .mono { font-family: Consolas, 'Courier New', monospace !important; }
</style>
<![endif]-->"""


def build(mode, first_name):
    md = Path(SRC).read_text(encoding="utf-8")
    subject = re.search(r"\*\*Subject:\*\* (.+)", md).group(1).strip()
    preview = re.search(r"\*\*Preview text:\*\* (.+)", md).group(1).strip()
    body = md.split("\n---\n")[1].strip()
    greeting = "Hi {{{FIRST_NAME|there}}}," if first_name is None else f"Hi {first_name},"
    unsub = "{{{RESEND_UNSUBSCRIBE_URL}}}" if first_name is None else "https://traceroot.ai"

    out, txt, bullets = [], [], []

    def flush():
        if bullets:
            items = "".join(
                f'<li style="margin:0 0 8px;font-size:15px;line-height:1.6;color:{INK}">{inline(b)}</li>'
                for b in bullets
            )
            out.append(f'<ul style="margin:0 0 16px;padding:0 0 0 20px">{items}</ul>')
            bullets.clear()

    for block in body.split("\n\n"):
        block = block.strip()
        if not block:
            continue
        if block.startswith("- "):
            for line in block.split("\n"):
                bullets.append(line[2:])
                txt.append("- " + inline(line[2:], plain=True))
            txt.append("")
            flush()
            continue
        if block.startswith("Hi {{{"):
            out.append(f"<p {P}>{html.escape(greeting)}</p>")
            txt += [greeting, ""]
        elif block.startswith("## "):
            out.append(
                f'<h2 style="margin:32px 0 12px;padding:24px 0 0;border-top:1px solid {BORDER};font-size:19px;line-height:1.35;font-weight:600;letter-spacing:-0.3px;color:{INK}">{inline(block[3:])}</h2>'
            )
            txt += [block[3:], ""]
        elif block.startswith("!["):
            m = re.match(r"!\[([^\]]*)\]\(images/([\w-]+)\.png\)", block)
            out.append(image(m.group(2), m.group(1), mode))
        elif block.startswith("[Button:"):
            m = re.match(r"\[Button: (.+?) \| (.+?)\]", block)
            out.append(button(m.group(1), m.group(2)))
            txt += [f"{m.group(1)}: {m.group(2)}", ""]
        elif block.startswith("Best,"):
            out.append(
                f"<p {P}>" + "<br>".join(html.escape(ln) for ln in block.split("\n")) + "</p>"
            )
            txt += block.split("\n") + [""]
        elif re.fullmatch(r"\*\*[^*]+\*\*", block):
            out.append(
                f'<p style="margin:20px 0 8px;font-size:15px;line-height:1.5;font-weight:600;color:{INK}">{html.escape(block[2:-2])}</p>'
            )
            txt += [block[2:-2], ""]
        else:
            out.append(f"<p {P}>{inline(block)}</p>")
            txt += [inline(block, plain=True), ""]

    inner = "\n".join(out)
    doc = f"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only">{HEAD}</head>
<body style="margin:0;padding:24px 0;background-color:{SURFACE};font-family:{FONT};font-size:15px;line-height:1.6;color:{INK}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">{html.escape(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid {BORDER};border-radius:8px;border-collapse:separate;overflow:hidden">
{header(mode)}
<tr><td style="padding:24px 24px 28px">
{inner}
{footer(mode, unsub)}
</td></tr></table>
</body></html>
"""
    text = (
        "\n".join(txt).strip()
        + f"\n\nUnsubscribe from product emails: {unsub}\n\ntraceroot, Inc. · 989 Market St, San Francisco, CA 94103\n"
    )
    return subject, preview, doc, text


if __name__ == "__main__":
    mode = sys.argv[1]
    name = sys.argv[2] if len(sys.argv) > 2 else None
    subject, preview, doc, text = build(mode, name)
    Path(HERE, "newsletter.html").write_text(doc, encoding="utf-8")
    Path(HERE, "newsletter.txt").write_text(text, encoding="utf-8")
    print(subject)
    print(preview)
    print(len(doc), len(text))
