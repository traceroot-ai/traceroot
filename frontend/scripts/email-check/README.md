# Inspect product emails

Use Node 24 and pnpm from `frontend/`. For a fresh checkout, install the locked dependencies, generate Prisma and install Chromium once.

```sh
pnpm install --frozen-lockfile
pnpm --dir packages/core db:generate
pnpm exec playwright install chromium
```

Run the same checks as CI. The fixture process uses sample data in memory, blocks network connections and captures delivery locally. No credentials, database or queue are needed.

```sh
out="$(mktemp -d)"
pnpm exec tsc -p scripts/email-check/tsconfig.json
pnpm exec tsx --tsconfig scripts/email-check/tsconfig.json scripts/email-check/capture.mts "$out" --variants
node scripts/email-check/visual.mjs "$out"
echo "$out"
```

- Read `manifest.json` for subjects, expected body text, transports, header modes and PNG hashes. Omitting `--variants` captures the 23 primary cases. CI includes First look, long digests, invitations with fallback and custom branding, and follow-ups with open signals.
- Inspect `raw/*.eml` for Nodemailer MIME or `raw/*.json` for the Resend request body. These preserve the serialized HTML, plain text, inline attachments and product footers. The top-level HTML files are offline browser previews with images resolved from those attachments or the repository.
- Compare `shots/first-look-390-light-original-images.png` and `shots/first-look-390-dark-quote-images.png`. In `visual.json`, filter by sample ID and inspect `problems`, overflow and contrast ratios. The 48 states per sample combine three widths, two themes, original or stripped head, loaded or blocked images, and default or forced system fonts. Dark mode and quoting are simulations. Received Gmail messages require separate inbox checks.

To check a newsletter built with the newsletter preflight's `--inline` option, run
`node scripts/email-check/visual.mjs --newsletter /path/to/inline.html "$(mktemp -d)"`.
Check the 320 and 390 px blocked-image screenshots for clipped footer labels. Repeat
with the inlined Resend export after import.

To reproduce the old quote overflow, label and footer failures, run the same fixtures on the trusted pre-change revision. The script extracts the revision into a temporary directory and reuses installed dependencies. Baseline mode expects those regressions.

```sh
before="$(mktemp -d)"
scripts/email-check/baseline.sh "$before" da4c6cf --variants
node scripts/email-check/visual.mjs --baseline "$before"
```

For a new sender, add a representative dispatch to `capture.mts` with an expected fact and destination. Register its case, transport and sender in `coverage.mts`. The compiler checks campaign and alert variants. The capture compares the registry against the outgoing messages and scans application source for mail builder and dispatch calls.
