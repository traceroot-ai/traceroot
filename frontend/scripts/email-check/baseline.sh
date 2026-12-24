#!/usr/bin/env bash
# Run the same fixture capture against a trusted base revision, without touching the checkout.
set -euo pipefail
outdir="$(node -p 'require("node:path").resolve(process.argv[1])' "${1:?expected an output directory}")"
cd "$(dirname "$0")/../.."
tmp="$(mktemp -d "${TMPDIR:-/tmp}/email-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
git archive "${2:-origin/main}" packages/core packages/slack worker ui | tar -x -C "$tmp"
ln -s "$PWD/node_modules" "$tmp/node_modules"
mkdir -p "$tmp/scripts/email-check"
cp scripts/email-check/{capture.mts,coverage.mts,tsconfig.json} "$tmp/scripts/email-check/"
cd "$tmp"
node_modules/.bin/tsx --tsconfig scripts/email-check/tsconfig.json scripts/email-check/capture.mts "$outdir" --baseline "${@:3}"
