#!/usr/bin/env bash
set -eu
[[ $1 =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+(-rc\.[0-9]+)?$ ]] || exit 1
printf '%s sha-%s' "${1#v}" "${2:0:7}"
if [[ -z ${BASH_REMATCH[3]} ]]; then
    printf ' %s.%s %s latest' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[1]}"
fi
echo
