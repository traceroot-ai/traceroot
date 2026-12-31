#!/usr/bin/env bash
set -euo pipefail
[[ $1 =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+(-rc\.[0-9]+)?$ ]] || exit 1
major=${BASH_REMATCH[1]}
minor=$major.${BASH_REMATCH[2]}
tags=("${1#v}" "sha-${2:0:7}")
if [[ -z ${BASH_REMATCH[3]} ]]; then
    # Compare each moving alias with stable releases in its own series.
    stable=$(git tag --list 'v*' | sed -nE 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p')
    newest() {
        local version
        while read -r version; do
            [[ $version == "$1"* ]] || continue
            [[ $version == "$2" ]] && return 0
            return 1
        done < <(printf '%s\n' "$stable" "$2" | sort -Vr)
    }
    if newest "$minor." "${1#v}"; then tags+=("$minor"); fi
    if newest "$major." "${1#v}"; then tags+=("$major"); fi
    if newest "" "${1#v}"; then tags+=(latest); fi
fi
echo "${tags[*]}"
