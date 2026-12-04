#!/bin/sh
# Starts the stack on one key generation: reads docker/secrets/current once and passes that
# generation directory to all four env files through EUTHYNA_KEYS. Extra arguments go to
# docker compose up.
set -eu
cd "$(dirname "$0")/.."
target=$(readlink docker/secrets/current) || { echo "no published key set: run pnpm keys:generate" >&2; exit 1; }
case "$target" in
  generations/[1-9]*-*) ;;
  *) echo "docker/secrets/current points outside generations/: $target" >&2; exit 1 ;;
esac
echo "starting on $target"
EUTHYNA_KEYS="$target" exec docker compose up -d --wait "$@"
