#!/usr/bin/env bash
# Exercise each runtime without a database, cloud credentials or external network.
set -eu
run() {
    docker run --rm --network none --entrypoint "$1" "$image" "${@:2}"
}
image=$2
case "$1" in
    migrate-clickhouse) run goose -version ;;
    migrate-postgres) run ./packages/core/node_modules/.bin/prisma --version ;;
    worker) run celery --version ;;
    rest) run uvicorn --version ;;
    agent) run node --check ee/agent/dist/index.js ;;
    detector) run node --check worker/dist/detector-main.js ;;
    mcp) run node --check mcp/dist/index.js ;;
    web) run node --check ui/server.js ;;
    *) exit 1 ;;
esac
