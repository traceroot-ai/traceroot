"""Check a Broadcast issue without sending mail or accessing a Resend account."""

import argparse
import base64
import json
import re
import runpy
from html.parser import HTMLParser
from io import BytesIO
from pathlib import Path
from urllib.parse import urlsplit

UNSUBSCRIBE = "{{{RESEND_UNSUBSCRIBE_URL}}}"
NAME = "{{{FIRST_NAME|there}}}"
EXPORTED_NAME = "<!-- -->{{{contact.first_name|there}}}<!-- -->"
IMAGE_HOSTS = {"resend-attachments.s3.amazonaws.com", "raw.githubusercontent.com"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def normalized(text):
    return " ".join(text.split())


def styles(attrs):
    props = {}
    for part in attrs.get("style", "").lower().split(";"):
        key, _, value = part.partition(":")
        props[key.strip()] = value.strip()
    return props


class Message(HTMLParser):
    """Check text links separately from links named only by an image."""

    def __init__(self, doc):
        super().__init__()
        self.links = []
        self.buttons = []
        self.button_colors = []
        self.cell_colors = []
        self.images = []
        self.words = []
        self.href = None
        self.in_body = False
        self.feed(doc)
        self.close()
        self.text = normalized(" ".join(self.words))

    def handle_starttag(self, tag, attrs):
        attr = dict(attrs)
        if tag == "body":
            self.in_body = True
        elif tag == "td":
            self.cell_colors.append(
                styles(attr).get("background-color", attr.get("bgcolor", "")).lower()
            )
        elif tag == "a":
            self.href = attr.get("href")
            require(self.href, "Link without a target")
            url = urlsplit(self.href)
            require(
                self.href == UNSUBSCRIBE or (url.scheme == "https" and url.hostname), "Invalid URL"
            )
            self.label = []
            self.image_link = False
            css = styles(attr)
            if self.href == UNSUBSCRIBE:
                require(
                    "hidden" not in attr
                    and css.get("display") != "none"
                    and css.get("visibility") != "hidden"
                    and css.get("opacity") != "0",
                    "Unsubscribe link is hidden",
                )
            self.button = css.get("display") == "inline-block"
            if self.button:
                require(self.cell_colors, "Missing button background")
                self.button_colors.append([css.get("color"), self.cell_colors[-1]])
        elif tag == "img":
            require(not attr.get("srcset"), "Unexpected alternate image sources")
            css = styles(attr)
            if css.get("width") == "100%" and css.get("border", "0") not in {"0", "none"}:
                require(css.get("box-sizing") == "border-box", "Image border exceeds the column")
            if attr.get("alt"):
                # A fixed-height image can clip a wrapped fallback label, even at auto width.
                require(
                    css.get("height") == "auto",
                    f"Fixed-height image can clip the label for {attr['alt']}",
                )
                if self.href:
                    require(
                        css.get("max-height") == f"{attr.get('height')}px",
                        f"Missing height limit for {attr['alt']}",
                    )
                require(
                    css.get("color")
                    and css.get("background-color")
                    and css["color"] != css["background-color"]
                    and css.get("font-size") not in (None, "0", "0px")
                    and css.get("line-height") not in (None, "0", "0px"),
                    "Missing image fallback style",
                )
                self.image_link = True
            else:
                # Decorative icons still need a visible text link. Check it with
                # the other text links, and check CSS as well as HTML dimensions.
                require(
                    self.href
                    and all(css.get(k) == f"{attr.get(k)}px" for k in ("width", "height")),
                    "Check social icon link and CSS dimensions",
                )
            self.images.append(
                (
                    attr.get("alt"),
                    attr.get("src"),
                    self.href,
                    [attr.get("width"), attr.get("height")],
                )
            )

    def handle_data(self, data):
        if self.in_body:
            self.words.append(data)
        if self.href:
            self.label.append(data)

    def handle_endtag(self, tag):
        if tag == "body":
            self.in_body = False
        elif tag == "td" and self.cell_colors:
            self.cell_colors.pop()
        elif tag == "a" and self.href:
            if not self.image_link:
                target = self.buttons if self.button else self.links
                target.append([normalized("".join(self.label)), self.href])
            self.href = None


def check_html(doc, expected):
    msg = Message(doc)
    for field in ("buttons", "links"):
        actual = getattr(msg, field)
        require(len(actual) == len(expected[field]), f"Unexpected number of {field}")
        for link, target in zip(actual, expected[field]):
            require(link == target, f"Check label and destination for {target[0]}")
    for pair in msg.button_colors:
        require(pair == expected["button_colors"], "Button colors changed. Recheck contrast")
    require(len(msg.images) == len(expected["images"]), "Image count changed")
    for actual, asset in zip(msg.images, expected["images"]):
        target = (asset["alt"], asset["src"], asset.get("href"), list(map(str, asset["display"])))
        require(
            actual == target, f"Check image, link and dimensions for {asset['alt'] or asset['src']}"
        )
        url = urlsplit(asset["src"])
        require(url.scheme == "https" and url.netloc in IMAGE_HOSTS, "Unapproved image host")
    require(expected["preview"] in msg.text, "Missing preview")
    for line in (expected["greeting"], expected["postal"], "traceroot, Inc."):
        require(msg.text.count(line) == 1, f"Missing or duplicated {line}")
    check_tags(doc)
    return msg.text


def check_tags(body):
    for tag in (NAME, UNSUBSCRIBE):
        require(body.count(tag) == 1, f"Expected one {tag}")
        body = body.replace(tag, "")
    require("{{" not in body, "Unexpected template placeholder")


def check_issue(issue, imported=None):
    expected = json.loads((issue / "preflight.json").read_text(encoding="utf-8"))
    build = runpy.run_path(str(issue / "build_email.py"))["build"]
    subject, preview, doc, plain = build("url", None)
    for name, value in (("newsletter.html", doc), ("newsletter.txt", plain)):
        require(
            (issue / name).read_bytes() == value.encode(), f"Stale {name}. Run build_email.py url"
        )
    require(
        subject == expected["subject"] and preview == expected["preview"],
        "Subject or preview changed",
    )
    text = check_html(doc, expected)
    check_tags(plain)
    for line in (expected["greeting"], expected["postal"], "traceroot, Inc."):
        require(plain.count(line) == 1, f"Plain text missing or duplicated {line}")
    source = (issue / "newsletter.md").read_text(encoding="utf-8")
    for href in re.findall(r"\]\((https://[^)]+)\)", source):
        require(f"({href})" in plain, "Missing plain-text destination")
    for label, href in expected["buttons"]:
        require(f"{label}: {href}" in plain, f"Plain text missing {label}")
    name = "Sam & 李"
    greeting = expected["greeting"].replace(NAME, name)
    _, _, sample, sample_plain = build("url", name)
    require(
        greeting in Message(sample).text and greeting in sample_plain, "Incorrect supplied name"
    )
    if imported is not None:
        doc = imported.read_text(encoding="utf-8")
        # Resend renames the contact field and surrounds it with React text separators.
        # Compare the equivalent spelling, but render the unmodified export.
        comparison = doc.replace(EXPORTED_NAME, NAME)
        require(check_html(comparison, expected) == text, "Imported content changed")
    return doc, expected["images"]


def fetch_image(src):
    import httpx

    # Only check the manifest's static images, never action links, tracking or opt-out URLs.
    try:
        with httpx.stream("GET", src, timeout=15, follow_redirects=False) as response:
            response.raise_for_status()
            data = bytearray()
            for chunk in response.iter_bytes():
                data.extend(chunk)
                require(len(data) <= 5_000_000, "Image exceeds 5 MB")
            return bytes(data)
    except httpx.HTTPError as exc:
        raise ValueError(f"Could not fetch {src}. {exc}") from exc


def resolve_images(issue, doc, images):
    from PIL import Image

    for asset in images:
        src = asset["src"]
        data = fetch_image(src)
        with Image.open(BytesIO(data), formats=["PNG", "JPEG"]) as image:
            require(
                list(image.size) == asset["size"], f"Wrong hosted dimensions for {asset['alt']}"
            )
            image.load()
            mime = Image.MIME[image.format]
        if "file" in asset:
            require(
                (issue / asset["file"]).read_bytes() == data, f"Stale upload for {asset['file']}"
            )
        doc = doc.replace(src, f"data:{mime};base64,{base64.b64encode(data).decode()}")
    require(
        all(img[1].startswith("data:image/") for img in Message(doc).images), "Unresolved image"
    )
    return doc


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "issue", type=Path, help="Directory containing build_email.py and preflight.json"
    )
    parser.add_argument("--imported", type=Path, help="Trusted HTML export of the imported draft")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--offline", action="store_true", help="Skip hosted image checks")
    mode.add_argument("--inline", type=Path, help="Create a local copy for visual checks")
    args = parser.parse_args()
    try:
        doc, images = check_issue(args.issue, args.imported)
        print("URL build, plain text, merge tags, links and image references passed.")
        if args.offline:
            print("Hosted image checks pending.")
        else:
            local = resolve_images(args.issue, doc, images)
            print(f"Decoded and verified {len(images)} hosted images.")
            if args.inline:
                with args.inline.open("x", encoding="utf-8") as out:
                    out.write(local)
        print("Imported markup checked." if args.imported else "Imported HTML export pending.")
        print("Visual and inbox checks are separate.")
    except (ValueError, OSError, ImportError) as error:
        parser.exit(1, f"Preflight failed. {error}\n")


if __name__ == "__main__":
    main()
