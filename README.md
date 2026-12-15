# Email button typography

Local renders at `4753a7c`, using the sending templates with sample data. No email was sent.

## Font verification

The homepage button is on the left. The email button on the right uses the same text for comparison. Both rendered with **GeistMono-Medium**, verified from the fonts Chromium used to draw the glyphs. Both use 12px text, weight 500, uppercase and 0.72px letter spacing. Button padding and corners follow each layout.

![Homepage and email labels](same.png)

## Plan notice

From left to right, the original on `27c018f`, the updated template with the homepage WOFF2, and the updated template with web fonts disabled. The latter used Menlo on the test Mac. This is a fallback simulation, not an inbox capture.

![Original, Geist Mono, and font fallback](plan.png)

The font file matched the homepage asset byte for byte. All seven button variants fit at 320, 390 and 680 px with the font enabled and with the font rule removed. The heading font and responsive rules remain separate from the button font.
