#!/usr/bin/env bash
set -e
scripts=$(cd "$(dirname "$0")" && pwd -P)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
cd "$temp"
git init -q
git -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m fixture
tags() { bash "$scripts/image-tags.sh" "$1" 123456789; }
git tag v1.2.4
git tag v1.4.0
git tag v2.0.0
test "$(tags v1.2.3)" = "1.2.3 sha-1234567"
test "$(tags v1.2.5)" = "1.2.5 sha-1234567 1.2"
test "$(tags v1.5.0)" = "1.5.0 sha-1234567 1.5 1"
test "$(tags v2.1.0)" = "2.1.0 sha-1234567 2.1 2 latest"
test "$(tags v3.0.0-rc.1)" = "3.0.0-rc.1 sha-1234567"
if tags v2.0.0-beta; then exit 1; fi
echo 'PASS version aliases, stable backports, RC isolation and invalid tag rejection'
