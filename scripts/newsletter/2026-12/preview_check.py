"""Render newsletter.html the way phones and dark mode show it, before any test send.

Usage: python3 preview_check.py            (after build_email.py url)
Writes preview/<name>.png for: desktop, mobile (390px), and each of those with
a dark-mode simulation. Mail apps such as Gmail on iOS recolour live text and
backgrounds in dark mode (light becomes dark, dark becomes light) and leave
images alone; the simulation flips the lightness of every inline colour the
same way. It is an approximation: a real phone check is still the last step.
"""

import colorsys
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "preview")
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


def flip(m):
    h = m.group(1)
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    r, g, b = (int(h[i : i + 2], 16) / 255 for i in (0, 2, 4))
    hh, lt, s = colorsys.rgb_to_hls(r, g, b)
    if s > 0.5 and 0.25 < lt < 0.75:  # saturated brand colours stay as they are
        return m.group(0)
    lt = 0.07 + (1 - lt) * 0.86  # flip lightness, into a dark-grey..off-white range
    r, g, b = colorsys.hls_to_rgb(hh, lt, s)
    return f"#{round(r * 255):02X}{round(g * 255):02X}{round(b * 255):02X}"


def shot(html_path, name, width):
    from PIL import Image

    png = os.path.join(OUT, name + ".png")
    # Headless Chrome will not open a window narrower than about 500px, so the page
    # goes into an iframe of the device width inside a wider window.
    frame = os.path.join(OUT, f"_frame-{name}.html")
    Path(frame).write_text(
        f'<html><body style="margin:0"><iframe src="{os.path.basename(html_path)}" '
        f'style="border:0;width:{width}px;height:9000px;display:block"></iframe></body></html>'
    )
    Path(png).unlink(missing_ok=True)  # never reuse a screenshot from an earlier run
    subprocess.run(
        [
            CHROME,
            "--headless=new",
            "--disable-gpu",
            "--hide-scrollbars",
            "--force-device-scale-factor=2",
            "--window-size=800,9000",
            "--virtual-time-budget=15000",
            f"--screenshot={png}",
            "file://" + frame,
        ],
        capture_output=True,
        check=True,
    )
    im = Image.open(png).convert("RGB")
    im = im.crop((0, 0, width * 2, im.height))
    bg = im.getpixel((2, im.height - 2))
    y = im.height - 1
    while y > 0 and all(im.getpixel((x, y)) == bg for x in range(0, im.width, 16)):
        y -= 1
    im.crop((0, 0, im.width, min(im.height, y + 40))).save(png)
    return png


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    src = sys.argv[1] if len(sys.argv) > 1 else "newsletter.html"  # e.g. newsletter-b.html
    tag = os.path.splitext(src)[0].replace("newsletter", "").strip("-")
    tag = tag + "-" if tag else ""
    doc = Path(HERE, src).read_text(encoding="utf-8")
    dark = re.sub(r"#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b", flip, doc)
    for label, body in (("light", doc), ("dark", dark)):
        path = os.path.join(OUT, f"_{tag}{label}.html")
        Path(path).write_text(body, encoding="utf-8")
        for dev, w in (("desktop", 700), ("mobile", 390)):
            print(shot(path, f"{tag}{dev}-{label}", w))
