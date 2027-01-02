#!/usr/bin/env bash
set -euo pipefail

# The full app runs in a separately prepared isolated Docker stack. This target
# never starts host dev servers, imports a developer .env, or silently skips.
cd "$(dirname "$0")/.."
: "${E2E_BASE_URL:?Set the isolated loopback web URL}"
: "${E2E_REST_URL:?Set the isolated loopback REST URL}"
: "${DATABASE_URL:?Set the migrated isolated Postgres URL}"
: "${BETTER_AUTH_SECRET:?Set the test-only auth secret for the isolated stack}"
: "${E2E_SCORERS_ISOLATED_STACK:?Set to 1 only for a task-owned isolated stack}"
: "${E2E_SCORERS_RUN_ID:?Set the traceroot.run label of the isolated stack}"
if [[ "$E2E_SCORERS_ISOLATED_STACK" != 1 || -f .env ]]; then
  echo 'Use a clean export with no developer .env and an explicitly prepared isolated stack.' >&2
  exit 1
fi
if [[ "$E2E_SCORERS_RUN_ID" != tr-scorers-* ]]; then
  echo 'Use a dedicated tr-scorers-* run label.' >&2
  exit 1
fi
container_ids="$(docker ps -q --filter "label=traceroot.run=$E2E_SCORERS_RUN_ID")"
if [[ -z "$container_ids" ]]; then
  echo 'The labelled isolated stack is not running.' >&2
  exit 1
fi
while IFS= read -r container_id; do
  if [[ "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$container_id")" != no ]]; then
    echo 'Isolated test containers must have restart policy no.' >&2
    exit 1
  fi
done <<< "$container_ids"
cache_root="${TRACEROOT_AGENT_CACHE_ROOT:-$HOME/.cache/traceroot-agents}"
run_root="${E2E_SCORERS_RUN_DIR:-$cache_root/work/scorers-browser}"
mkdir -p "$run_root/home" "$run_root/tmp" "$cache_root/browsers"
run_clean() {
  env -i PATH="$PATH" HOME="$run_root/home" TMPDIR="$run_root/tmp" \
    PLAYWRIGHT_BROWSERS_PATH="$cache_root/browsers" \
    DATABASE_URL="$DATABASE_URL" E2E_BASE_URL="$E2E_BASE_URL" \
    E2E_REST_URL="$E2E_REST_URL" BETTER_AUTH_SECRET="$BETTER_AUTH_SECRET" "$@"
}
run_clean node --input-type=module - <<'JS'
for (const name of ['E2E_BASE_URL', 'E2E_REST_URL', 'DATABASE_URL']) {
  if (!['127.0.0.1', 'localhost'].includes(new URL(process.env[name]).hostname)) {
    throw new Error(`${name} must point to loopback test services`);
  }
}
for (const name of ['E2E_BASE_URL', 'E2E_REST_URL']) {
  const response = await fetch(process.env[name], { signal: AbortSignal.timeout(10000) });
  if (response.status >= 500) throw new Error(`${name} is not healthy`);
}
JS
# Install the version pinned by the frontend lockfile, then invoke the actual
# separate browser target. There is no local .env for dotenv-cli to load.
run_clean pnpm --dir frontend/ui exec playwright install chromium
run_clean pnpm --dir frontend/ui test:e2e scorers.spec.ts --trace retain-on-failure
