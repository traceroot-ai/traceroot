# December 2026 newsletter email

Source and build script for the December newsletter (Loops, traceroot mcp, Personal Agents
Hackathon). The email is sent by hand as a Resend broadcast; nothing here runs in the product.

## Files

| File | What it is |
|---|---|
| `newsletter.md` | The copy. Line 1 is the subject. Edit text here. |
| `build_email.py` | Turns `newsletter.md` into `newsletter.html` and `newsletter.txt`. All layout and colours live here. |
| `preview_check.py` | Renders the HTML at desktop and phone width, in light and simulated dark mode, into `preview/`. |
| `newsletter.html`, `newsletter.txt` | Last build, as uploaded to the Resend draft. |
| `header-december.png`, `icon-*.png` | Source files for the header and the four footer icons. The email loads the copies uploaded to Resend (`NEW_ASSETS` in `build_email.py`). The footer logo is the product emails' wordmark, loaded from GitHub (`FOOTER_LOGO`). |

## Build

```bash
python3 build_email.py url
```

Writes the broadcast version, with Resend merge tags for the first name and the unsubscribe link.
`python3 build_email.py url Sam` writes a test version with a fixed first name. `url` stops with a
message while an image in `NEW_ASSETS` has no URL yet. `python3 build_email.py local` uses the
files next to the script, for previews, and `cid` refers to every image as `cid:<file name>` for a
test send with inline attachments.

## Preview

```bash
python3 preview_check.py
```

Needs Pillow and Google Chrome on macOS. Output: `preview/desktop-light.png`,
`mobile-light.png`, `desktop-dark.png`, `mobile-dark.png`.

## Notes for editing the layout

- The header is one image, so dark mode in mobile mail apps leaves it alone. "Log in" is plain
  white Geist 500 at 15px, level with the wordmark, in the dark gap between the two teal shapes at
  the top right. To change it, make a new 1120x336 image, upload it in the Resend editor and
  update `NEW_ASSETS`.
- The Resend editor drops paragraph margins and font weights when HTML is uploaded. Spacing that
  must survive goes into table cell padding.
- The footer row is the logo on the left and GitHub, Discord, LinkedIn and X on the right. The
  logo is the wordmark on a white plate, as in the product emails; on a darkened card the plate
  shows. The icons are white marks on ink circles so they read on a light and a darkened card.
  The GitHub mark is the current Invertocat from brand.github.com. Discord, LinkedIn and X are the
  marks on the traceroot.ai header (`client/public/redesign/*.svg` in traceroot-website).
- Button labels use the dark ink colour. On an iPhone in dark mode, Gmail darkened the teal button
  and turned the warm-white label dark, so the label disappeared. An ink label turns white on the
  darkened teal.
- To update the draft: clear the body in the Resend editor, then upload `newsletter.html`.
