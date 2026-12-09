"""Build the newsletter email (HTML + plain text) from newsletter.md.

Layout follows the product emails in the traceroot repo (email-header.ts,
founder-email.ts): ink header with two live lines, white card 560px wide,
teal buttons, founder sign-off, opt-out line.

Usage: python3 build_email.py <mode> [first_name]
  mode "cid"  -> images as cid:<name> (test send with inline attachments)
  mode "url"  -> images as <IMAGE_BASE>/<name>.jpg (broadcast; set IMAGE_BASE)
Writes newsletter.html and newsletter.txt next to this file.
"""

import html
import os
import re
import sys
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "newsletter.md")
IMAGE_BASE = os.environ.get("IMAGE_BASE", "")

INK, MUTED, BORDER, SURFACE, TEAL, LABEL = (
    "#0B1015",
    "#5F646B",
    "#DFDFDF",
    "#F4F4F6",
    "#14B8B0",
    "#FFFBF5",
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
HEADER_IMG = f"{R}/7a285f57-d8b9-4d8f-beae-a53ee1c04497"  # header-december.png (1120x336, with "Log in"), uploaded 2026-12-09
HEADER_LINK = "https://app.traceroot.ai"  # the whole header image is the Log in link
FOOT_LINKS = " &nbsp;·&nbsp; ".join(
    f'<a href="{u}" style="color:{INK};text-decoration:none;font-weight:500">{t}</a>'
    for t, u in [
        ("Docs", "https://traceroot.ai/docs"),
        ("Blog", "https://traceroot.ai/blog"),
        ("GitHub", "https://github.com/traceroot-ai/traceroot"),
        ("Discord", "https://discord.gg/TM2m3CtKuC"),
        ("X", "https://x.com/TracerootAI"),
    ]
)
IMAGE_URL = {  # uploaded through the Resend broadcast editor on 2026-12-09
    "loop-signals-list": f"{R}/81cba044-c202-4189-9280-c0812ee985d2",
    "loop-signal-panel": f"{R}/312a172c-da76-4dc6-b3f0-470c8db05c9e",
    "loop-run-summary": f"{R}/fb8b0d34-e023-4725-9528-0edae32b1a59",
    "loop-runs-list": f"{R}/c1ca3d5a-78b1-4e58-913e-8914d0e840f9",
}
LINK_STYLE = f'style="color:{INK};text-decoration:underline"'
P = f'style="margin:0 0 16px;font-size:15px;line-height:1.6;color:{INK}"'


def inline(s):
    s = html.escape(s, quote=False)
    s = s.replace(" →", "&nbsp;→")  # keep the arrow on the same line as the last word
    s = re.sub(
        r"\[([^\]]+)\]\(([^\s)]+)\)",
        lambda m: f'<a href="{m.group(2)}" {LINK_STYLE}>{m.group(1)}</a>',
        s,
    )
    s = re.sub(r"\*\*([^*]+)\*\*", r'<strong style="font-weight:600">\1</strong>', s)
    s = re.sub(
        r"`([^`]+)`",
        r'<code style="padding:1px 4px;background:#F4F4F6;border-radius:4px;font-size:13px">\1</code>',
        s,
    )
    return s


def plain(s):
    s = re.sub(r"\[([^\]]+)\]\(([^\s)]+)\)", r"\1 (\2)", s)
    return s.replace("**", "").replace("`", "")


def button(label, url):
    return (
        f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px"><tr>'
        f'<td bgcolor="{TEAL}" style="background-color:{TEAL};border:1px solid {TEAL};border-radius:6px">'
        f'<a href="{url}" style="display:inline-block;padding:11px 20px;color:{INK};text-decoration:none;'
        f'font-weight:500;font-size:14px;border-radius:6px">{html.escape(label)}</a></td></tr></table>'
    )


def image(name, alt, mode):
    src = f"cid:{name}" if mode == "cid" else IMAGE_URL[name]
    h = IMAGE_SIZE[name]
    return (
        f'<p style="margin:0 0 16px"><img src="{src}" width="496" height="{h}" alt="{html.escape(alt)}" '
        f'style="display:block;border:1px solid {BORDER};border-radius:6px;width:100%;max-width:496px;height:auto"></p>'
    )


def header():
    # One image for the whole header: mail apps in dark mode recolour live text
    # and backgrounds but leave images alone, so the header looks the same everywhere.
    return (
        f'<!-- header:start -->\n<tr><td bgcolor="{INK}" style="padding:0;background:{INK};font-size:0;line-height:0">'
        f'<a href="{HEADER_LINK}" style="display:block;text-decoration:none"><img src="{HEADER_IMG}" width="560" height="168" '
        f'alt="traceroot: {LINE1.title()}. Log in" style="display:block;border:0;width:100%;max-width:560px;height:auto"></a></td></tr>\n<!-- header:end -->'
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
                txt.append("- " + plain(line[2:]))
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
            txt += [plain(block), ""]

    inner = "\n".join(out)
    doc = f"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only">{HEAD}</head>
<body style="margin:0;padding:24px 16px;background-color:{SURFACE};font-family:{FONT};font-size:15px;line-height:1.6;color:{INK}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">{html.escape(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid {BORDER};border-radius:8px;border-collapse:separate;overflow:hidden">
{header()}
<tr><td style="padding:24px 32px 28px">
{inner}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 0"><tr><td style="border-top:1px solid {BORDER};padding:20px 0 0;font-size:12px;line-height:1.6;color:{MUTED}">
<p style="margin:0;font-size:0;line-height:0"><a href="https://traceroot.ai" style="text-decoration:none"><img src="{R}/e86c3432-c1c5-4184-a2e5-dc57eb3ad5a7" width="112" height="40" alt="traceroot" style="display:block;border:0;width:112px;height:40px"></a></p>
<p style="margin:0 0 12px;font-size:13px;line-height:1.6;color:{INK}">{FOOT_LINKS}</p>
traceroot, Inc. · <a href="https://www.google.com/maps/search/?api=1&amp;query=989+Market+St+San+Francisco+CA+94103" style="color:{MUTED};text-decoration:none">989 Market St, San Francisco, CA 94103</a><br>
<a href="{unsub}" style="color:{MUTED};text-decoration:underline">Unsubscribe from product emails</a>
</td></tr></table>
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
