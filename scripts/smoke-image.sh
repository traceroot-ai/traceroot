#!/usr/bin/env bash
# Load real application entry points in isolation before publishing tags.
set -euo pipefail
image=$2
run() {
    docker run --rm --network none --entrypoint "$1" "$image" "${@:2}"
}
case "$1" in
    migrate-clickhouse) run goose -version ;;
    migrate-postgres) run ./packages/core/node_modules/.bin/prisma --version ;;
    worker) run python -c 'import worker.celery_app' ;;
    rest) run python -c 'import rest.main' ;;
    agent|detector)
        # Both workers query Postgres at startup. Only the expected connection
        # refusal proves imports, configuration and Prisma initialization ran.
        export INTERNAL_API_SECRET
        INTERNAL_API_SECRET=$(openssl rand -hex 32)
        log=$(mktemp)
        trap 'rm -f "$log"' EXIT
        status=0
        timeout 30 docker run --rm --network none -e INTERNAL_API_SECRET \
            -e DATABASE_URL=postgresql://127.0.0.1:5432/probe "$image" >"$log" 2>&1 || status=$?
        [[ $status == 1 ]]
        grep -Fq 'Failed to connect to database' "$log"
        grep -Fq "Can't reach database server" "$log"
        ;;
    web|mcp)
        export INTERNAL_API_SECRET BETTER_AUTH_SECRET
        INTERNAL_API_SECRET=$(openssl rand -hex 32)
        BETTER_AUTH_SECRET=$(openssl rand -hex 32)
        endpoint=http://127.0.0.1:8200/health
        if [[ $1 == web ]]; then endpoint=http://127.0.0.1:3000/api/health; fi
        id=$(docker run -d --network none -e INTERNAL_API_SECRET -e BETTER_AUTH_SECRET "$image")
        trap 'docker rm -f "$id" >/dev/null' EXIT
        for _ in {1..30}; do
            if docker exec "$id" wget -qO /dev/null "$endpoint"; then exit 0; fi
            sleep 1
        done
        exit 1
        ;;
    *) exit 1 ;;
esac
