# Email header assets

The server reads these local files when preparing mail. Keep the font coverage checks in `src/lib/email/header-png.ts` in sync with any font changes.

- `email_header_wordmark_white.png` and the two edge crops are the original artwork from `frontend/ui/public/images` at `be12d4602650628d7fe676b4c7af76cf9849a7c3`. The transparent Signals mark is from `62ef1805fce04846cc96c820af06f5b1189d7808`.
- `GeistMono.woff2` is the website's [Geist Mono](https://github.com/vercel/geist-font) Latin variable face, version 1.701, unchanged from `client/public/redesign/5f3d6ad60f29d6cb.woff2` at `fb8638448a9ecfc1c309943edf913278f599cc89`. See [Geist Mono license](GeistMono-OFL.txt).
- `NotoSansSC-Medium.woff2` is a static subset of [Noto Sans SC](https://github.com/google/fonts/tree/2894aab31764f10f29c421bdfd2340d3b382d384/ofl/notosanssc). See [Noto Sans SC license](NotoSansSC-OFL.txt). To rebuild it with FontTools 4.60.2 and Brotli, run the following in the folder containing the upstream font.

```sh
fonttools varLib.instancer 'NotoSansSC[wght].ttf' wght=500 --output NotoSansSC-Medium.ttf
pyftsubset NotoSansSC-Medium.ttf --unicodes=U+4E00-9FEF,U+3000-303F,U+FF01-FF5E \
  --layout-features='' --flavor=woff2 --no-hinting --output-file=NotoSansSC-Medium.woff2
```

## Retried emails

Welcome and follow-up emails reuse the same PNG bytes across workers. Run
`pnpm exec tsx scripts/email-check/build-fixed-headers.mts` from `frontend/` after
changing their copy or artwork. Commit the matching PNGs and remove superseded
files. Their filenames include a digest of the two header lines. Keep existing
artifacts for unchanged messages when the local font rasterizer differs.

A keyed template without a registered image keeps its text header. A missing
registered file stops the attempt before dispatch. SMTP and other unkeyed
messages still render their dynamic headers at send time and fall back to text.
