#!/usr/bin/env bash
# Builds our minimal libav.js variant in Docker and copies it to extension/vendor/libav/.
# First run compiles FFmpeg with emscripten (roughly 15–40 minutes); later runs use Docker's cache.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)

docker build -t vds-libav "$here"
cid=$(docker create vds-libav true)
trap 'docker rm -f "$cid" >/dev/null' EXIT
vendor="$root/extension/vendor"
mkdir -p "$vendor"
rm -rf "$vendor/libav.tmp"
docker cp "$cid:/out" "$vendor/libav.tmp"
rm -rf "$vendor/libav"
mv "$vendor/libav.tmp" "$vendor/libav"
ls -la "$vendor/libav"
