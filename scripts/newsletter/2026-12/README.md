# December 2026 newsletter email

Source and build script for the December newsletter (Loops, traceroot mcp, Personal Agents
Hackathon). This issue was sent manually through Resend. Running these scripts does not send email.

## Files

| File | What it is |
|---|---|
| `newsletter.md` | The copy. Line 1 is the subject. Edit text here. |
| `build_email.py` | Turns `newsletter.md` into `newsletter.html` and `newsletter.txt`. All layout and colours live here. |
| `preflight.json` | Expected subject, preview, links, button colours, image sizes and merge tags for this issue. |
| `preview_check.py` | Renders the HTML at desktop and phone width, in light and simulated dark mode, into `preview/`. |
| `newsletter.html`, `newsletter.txt` | Last local build. Check the imported draft separately. |
| `header-december.png`, `icon-*.png` | Source files for the header and the four footer icons. The email loads the copies uploaded to Resend (`NEW_ASSETS` in `build_email.py`). The footer logo is the product emails' wordmark, loaded from GitHub (`FOOTER_LOGO`). |

## Build

```bash
python3 build_email.py url
```

Writes the broadcast version, with Resend merge tags for the first name and the unsubscribe link.
`python3 build_email.py url Sam` writes a test version with a fixed first name. `url` stops with a
message while an image in `NEW_ASSETS` has no URL yet. Use absolute HTTPS URLs for links and buttons.

`python3 build_email.py local` loads the header and four social icons from this directory.
The screenshots still load from Resend. In `cid` mode the header, social icons and screenshots
use inline attachments with IDs matching the filenames without `.png`. The footer wordmark
loads from GitHub in all three modes.

## Preflight and preview

Run these commands from the issue directory after building in URL mode.

```bash
mkdir -p preview
uv run --frozen --with pillow python ../preflight.py . --inline preview/newsletter-url.html
uv run --frozen --with pillow python preview_check.py preview/newsletter-url.html
```

Preflight rebuilds in memory, compares both files and checks the links and merge tags.
It fetches only the expected public images and checks their decoded dimensions and, where
available, the local originals. The optional `--inline` copy embeds those bytes for visual
checks. Pick a fresh filename on each run. Only upload the original URL build to Resend.

The preview uses Google Chrome on macOS. Inspect the light and simulated dark screenshots
at 320, 390 and 680 px. If a trusted HTML export of the imported draft is available, run
the same checks with `--imported /path/to/export.html` and a fresh `--inline` copy.
Resend exports the first-name tag as `<!-- -->{{{contact.first_name|there}}}<!-- -->`.
Preflight recognizes that spelling only when comparing the export. It keeps the original
markup for the preview and rejects changes to the contact field or fallback.
Investigate changes to link targets, image references, content or the footer. An absent
export leaves that check pending. Check actual originals and quoted replies separately.

Preflight checks inline styles. To check the rendered sizes and visible links as well,
use the email checks in `frontend/scripts/email-check` on the main branch. From `frontend/`,
run both commands against the inlined copy of the build and again for the imported draft.

```bash
node scripts/email-check/visual.mjs --newsletter /path/to/inlined.html "$(mktemp -d)"
node scripts/email-check/visual.mjs --webkit --newsletter /path/to/inlined.html "$(mktemp -d)"
```

For a new issue, keep the same file layout and update the manifest with the intended
destinations and asset sizes in reading order. The existing Python test job runs the
offline checks on every issue. To repeat them locally, run `python3 ../preflight.py . --offline`.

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
  Each link has a live text label under its 28 × 28 px icon. The icon's alt text is
  empty so screen readers announce the link name once. After import, test both missing
  image sources and failed image loads in Chromium and WebKit at 320 and 390 px.
  Check that all four names and the unsubscribe link remain visible, the footer logo
  stays within 28 px in height, and loaded icons still measure 28 × 28 px.
  The GitHub mark is the current Invertocat from brand.github.com. Discord, LinkedIn and X are the
  marks on the traceroot.ai header (`client/public/redesign/*.svg` in traceroot-website).
- Button labels use the dark ink colour. On an iPhone in dark mode, Gmail darkened the teal button
  and turned the warm-white label dark, so the label disappeared. An ink label turns white on the
  darkened teal.
- To update the draft: clear the body in the Resend editor, then upload `newsletter.html`.
