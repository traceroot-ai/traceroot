#!/usr/bin/env bash
# Check all layers, including files deleted after the build.
set -eo pipefail
image=$1
marker=build-only.invalid
if [[ ${2:-} != --built ]]; then
    docker build -t "$image" -f docker/Dockerfile.web \
    --build-arg NEXT_PUBLIC_APP_URL=https://app.$marker \
    --build-arg NEXT_PUBLIC_API_URL=https://api.$marker/api/v1 \
    --build-arg BETTER_AUTH_URL=https://auth.$marker .
fi
container=$(docker create "$image")
trap 'docker rm "$container" >/dev/null' EXIT
# Read the complete stream to propagate Docker and tar errors.
count_matches() {
    LC_ALL=C grep -acF "$marker" || test "$?" = 1
}
layers=$(docker save "$image" | tar -xO | count_matches)
bundle=$(docker cp "$container:/app/ui/.next" - | tar -xO | count_matches)
config=$(docker inspect "$image" | count_matches)
if (( layers + bundle + config > 0 )); then
    echo "Sentinel matches: layers=$layers bundle=$bundle config=$config" >&2
    echo 'Web image contains build-time deployment URLs' >&2
    exit 1
fi
