#!/bin/sh
# Starts the stack after checking that docker/secrets is a directory and that EUTHYNA_DEPLOYMENT_DIR
# names a directory holding chain.env (the directory deploy-local printed). Extra arguments go to
# docker compose up.
set -eu
cd "$(dirname "$0")/.."
if [ ! -d docker/secrets ] || [ -L docker/secrets ]; then
  echo "stack:up refused: docker/secrets is not a directory. Run pnpm keys:generate first." >&2
  exit 1
fi
if [ -z "${EUTHYNA_DEPLOYMENT_DIR:-}" ] || [ ! -f "$EUTHYNA_DEPLOYMENT_DIR/chain.env" ]; then
  echo "stack:up refused: EUTHYNA_DEPLOYMENT_DIR does not name a deployment directory holding chain.env. Set it to the directory deploy-local printed." >&2
  exit 1
fi
exec docker compose up -d --wait "$@"
