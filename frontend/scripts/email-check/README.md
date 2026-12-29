# Inspect product emails

Use Node 24 and pnpm from `frontend/`. For a fresh checkout, install the locked dependencies, generate Prisma and install Chromium and WebKit once.

```sh
pnpm install --frozen-lockfile
pnpm --dir packages/core db:generate
pnpm exec playwright install chromium webkit
```

Run the same checks as CI. The fixture process uses sample data in memory, blocks network connections and captures delivery locally. No credentials, database or queue are needed.

```sh
out="$(mktemp -d)"
pnpm exec tsc -p scripts/email-check/tsconfig.json
pnpm exec tsx --tsconfig scripts/email-check/tsconfig.json scripts/email-check/capture.mts "$out" --variants
node --test scripts/email-check/visual.test.mjs
node scripts/email-check/visual.mjs "$out"
node scripts/email-check/visual.mjs --webkit "$out"
echo "$out"
```

- Read `manifest.json` for subjects, expected body text, transports, header modes and PNG hashes. Omitting `--variants` captures the 28 primary cases, including the transactional email verification link and three First look report variants. CI includes the First look Signal, single and multiple Loop invitations, long digests, invitations with fallback and custom branding, and follow-ups with open signals.
- Inspect `raw/*.eml` for Nodemailer MIME or `raw/*.json` for the Resend request body. These preserve the serialized HTML, plain text, inline attachments and product footers. The top-level HTML files are offline browser previews with images resolved from those attachments or the repository.
- Compare `shots/first-look-390-light-original-images.png` and `shots/first-look-390-dark-quote-images.png`. Chromium writes `visual.json`, and WebKit writes `visual-webkit.json` and adds `-webkit` to screenshots. Filter by sample ID to inspect `problems`, header dimensions, overflow and contrast ratios. Each browser checks 72 states per sample across three widths, light and dark themes, original and quoted mail, two font settings and three image states. `no-images` removes the source. `failed-images` leaves a broken CID on the stock header and blocks image URLs elsewhere. Dark mode and quoting are simulations. Received Gmail messages require separate inbox checks.

Run both browsers on the newsletter preflight’s `--inline` file and repeat with the inlined Resend export after import.

```sh
news="$(mktemp -d)"
node scripts/email-check/visual.mjs --newsletter /path/to/inline.html "$news"
node scripts/email-check/visual.mjs --webkit --newsletter /path/to/inline.html "$news"
```

Check the 320 and 390 px screenshots for readable social links with missing and failed images. The footer checks require visible link names and unsubscribe text, a logo no taller than 28 px and loaded social icons at 28 × 28 px.

To reproduce the old quote overflow, label and footer failures, run the same fixtures on the trusted pre-change revision. The script extracts the revision into a temporary directory and reuses installed dependencies. Baseline mode expects those regressions.

```sh
before="$(mktemp -d)"
scripts/email-check/baseline.sh "$before" da4c6cf --variants
node scripts/email-check/visual.mjs --baseline "$before"
```

For a new sender, add a representative dispatch to `capture.mts` with an expected fact and destination. Register its case, transport and sender in `coverage.mts`. The compiler checks campaign and alert variants. The capture compares the registry against the outgoing messages and scans application source for mail builder and dispatch calls.
