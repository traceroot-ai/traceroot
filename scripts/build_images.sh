#!/bin/bash
# scripts/build_images.sh
#
# Trigger Docker image builds, or promote a verified build, via GitHub Actions.
# Requires: gh CLI (https://cli.github.com/) installed and authenticated.
#
# Usage:
#   ./scripts/build_images.sh <BRANCH>
#   ./scripts/build_images.sh --promote <SHA>
#
set -euo pipefail

MODE=${1:-}

usage() {
  echo
  echo "Usage:"
  echo "  ./scripts/build_images.sh <BRANCH>"
  echo "  ./scripts/build_images.sh --promote <SHA>"
  echo
  echo "  <BRANCH>        Git branch or tag to build into the staging ECR repos."
  echo "                  A bare commit SHA will not work: gh dispatches by ref."
  echo "                  To build one, tag it first."
  echo "  --promote <SHA> Copy the staging image for that commit into the"
  echo "                  production ECR repos. Run it after staging verifies."
  echo
  echo "Examples:"
  echo "  ./scripts/build_images.sh main"
  echo "  ./scripts/build_images.sh my-feature-branch"
  echo "  ./scripts/build_images.sh --promote 1a2b3c4d5e6f"
  echo
  exit 1
}

# --- Check gh CLI ---
if ! command -v gh &> /dev/null; then
  echo "Error: GitHub CLI (gh) is not installed."
  echo "Install it: https://cli.github.com/"
  if [[ "${OSTYPE:-}" == darwin* ]]; then
    echo "  brew install gh"
  fi
  exit 1
fi

# Check gh is authenticated
if ! gh auth status &> /dev/null; then
  echo "Error: GitHub CLI is not authenticated. Run: gh auth login"
  exit 1
fi

if [ "$MODE" = "--promote" ]; then
  if [ "$#" -ne 2 ] || [ -z "${2:-}" ]; then
    usage
  fi
  SHA=$2

  REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
  echo "Promoting the staging images for $SHA to production."
  read -r -p "Copy them to the PRODUCTION registry? [y/N] " reply
  case "$reply" in [yY]*) ;; *) echo "Aborted."; exit 1 ;; esac

  gh workflow run docker-images.yml -f action=promote -f sha="$SHA"
  echo
  echo "Promotion triggered: https://github.com/$REPO/actions/workflows/docker-images.yml"
  exit 0
fi

if [ "$#" -ne 1 ] || [ -z "${MODE:-}" ]; then
  usage
fi
BRANCH=$MODE

# --ref both runs and checks out BRANCH, so the sha tag matches the code in the
# image. Do not dispatch from one ref while building another: that tags the
# image with the dispatching ref's sha, overwriting it in a mutable-tag registry.
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
echo "Building $BRANCH into the staging ECR repos..."
gh workflow run docker-images.yml --ref "$BRANCH" -f action=build

echo
echo "Build triggered: https://github.com/$REPO/actions/workflows/docker-images.yml"
