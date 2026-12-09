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
| `header-december.png`, `footer-logo.png` | Source files for the header and footer images. The email loads the copies uploaded to Resend (URLs in `build_email.py`). |

## Build

```bash
python3 build_email.py url
```

Writes the broadcast version, with Resend merge tags for the first name and the unsubscribe link.
`python3 build_email.py url Sam` writes a test version with a fixed first name.

## Preview

```bash
python3 preview_check.py
```

Needs Pillow and Google Chrome on macOS. Output: `preview/desktop-light.png`,
`mobile-light.png`, `desktop-dark.png`, `mobile-dark.png`.

## Notes for editing the layout

- The header is one image, so dark mode in mobile mail apps leaves it alone. To change it, make a
  new 1120x336 image, upload it in the Resend editor and update `HEADER_IMG`.
- The Resend editor drops paragraph margins and font weights when HTML is uploaded. Spacing that
  must survive goes into table cell padding or into the image itself (the footer logo carries its
  own bottom spacing).
- Button labels use the dark ink colour. Mobile mail apps in dark mode invert label colours, and a
  light label on the teal button became unreadable on an iPhone.
- To update the draft: clear the body in the Resend editor, then upload `newsletter.html`.
