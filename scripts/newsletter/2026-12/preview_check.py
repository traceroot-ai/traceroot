"""Render newsletter.html the way phones and dark mode show it, before any test send.

Usage: python3 preview_check.py            (after build_email.py url)
Writes preview/<name>.png for desktop (680px), mobile (390px), compact (320px), each with
a dark-mode simulation. Gmail on iOS recolours live text and backgrounds in dark
mode and leaves images alone. The simulation maps Lab lightness with the curves
measured on an iPhone on 2026-12-09 (test send of this email): backgrounds go
dark, text goes light, brand colours included. The teal button (L 68) became
L 39 there, and its warm-white label became dark. A real phone check is still
the last step.
"""

import os
import re
import subprocess
import sys
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "preview")
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


# Lab lightness in -> out, measured from iPhone Gmail screenshots.
BACKGROUND = [(0, 95.0), (68, 39.0), (89, 23.0), (96.4, 16.5), (100, 12.5)]
TEXT = [(0, 100.0), (5, 100.0), (42, 74.0), (99, 22.0), (100, 21.0)]
D65 = (0.95047, 1.0, 1.08883)


def _interp(points, x):
    for i in range(len(points) - 1):
        (x0, y0), (x1, y1) = points[i], points[i + 1]
        if x0 <= x <= x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return points[-1][1]


def _to_lab(rgb):
    r, g, b = (c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb)
    xyz = (
        0.4124 * r + 0.3576 * g + 0.1805 * b,
        0.2126 * r + 0.7152 * g + 0.0722 * b,
        0.0193 * r + 0.1192 * g + 0.9505 * b,
    )
    fx, fy, fz = (
        (v / w) ** (1 / 3) if v / w > 0.008856 else 7.787 * v / w + 16 / 116
        for v, w in zip(xyz, D65)
    )
    return 116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)


def _from_lab(lt, a, b):
    fy = (lt + 16) / 116
    x, y, z = (
        (f**3 if f**3 > 0.008856 else (f - 16 / 116) / 7.787) * w
        for f, w in zip((fy + a / 500, fy, fy - b / 200), D65)
    )
    lin = (
        3.2406 * x - 1.5372 * y - 0.4986 * z,
        -0.9689 * x + 1.8758 * y + 0.0415 * z,
        0.0557 * x - 0.2040 * y + 1.0570 * z,
    )
    return [12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055 for c in lin]


def recolour(hex_colour, is_text):
    h = hex_colour.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    lt, a, b = _to_lab([int(h[i : i + 2], 16) / 255 for i in (0, 2, 4)])
    lt = _interp(TEXT if is_text else BACKGROUND, lt)
    for k in (1, 0.8, 0.6, 0.4, 0.2, 0):  # pull in chroma until the colour fits sRGB
        rgb = _from_lab(lt, a * k, b * k)
        if all(-0.001 <= c <= 1.001 for c in rgb):
            break
    return "#" + "".join(f"{round(min(1, max(0, c)) * 255):02X}" for c in rgb)


HEX = r"#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b"


def dark_mode(doc):
    # `color:` is text; every other inline colour is a background or a border.
    doc = re.sub(
        r"(?<![-\w])(color\s*:\s*)(" + HEX + ")",
        lambda m: m.group(1) + "\0" + recolour(m.group(2), True)[1:],
        doc,
    )
    doc = re.sub(HEX, lambda m: recolour(m.group(0), False), doc)
    return doc.replace("\0", "#")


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
    tag = Path(src).stem.replace("newsletter", "").strip("-")
    tag = tag + "-" if tag else ""
    doc = Path(HERE, src).read_text(encoding="utf-8")
    # The previews live in preview/; images built in "local" mode sit next to this script.
    doc = doc.replace("<head>", f'<head><base href="{Path(HERE).as_uri()}/">', 1)
    dark = dark_mode(doc)
    for label, body in (("light", doc), ("dark", dark)):
        path = os.path.join(OUT, f"_{tag}{label}.html")
        Path(path).write_text(body, encoding="utf-8")
        for dev, w in (("desktop", 680), ("mobile", 390), ("compact", 320)):
            print(shot(path, f"{tag}{dev}-{label}", w))
