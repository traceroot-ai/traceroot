#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${TEST_DATABASE_URL:?Set an isolated migrated test Postgres URL}"
: "${TEST_REDIS_URL:?Set an isolated test Redis URL}"
: "${TEST_CLICKHOUSE_URL:?Set an isolated test ClickHouse HTTP URL}"
node --input-type=module - <<'JS'
for (const name of ["TEST_DATABASE_URL", "TEST_REDIS_URL", "TEST_CLICKHOUSE_URL"]) {
  const url = new URL(process.env[name]);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`${name} must target an explicitly isolated loopback fixture`);
  }
}
JS
export DATABASE_URL="$TEST_DATABASE_URL"
export TRACEROOT_HOST_URL=http://127.0.0.1:9
export DETECTOR_REPLAY_ENABLED=true
# The caller/CI job owns disposable services. No default compose project or developer .env is used.
pnpm --dir frontend/packages/core exec prisma migrate deploy
pnpm --dir frontend/packages/core exec prisma generate
pnpm --dir frontend/ui exec vitest run src/lib/write-services/detector-replays.db.test.ts
pnpm --dir frontend/worker exec vitest run src/processors/__tests__/detector-replay.db.test.ts src/processors/__tests__/detector-replay.integration.test.ts
