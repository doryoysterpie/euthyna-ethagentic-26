#!/bin/sh
# Starts the stack after checking that docker/secrets is a directory. Extra arguments go to
# docker compose up.
set -eu
cd "$(dirname "$0")/.."
if [ ! -d docker/secrets ] || [ -L docker/secrets ]; then
  echo "stack:up refused: docker/secrets is not a directory. Run pnpm keys:generate first." >&2
  exit 1
fi
exec docker compose up -d --wait "$@"
